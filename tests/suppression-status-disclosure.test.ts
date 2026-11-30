/**
 * Spec for suppression-status disclosure on send-transactional-email.
 *
 * These tests fail while a caller can tell a suppressed address from any
 * other address by the HTTP response. They pass when every caller-facing
 * result is the same generic acceptance, the body and headers do not carry
 * a suppression reason, and a listed address is still not queued.
 *
 * The PostgREST stand-in speaks the request shape of @supabase/postgrest-js
 * 2.91.0 and 2.119.2: GET filters are `column=eq.value`, maybeSingle unwraps
 * a JSON array (0 rows -> null, 1 row -> object), and writes are POSTs.
 * The gateway check runs jose.jwtVerify the way
 * supabase/supabase docker/volumes/functions/main/index.ts does at
 * 3580c144a456f1dd9e88c8db9dece36e0ded4bd8 (HS256 branch).
 *
 * Run this file by itself. A combined `deno test` with the 2.91.0 client
 * test collapses `npm:@supabase/supabase-js@2` onto 2.91.0, which has no
 * `./cors` export. The function import is the unpinned `@2` specifier, and
 * this run resolved it to 2.119.2.
 *
 *   deno test --no-lock --allow-net --allow-env --allow-read \
 *     --config supabase/functions/send-transactional-email/deno.json \
 *     tests/suppression-status-disclosure.test.ts
 */
import * as jose from "jsr:@panva/jose@6"
import { assert, assertEquals } from "jsr:@std/assert@1"
import { TEMPLATES } from "../supabase/functions/_shared/transactional-email-templates/registry.ts"

const SERVICE_ROLE_KEY = "placeholder-service-role-key"
const JWT_SECRET = "placeholder-jwt-secret"
const LEAK = /suppress|unsubscribe|bounce|complaint/i
const FUNCTION_URL = "http://127.0.0.1:8000/"

type Reason = "unsubscribe" | "bounce" | "complaint"

type TokenRow = { token: string; email: string; used_at: string | null }

type CallResult = {
  status: number
  body: Record<string, unknown>
  text: string
  headers: Headers
}

const suppressed = new Map<string, { id: string; email: string; reason: Reason }>()
const tokens: TokenRow[] = []
const enqueued: Array<{ queue_name: string; payload: Record<string, unknown> }> = []
const suppressionReads: string[] = []
const dropSuppressionAfterFirstRead = new Set<string>()
const suppressionReadCounts = new Map<string, number>()
let serviceRoleHeaderSeen = ""

function resetStore(): void {
  suppressed.clear()
  tokens.length = 0
  enqueued.length = 0
  suppressionReads.length = 0
  dropSuppressionAfterFirstRead.clear()
  suppressionReadCounts.clear()
  serviceRoleHeaderSeen = ""
}

