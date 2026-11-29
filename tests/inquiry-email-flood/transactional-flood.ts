// Runs supabase/functions/send-transactional-email/index.ts.
// The handler is the product code. Supabase is the store in supabase-mock.ts.
//
// A passing run means a public caller cannot keep writing send-log rows and
// queue messages after the caps in limits.ts, and a refused request writes
// nothing. The current handler accepts every call, so the cap cases fail.

import { TEMPLATES } from "../../supabase/functions/_shared/transactional-email-templates/registry.ts"
import {
  MAX_ACCEPTS_PER_RECIPIENT,
  MAX_ACCEPTS_PER_SOURCE,
  MAX_JSON_BODY_BYTES,
  MAX_TEMPLATE_FIELD_CHARS,
} from "./limits.ts"
import { inquiryEmailStore, resetInquiryEmailStore, type InquiryEmailStore } from "./supabase-mock.ts"

type Handler = (req: Request, info?: { remoteAddr: { hostname: string; port: number; transport: "tcp" } }) => Promise<Response>

const failures: string[] = []

function check(name: string, ok: boolean, detail: string) {
  const line = `${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`
  console.log(line)
  if (!ok) failures.push(line)
}

function sourceInfo(ip: string) {
  return { remoteAddr: { hostname: ip, port: 443, transport: "tcp" as const } }
}

function request(body: string | Uint8Array, ip: string, contentLength?: string | null): Request {
  const headers = new Headers({
    "content-type": "application/json",
    "x-real-ip": ip,
    "x-forwarded-for": ip,
    authorization: "Bearer ANON_JWT_PLACEHOLDER",
  })
  if (contentLength !== undefined && contentLength !== null) {
    headers.set("content-length", contentLength)
  }
  const init: RequestInit & { duplex?: "half" } = {
    method: "POST",
    headers,
  }
  if (typeof body === "string") {
    init.body = body
  } else {
    init.body = new ReadableStream({
      start(controller) {
        controller.enqueue(body)
        controller.close()
      },
    })
    init.duplex = "half"
  }
  return new Request("http://functions.local/send-transactional-email", init)
}

async function call(handler: Handler, body: string | Uint8Array, ip: string, contentLength?: string | null) {
  const response = await handler(request(body, ip, contentLength), sourceInfo(ip))
  const text = await response.text()
  let json: { success?: boolean; queued?: boolean; error?: string } | null = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return { status: response.status, text, json }
}

function counts(store: InquiryEmailStore) {
  return { inserts: store.inserts.length, upserts: store.upserts.length, rpcs: store.rpcs.length }
}

function unchanged(before: ReturnType<typeof counts>, store: InquiryEmailStore) {
  const after = counts(store)
  return before.inserts === after.inserts && before.upserts === after.upserts && before.rpcs === after.rpcs
}

function inquiryBody(templateName: string, templateData: Record<string, unknown>, recipientEmail?: string) {
  return JSON.stringify({
    templateName,
    idempotencyKey: crypto.randomUUID(),
    ...(recipientEmail ? { recipientEmail } : {}),
    templateData,
  })
}

function accepted(result: { status: number; json: { success?: boolean; queued?: boolean } | null }) {
  return result.status === 200 && result.json?.success === true && result.json?.queued === true
}

async function loadHandler(): Promise<Handler> {
  let captured: Handler | undefined
  const original = Deno.serve
  Deno.serve = ((...args: unknown[]) => {
    const fn = args.find((arg) => typeof arg === "function") as Handler | undefined
    if (!fn) throw new Error("Deno.serve was called without a handler")
    captured = fn
    return {
      finished: Promise.resolve(),
      addr: { hostname: "127.0.0.1", port: 0, transport: "tcp" },
      ref() {},
      unref() {},
      shutdown() {
        return Promise.resolve()
      },
    }
  }) as typeof Deno.serve
  Deno.env.set("SUPABASE_URL", "http://127.0.0.1:54321")
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "SERVICE_ROLE_PLACEHOLDER")
  try {
    await import("../../supabase/functions/send-transactional-email/index.ts")
  } finally {
    Deno.serve = original
  }
  if (!captured) throw new Error("send-transactional-email did not register a handler")
  return captured
}

