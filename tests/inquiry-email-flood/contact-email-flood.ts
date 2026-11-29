// Runs supabase/functions/send-contact-email/index.ts.
// Resend is the recorder in resend-mock.ts, which keeps the JSON body
// resend@2.0.0 would POST to /emails and adds no limit of its own.

import {
  MAX_ACCEPTS_PER_RECIPIENT,
  MAX_ACCEPTS_PER_SOURCE,
  MAX_JSON_BODY_BYTES,
  MAX_TEMPLATE_FIELD_CHARS,
} from "./limits.ts"
import { contactEmailSends, resetContactEmailSends, type RecordedResendSend } from "./resend-mock.ts"
import { sendContactEmailHandler } from "./std-server-mock.ts"

type Handler = (req: Request, info?: { remoteAddr: { hostname: string; port: number; transport: "tcp" } }) => Promise<Response>

const OFFICE = "aj@bmbpalmbeach.com"
const failures: string[] = []

function check(name: string, ok: boolean, detail: string) {
  const line = `${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`
  console.log(line)
  if (!ok) failures.push(line)
}

function request(body: string, ip: string): Request {
  return new Request("http://functions.local/send-contact-email", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-real-ip": ip,
      "x-forwarded-for": ip,
      authorization: "Bearer ANON_JWT_PLACEHOLDER",
    },
    body,
  })
}

async function call(handler: Handler, body: string, ip: string) {
  const response = await handler(request(body, ip), {
    remoteAddr: { hostname: ip, port: 443, transport: "tcp" },
  })
  const text = await response.text()
  let json: { success?: boolean; error?: string } | null = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return { status: response.status, text, json }
}

function payload(fields: Record<string, unknown>) {
  return JSON.stringify({
    firstName: "Alex",
    lastName: "Visitor",
    email: "visitor@example.com",
    message: "A short note",
    ...fields,
  })
}

function accepted(result: { status: number; json: { success?: boolean } | null }) {
  return result.status === 200 && result.json?.success === true
}

function officeSends(sends: RecordedResendSend[]) {
  return sends.filter((send) => {
    const to = send.body.to
    return Array.isArray(to) && to.includes(OFFICE)
  })
}

async function loadHandler(): Promise<Handler> {
  Deno.env.set("RESEND_API_KEY", "re_placeholder")
  await import("../../supabase/functions/send-contact-email/index.ts")
  const captured = sendContactEmailHandler()
  if (!captured) throw new Error("send-contact-email did not register a handler")
  return captured
}