function suppress(email: string, reason: Reason): void {
  const normalized = email.toLowerCase()
  suppressed.set(normalized, {
    id: crypto.randomUUID(),
    email: normalized,
    reason,
  })
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

function eqFilter(url: URL, column: string): string | null {
  const raw = url.searchParams.get(column)
  if (raw === null || !raw.startsWith("eq.")) return null
  return raw.slice(3)
}

async function handleRest(req: Request, url: URL): Promise<Response> {
  const path = url.pathname.replace(/\/$/, "")
  const auth = req.headers.get("authorization") ?? ""
  if (auth !== `Bearer ${SERVICE_ROLE_KEY}`) {
    return json({ message: "service role required", code: "PGRST301" }, 401)
  }
  serviceRoleHeaderSeen = auth

  if (req.method === "GET" && path === "/rest/v1/suppressed_emails") {
    const email = eqFilter(url, "email")
    if (email === null) return json({ message: "missing email filter" }, 400)
    suppressionReads.push(email)
    const seen = (suppressionReadCounts.get(email) ?? 0) + 1
    suppressionReadCounts.set(email, seen)
    const row = suppressed.get(email)
    if (!row) return json([])
    if (dropSuppressionAfterFirstRead.has(email) && seen > 1) return json([])
    return json([{ id: row.id }])
  }

  if (req.method === "GET" && path === "/rest/v1/email_unsubscribe_tokens") {
    const email = eqFilter(url, "email")
    if (email === null) return json({ message: "missing email filter" }, 400)
    const row = tokens.find((token) => token.email === email)
    if (!row) return json([])
    const selected = url.searchParams.get("select") ?? ""
    if (selected === "token") return json([{ token: row.token }])
    return json([{ token: row.token, used_at: row.used_at }])
  }

  if (req.method === "POST" && path === "/rest/v1/email_send_log") {
    return json([], 201)
  }

  if (req.method === "POST" && path === "/rest/v1/email_unsubscribe_tokens") {
    const body = await req.json() as { token: string; email: string }
    if (!tokens.some((token) => token.email === body.email)) {
      tokens.push({ token: body.token, email: body.email, used_at: null })
    }
    return json([], 201)
  }

  if (req.method === "POST" && path === "/rest/v1/rpc/enqueue_email") {
    const body = await req.json() as { queue_name: string; payload: Record<string, unknown> }
    enqueued.push(body)
    return json(1)
  }

  return json({ message: `unhandled ${req.method} ${path}` }, 500)
}

const mock = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, (req) => {
  const url = new URL(req.url)
  return handleRest(req, url)
})

const mockPort = (mock.addr as Deno.NetAddr).port
Deno.env.set("SUPABASE_URL", `http://127.0.0.1:${mockPort}`)
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", SERVICE_ROLE_KEY)

await import("../supabase/functions/send-transactional-email/index.ts")

function enqueuedTo(email: string): string[] {
  return enqueued
    .filter((message) => String(message.payload.to).toLowerCase() === email.toLowerCase())
    .map((message) => String(message.payload.to))
}

function publicView(result: CallResult) {
  const leakedHeaders: string[] = []
  result.headers.forEach((value, key) => {
    if (LEAK.test(key) || LEAK.test(value)) leakedHeaders.push(`${key}=${value}`)
  })
  return { status: result.status, body: result.body, leakedHeaders }
}

async function call(
  body: Record<string, unknown>,
  authorization: string,
): Promise<CallResult> {
  const response = await fetch(FUNCTION_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: authorization,
    },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(text) as Record<string, unknown>
  } catch {
    parsed = { nonJson: text }
  }
  return { status: response.status, body: parsed, text, headers: response.headers }
}

/**
 * HS256 verification from supabase/supabase
 * docker/volumes/functions/main/index.ts at
 * 3580c144a456f1dd9e88c8db9dece36e0ded4bd8.
 * jwtVerify checks the signature and expiry. The router does not read role.
 */
async function gatewayAcceptsHs256(jwt: string): Promise<{ code: string } | null> {
  let jwtAlgorithm: string | undefined
  try {
    jwtAlgorithm = jose.decodeProtectedHeader(jwt).alg
  } catch {
    return { code: "UNAUTHORIZED_INVALID_JWT_FORMAT" }
  }
  if (jwtAlgorithm !== "HS256") {
    return { code: "UNAUTHORIZED_UNSUPPORTED_TOKEN_ALGORITHM" }
  }
  try {
    await jose.jwtVerify(jwt, new TextEncoder().encode(JWT_SECRET))
  } catch {
    return { code: "UNAUTHORIZED_LEGACY_JWT" }
  }
  return null
}

async function signAnonJwt(): Promise<string> {
  return await new jose.SignJWT({ role: "anon" })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuedAt()
    .setExpirationTime("2h")
    .sign(new TextEncoder().encode(JWT_SECRET))
}

function decodeJwtPart(part: string): Record<string, unknown> {
  const padded = part.replaceAll("-", "+").replaceAll("_", "/").padEnd(
    Math.ceil(part.length / 4) * 4,
    "=",
  )
  return JSON.parse(atob(padded)) as Record<string, unknown>
}