async function main() {
  const handler = await loadHandler()
  const office = TEMPLATES["contact-notification"].to
  const styleOffice = TEMPLATES["style-book-notification"].to
  if (!office || office !== styleOffice) {
    throw new Error("office notification templates do not share one fixed recipient")
  }

  {
    const store = resetInquiryEmailStore()
    const marker = "inquiry-marker-one"
    const result = await call(
      handler,
      inquiryBody("contact-notification", {
        fullName: "Alex Visitor",
        email: "visitor@example.com",
        message: marker,
      }),
      "203.0.113.10",
    )
    const queued = store.rpcs.at(-1)
    const payload = queued?.args.payload
    const html = typeof payload?.html === "string" ? payload.html : ""
    const text = typeof payload?.text === "string" ? payload.text : ""
    check(
      "one contact notification is queued to the office",
      accepted(result) &&
        queued?.name === "enqueue_email" &&
        queued.args.queue_name === "transactional_emails" &&
        payload?.to === office &&
        (html.includes(marker) || text.includes(marker)) &&
        store.inserts.some((row) => row.table === "email_send_log" && row.row.status === "pending"),
      `status=${result.status} rpcs=${store.rpcs.length}`,
    )
  }

  {
    const store = resetInquiryEmailStore()
    const marker = "style-marker-one"
    const result = await call(
      handler,
      inquiryBody("style-book-notification", {
        fullName: "Alex Visitor",
        email: "visitor@example.com",
        style: "Anglo-Caribbean",
        message: marker,
      }),
      "203.0.113.11",
    )
    const payload = store.rpcs.at(-1)?.args.payload
    const rendered = `${payload?.html ?? ""}${payload?.text ?? ""}`
    check(
      "one style-book notification is queued to the office",
      accepted(result) && payload?.to === office && rendered.includes(marker),
      `status=${result.status} to=${String(payload?.to)}`,
    )
  }

  {
    const store = resetInquiryEmailStore()
    const ip = "203.0.113.20"
    let acceptedCount = 0
    for (let i = 0; i < MAX_ACCEPTS_PER_SOURCE; i++) {
      const result = await call(
        handler,
        inquiryBody("contact-notification", {
          fullName: "Repeat Visitor",
          email: "visitor@example.com",
          message: `note ${i}`,
        }),
        ip,
      )
      if (accepted(result)) acceptedCount++
    }
    const before = counts(store)
    const extra = await call(
      handler,
      inquiryBody("contact-notification", {
        fullName: "Repeat Visitor",
        email: "visitor@example.com",
        message: "over the source cap",
      }),
      ip,
    )
    check(
      "one source cannot queue more contact notifications than the source cap",
      acceptedCount === MAX_ACCEPTS_PER_SOURCE && !accepted(extra) && unchanged(before, store),
      `accepted=${acceptedCount} extraStatus=${extra.status} inserts ${before.inserts}->${store.inserts.length} rpcs ${before.rpcs}->${store.rpcs.length}`,
    )
  }

  {
    const store = resetInquiryEmailStore()
    const ip = "203.0.113.21"
    for (let i = 0; i < MAX_ACCEPTS_PER_SOURCE; i++) {
      await call(
        handler,
        inquiryBody("contact-notification", {
          fullName: "Repeat Visitor",
          email: "visitor@example.com",
          message: `fill ${i}`,
        }),
        ip,
      )
    }
    const before = counts(store)
    const result = await call(
      handler,
      inquiryBody("style-book-notification", {
        fullName: "Repeat Visitor",
        email: "visitor@example.com",
        style: "Mediterranean",
        message: "another template",
      }),
      ip,
    )
    check(
      "style-book notification shares the source cap with contact notification",
      !accepted(result) && unchanged(before, store),
      `status=${result.status} body=${result.text.slice(0, 180)} inserts ${before.inserts}->${store.inserts.length} rpcs ${before.rpcs}->${store.rpcs.length}`,
    )
  }

  {
    const store = resetInquiryEmailStore()
    const ip = "203.0.113.22"
    for (let i = 0; i < MAX_ACCEPTS_PER_SOURCE; i++) {
      await call(
        handler,
        inquiryBody("contact-notification", {
          fullName: "Repeat Visitor",
          email: "visitor@example.com",
          message: `fill ${i}`,
        }),
        ip,
      )
    }
    const before = counts(store)
    const result = await call(
      handler,
      inquiryBody(
        "contact-confirmation",
        { firstName: "Alex", projectType: "Renovation" },
        "victim@example.com",
      ),
      ip,
    )
    check(
      "contact confirmation shares the source cap and does not write before refusing",
      !accepted(result) && unchanged(before, store),
      `status=${result.status} upserts ${before.upserts}->${store.upserts.length} rpcs ${before.rpcs}->${store.rpcs.length}`,
    )
  }

  {
    const store = resetInquiryEmailStore()
    const blocked = "203.0.113.70"
    for (let i = 0; i < MAX_ACCEPTS_PER_SOURCE; i++) {
      await call(
        handler,
        inquiryBody("contact-notification", {
          fullName: "First Source",
          email: "first@example.com",
          message: `first ${i}`,
        }),
        blocked,
      )
    }
    const result = await call(
      handler,
      inquiryBody("contact-notification", {
        fullName: "Second Source",
        email: "second@example.com",
        message: "still room for this recipient",
      }),
      "203.0.113.71",
    )
    check(
      "a second source is still accepted after the first source is full",
      accepted(result) && store.rpcs.filter((rpc) => rpc.args.payload.to === office).length === MAX_ACCEPTS_PER_SOURCE + 1,
      `status=${result.status} queued=${store.rpcs.length}`,
    )
  }

  {
    const store = resetInquiryEmailStore()
    let queued = 0
    for (let i = 0; i < MAX_ACCEPTS_PER_RECIPIENT; i++) {
      const result = await call(
        handler,
        inquiryBody("contact-notification", {
          fullName: "Other Network",
          email: `person${i}@example.com`,
          message: `from net ${i}`,
        }),
        `203.0.113.${30 + i}`,
      )
      if (accepted(result)) queued++
    }
    const before = counts(store)
    const extra = await call(
      handler,
      inquiryBody("contact-notification", {
        fullName: "Other Network",
        email: "overflow@example.com",
        message: "over the recipient cap",
      }),
      "203.0.113.96",
    )
    check(
      "distinct sources cannot queue more office notifications than the recipient cap",
      queued === MAX_ACCEPTS_PER_RECIPIENT && !accepted(extra) && unchanged(before, store),
      `accepted=${queued} extraStatus=${extra.status} rpcs ${before.rpcs}->${store.rpcs.length}`,
    )
  }

  {
    const store = resetInquiryEmailStore()
    const ip = "203.0.113.80"
    const burst = MAX_ACCEPTS_PER_SOURCE + 15
    const results = await Promise.all(
      Array.from({ length: burst }, (_, i) =>
        call(
          handler,
          inquiryBody("contact-notification", {
            fullName: "Parallel Visitor",
            email: "visitor@example.com",
            message: `parallel ${i}`,
          }),
          ip,
        ),
      ),
    )
    const acceptedCount = results.filter(accepted).length
    const officeQueues = store.rpcs.filter((rpc) => rpc.args.payload.to === office).length
    check(
      "parallel calls from one source stay inside the source cap",
      acceptedCount === MAX_ACCEPTS_PER_SOURCE &&
        officeQueues === MAX_ACCEPTS_PER_SOURCE &&
        store.inserts.length === MAX_ACCEPTS_PER_SOURCE,
      `accepted=${acceptedCount} queued=${officeQueues} inserts=${store.inserts.length}`,
    )
  }

  {
    const store = resetInquiryEmailStore()
    const ip = "203.0.113.90"
    const fields: Record<string, string> = {
      fullName: "Alex",
      email: "visitor@example.com",
    }
    let n = 0
    while (JSON.stringify({
      templateName: "contact-notification",
      idempotencyKey: "body-cap",
      templateData: fields,
    }).length <= MAX_JSON_BODY_BYTES) {
      fields[`extra${n}`] = "y".repeat(MAX_TEMPLATE_FIELD_CHARS)
      n++
      if (n > 20) break
    }
    const raw = JSON.stringify({
      templateName: "contact-notification",
      idempotencyKey: crypto.randomUUID(),
      templateData: fields,
    })
    const before = counts(store)
    const bytes = new TextEncoder().encode(raw)
    const result = await call(handler, bytes, ip, null)
    check(
      "a JSON body over the byte cap is refused before any write, even without Content-Length",
      raw.length > MAX_JSON_BODY_BYTES &&
        !accepted(result) &&
        result.status >= 400 &&
        result.status < 500 &&
        unchanged(before, store),
      `bytes=${raw.length} status=${result.status} rpcs=${store.rpcs.length} body=${result.text.slice(0, 160)}`,
    )
  }

  {
    const store = resetInquiryEmailStore()
    const before = counts(store)
    const result = await call(
      handler,
      inquiryBody("contact-notification", {
        fullName: "Alex",
        email: "visitor@example.com",
        message: "m".repeat(MAX_TEMPLATE_FIELD_CHARS + 1),
      }),
      "203.0.113.91",
    )
    check(
      "a template message longer than the field cap is refused before any write",
      !accepted(result) && result.status >= 400 && result.status < 500 && unchanged(before, store),
      `status=${result.status} rpcs=${store.rpcs.length}`,
    )
  }

  {
    const store = resetInquiryEmailStore()
    const before = counts(store)
    const result = await call(
      handler,
      inquiryBody("style-book-notification", {
        fullName: "n".repeat(MAX_TEMPLATE_FIELD_CHARS + 1),
        email: "visitor@example.com",
        style: "Coastal",
        message: "short",
      }),
      "203.0.113.92",
    )
    check(
      "a style-book name longer than the field cap is refused before any write",
      !accepted(result) && unchanged(before, store),
      `status=${result.status} rpcs=${store.rpcs.length} upserts=${store.upserts.length}`,
    )
  }

  {
    const store = resetInquiryEmailStore()
    const result = await call(
      handler,
      inquiryBody("contact-notification", {
        fullName: "Alex",
        email: "visitor@example.com",
        message: "m".repeat(MAX_TEMPLATE_FIELD_CHARS),
      }),
      "203.0.113.93",
    )
    const rendered = `${store.rpcs.at(-1)?.args.payload.html ?? ""}${store.rpcs.at(-1)?.args.payload.text ?? ""}`
    check(
      "a template message at the field cap is still queued",
      accepted(result) && rendered.includes("m".repeat(MAX_TEMPLATE_FIELD_CHARS)),
      `status=${result.status} rpcs=${store.rpcs.length}`,
    )
  }

  if (failures.length > 0) {
    console.error(`\n${failures.length} transactional flood check(s) failed`)
    Deno.exit(1)
  }
  console.log("\ntransactional flood checks passed")
}

await main()