async function main() {
  const handler = await loadHandler()

  {
    resetContactEmailSends()
    const marker = "legacy-contact-marker"
    const result = await call(handler, payload({ message: marker }), "203.0.113.10")
    const sends = contactEmailSends()
    const office = officeSends(sends)
    const html = String(office[0]?.body.html ?? "")
    check(
      "one legacy contact call sends to the office",
      accepted(result) && office.length === 1 && html.includes(marker),
      `status=${result.status} officeSends=${office.length} total=${sends.length}`,
    )
  }

  {
    const sends = resetContactEmailSends()
    const ip = "203.0.113.40"
    let acceptedCount = 0
    for (let i = 0; i < MAX_ACCEPTS_PER_SOURCE; i++) {
      const result = await call(handler, payload({ message: `legacy ${i}` }), ip)
      if (accepted(result)) acceptedCount++
    }
    const before = sends.length
    const extra = await call(handler, payload({ message: "over the source cap" }), ip)
    check(
      "one source cannot send more legacy contact emails than the source cap",
      acceptedCount === MAX_ACCEPTS_PER_SOURCE &&
        !accepted(extra) &&
        sends.length === before &&
        officeSends(sends).length === MAX_ACCEPTS_PER_SOURCE,
      `accepted=${acceptedCount} extraStatus=${extra.status} sends ${before}->${sends.length}`,
    )
  }

  {
    const sends = resetContactEmailSends()
    const blocked = "203.0.113.70"
    for (let i = 0; i < MAX_ACCEPTS_PER_SOURCE; i++) {
      await call(handler, payload({ message: `first ${i}` }), blocked)
    }
    const result = await call(handler, payload({ email: "second@example.com", message: "second source" }), "203.0.113.71")
    check(
      "a second source is still accepted after the first legacy source is full",
      accepted(result) && officeSends(sends).length === MAX_ACCEPTS_PER_SOURCE + 1,
      `status=${result.status} officeSends=${officeSends(sends).length}`,
    )
  }

  {
    const sends = resetContactEmailSends()
    let acceptedCount = 0
    for (let i = 0; i < MAX_ACCEPTS_PER_RECIPIENT; i++) {
      const result = await call(
        handler,
        payload({ email: `person${i}@example.com`, message: `net ${i}` }),
        `198.51.100.${i + 1}`,
      )
      if (accepted(result)) acceptedCount++
    }
    const before = sends.length
    const extra = await call(
      handler,
      payload({ email: "overflow@example.com", message: "over the recipient cap" }),
      "198.51.100.200",
    )
    check(
      "distinct sources cannot send more legacy office emails than the recipient cap",
      acceptedCount === MAX_ACCEPTS_PER_RECIPIENT &&
        !accepted(extra) &&
        sends.length === before &&
        officeSends(sends).length === MAX_ACCEPTS_PER_RECIPIENT,
      `accepted=${acceptedCount} extraStatus=${extra.status} sends ${before}->${sends.length}`,
    )
  }

  {
    const sends = resetContactEmailSends()
    const ip = "203.0.113.41"
    for (let i = 0; i < MAX_ACCEPTS_PER_SOURCE; i++) {
      await call(handler, payload({ message: `fill ${i}` }), ip)
    }
    const before = sends.length
    const result = await call(
      handler,
      payload({ source: "style-book", style: "Coastal", message: "style path" }),
      ip,
    )
    check(
      "a further legacy style-book send is refused with no Resend call",
      !accepted(result) && result.status >= 400 && result.status < 500 && sends.length === before,
      `status=${result.status} sends ${before}->${sends.length}`,
    )
  }

  {
    const sends = resetContactEmailSends()
    const burst = MAX_ACCEPTS_PER_SOURCE + 15
    const ip = "203.0.113.42"
    const results = await Promise.all(
      Array.from({ length: burst }, (_, i) => call(handler, payload({ message: `parallel ${i}` }), ip)),
    )
    const acceptedCount = results.filter(accepted).length
    check(
      "parallel legacy contact calls stay inside the source cap",
      acceptedCount === MAX_ACCEPTS_PER_SOURCE &&
        officeSends(sends).length === MAX_ACCEPTS_PER_SOURCE &&
        sends.length === MAX_ACCEPTS_PER_SOURCE * 2,
      `accepted=${acceptedCount} officeSends=${officeSends(sends).length} totalSends=${sends.length}`,
    )
  }

  {
    const sends = resetContactEmailSends()
    const filler = "q".repeat(MAX_TEMPLATE_FIELD_CHARS)
    const fields: Record<string, string> = {
      firstName: "Alex",
      lastName: "Visitor",
      email: "visitor@example.com",
      message: "short",
    }
    let n = 0
    while (JSON.stringify(fields).length <= MAX_JSON_BODY_BYTES) {
      fields[`extra${n}`] = filler
      n++
      if (n > 20) break
    }
    const raw = JSON.stringify(fields)
    const result = await call(handler, raw, "203.0.113.43")
    check(
      "a legacy contact body over the byte cap is refused before Resend is called",
      raw.length > MAX_JSON_BODY_BYTES &&
        !accepted(result) &&
        result.status >= 400 &&
        result.status < 500 &&
        sends.length === 0,
      `bytes=${raw.length} status=${result.status} sends=${sends.length}`,
    )
  }

  {
    const sends = resetContactEmailSends()
    const result = await call(
      handler,
      payload({ message: "m".repeat(MAX_TEMPLATE_FIELD_CHARS + 1) }),
      "203.0.113.44",
    )
    check(
      "a legacy contact message over the field cap is refused before Resend is called",
      !accepted(result) && sends.length === 0,
      `status=${result.status} sends=${sends.length}`,
    )
  }

  if (failures.length > 0) {
    console.error(`\n${failures.length} legacy contact flood check(s) failed`)
    Deno.exit(1)
  }
  console.log("\nlegacy contact flood checks passed")
}

await main()