function readPublishableKeyClaims(): { alg: string; role: string; exp: number } {
  const source = Deno.readTextFileSync(
    new URL("../src/integrations/supabase/client.ts", import.meta.url),
  )
  const marker = 'VITE_SUPABASE_PUBLISHABLE_KEY || "'
  const start = source.indexOf(marker)
  if (start < 0) throw new Error("publishable key fallback not found in client.ts")
  const tokenStart = start + marker.length
  const tokenEnd = source.indexOf('"', tokenStart)
  const token = source.slice(tokenStart, tokenEnd)
  const [headerPart, payloadPart, signaturePart] = token.split(".")
  if (!headerPart || !payloadPart || !signaturePart) {
    throw new Error("publishable key fallback is not a three-part JWT")
  }
  const header = decodeJwtPart(headerPart)
  const payload = decodeJwtPart(payloadPart)
  if (typeof header.alg !== "string" || typeof payload.role !== "string" || typeof payload.exp !== "number") {
    throw new Error("publishable key fallback is missing alg, role, or exp")
  }
  return { alg: header.alg, role: payload.role, exp: payload.exp }
}

let anonAuthorization = ""

Deno.test({
  name: "publishable key fallback is an unexpired anon HS256 JWT, and the gateway verifier accepts an anon-role HS256 token",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const claims = readPublishableKeyClaims()
    assertEquals(claims.alg, "HS256")
    assertEquals(claims.role, "anon")
    assert(claims.exp > Date.now() / 1000, "publishable key fallback is expired")

    const anonJwt = await signAnonJwt()
    assertEquals(await gatewayAcceptsHs256(anonJwt), null)
    const verified = await jose.jwtVerify(anonJwt, new TextEncoder().encode(JWT_SECRET))
    assertEquals(verified.payload.role, "anon")

    const wrongSecret = await new jose.SignJWT({ role: "anon" })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuedAt()
      .setExpirationTime("2h")
      .sign(new TextEncoder().encode("different-placeholder-secret"))
    assertEquals((await gatewayAcceptsHs256(wrongSecret))?.code, "UNAUTHORIZED_LEGACY_JWT")

    anonAuthorization = `Bearer ${anonJwt}`
  },
})

function assertSameAcceptance(left: CallResult, right: CallResult): void {
  assertEquals(publicView(left), publicView(right))
  assertEquals(left.status, 200)
  assertEquals(left.body.success, true)
  assertEquals(Object.prototype.hasOwnProperty.call(left.body, "reason"), false)
  assertEquals(LEAK.test(left.text), false)
  assertEquals(LEAK.test(right.text), false)
  assertEquals(publicView(left).leakedHeaders, [])
}

Deno.test({
  name: "confirmation templates do not disclose suppression membership and do not queue listed addresses",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    assert(anonAuthorization.startsWith("Bearer "), "anon token was not signed")
    assertEquals(TEMPLATES["contact-confirmation"].to, undefined)
    assertEquals(TEMPLATES["style-book-confirmation"].to, undefined)

    const reasons: Reason[] = ["unsubscribe", "bounce", "complaint"]
    for (const templateName of ["contact-confirmation", "style-book-confirmation"]) {
      resetStore()
      const clearEmail = `clear-${templateName}@example.com`
      const listed: string[] = []
      reasons.forEach((reason, index) => {
        const email = `${reason}-${templateName}@example.com`
        suppress(email, reason)
        listed.push(email)
      })
      const mixedCase = `Case-${templateName}@example.com`
      suppress(mixedCase.toLowerCase(), "bounce")

      const clear = await call(
        { templateName, recipientEmail: clearEmail, templateData: { firstName: "Ada" } },
        anonAuthorization,
      )
      assertEquals(suppressionReads.at(-1), clearEmail)
      assertEquals(serviceRoleHeaderSeen, `Bearer ${SERVICE_ROLE_KEY}`)
      assert(
        serviceRoleHeaderSeen !== anonAuthorization,
        "suppression lookup reused the caller token",
      )

      for (const email of listed) {
        const listedResult = await call(
          { templateName, recipientEmail: email, templateData: { firstName: "Ada" } },
          anonAuthorization,
        )
        assertSameAcceptance(listedResult, clear)
        assertEquals(enqueuedTo(email), [])
        assertEquals(suppressionReads.filter((read) => read === email).length >= 1, true)
      }

      const cased = await call(
        { templateName, recipientEmail: mixedCase, templateData: { firstName: "Ada" } },
        anonAuthorization,
      )
      assertSameAcceptance(cased, clear)
      assertEquals(enqueuedTo(mixedCase), [])
      assertEquals(suppressionReads.at(-1), mixedCase.toLowerCase())

      const snake = await call(
        {
          template_name: templateName,
          recipient_email: clearEmail,
          templateData: { firstName: "Ada" },
        },
        anonAuthorization,
      )
      assertSameAcceptance(snake, clear)

      assertEquals(enqueuedTo(clearEmail).length >= 1, true)
      assert(
        enqueued.some((message) =>
          message.queue_name === "transactional_emails" &&
          String(message.payload.to).toLowerCase() === clearEmail &&
          message.payload.label === templateName
        ),
      )
    }
  },
})

Deno.test({
  name: "a used unsubscribe token is not disclosed and is not queued when the suppression row is missing",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    resetStore()
    const used = "used-token@example.com"
    tokens.push({ token: "placeholder-unsubscribe-token", email: used, used_at: "2026-01-01T00:00:00.000Z" })
    const clear = await call(
      {
        templateName: "contact-confirmation",
        recipientEmail: "clear-token@example.com",
        templateData: { firstName: "Ada" },
      },
      anonAuthorization,
    )
    const listed = await call(
      {
        templateName: "contact-confirmation",
        recipientEmail: used,
        templateData: { firstName: "Ada" },
      },
      anonAuthorization,
    )
    assertSameAcceptance(listed, clear)
    assertEquals(enqueuedTo(used), [])
    assertEquals(enqueuedTo("clear-token@example.com").length, 1)
  },
})

Deno.test({
  name: "dropping the suppression row after the first read still does not queue or change the response",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    resetStore()
    const email = "disappears@example.com"
    suppress(email, "complaint")
    dropSuppressionAfterFirstRead.add(email)
    const clear = await call(
      {
        templateName: "contact-confirmation",
        recipientEmail: "clear-race@example.com",
        templateData: { firstName: "Ada" },
      },
      anonAuthorization,
    )
    const listed = await call(
      {
        templateName: "contact-confirmation",
        recipientEmail: email,
        templateData: { firstName: "Ada" },
      },
      anonAuthorization,
    )
    assertSameAcceptance(listed, clear)
    assertEquals(enqueuedTo(email), [])
    assert(suppressionReadCounts.get(email)! >= 1)
  },
})

Deno.test({
  name: "fixed-recipient templates do not disclose the office address and ignore the caller-supplied address",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    for (const templateName of ["contact-notification", "style-book-notification"]) {
      const office = TEMPLATES[templateName].to
      assert(typeof office === "string" && office.includes("@"), templateName)
      resetStore()
      suppress(office, "unsubscribe")
      const whenListed = await call(
        {
          templateName,
          recipientEmail: "victim@example.com",
          templateData: { fullName: "Ada Lovelace", email: "victim@example.com" },
        },
        anonAuthorization,
      )
      assertEquals(suppressionReads.at(-1), office.toLowerCase())
      assertEquals(enqueuedTo(office), [])
      assertEquals(enqueuedTo("victim@example.com"), [])

      resetStore()
      const whenClear = await call(
        {
          templateName,
          recipientEmail: "victim@example.com",
          templateData: { fullName: "Ada Lovelace", email: "victim@example.com" },
        },
        anonAuthorization,
      )
      assertSameAcceptance(whenListed, whenClear)
      assertEquals(enqueuedTo("victim@example.com"), [])
      assertEquals(enqueuedTo(office).map((value) => value.toLowerCase()), [office.toLowerCase()])
    }
  },
})
