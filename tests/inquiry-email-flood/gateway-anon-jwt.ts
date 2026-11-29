// Drives the Supabase edge main worker from
// tests/inquiry-email-flood/fixtures/edge-main-3580c144 (supabase commit
// 3580c144a456f1dd9e88c8db9dece36e0ded4bd8) with VERIFY_JWT=true.
// EdgeRuntime is stubbed only at worker dispatch. JWT checks are the fixture.

const SECRET = "test-jwt-secret-placeholder-32b"
const failures: string[] = []

function check(name: string, ok: boolean, detail: string) {
  const line = `${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`
  console.log(line)
  if (!ok) failures.push(line)
}

function b64url(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
}

async function sign(payload: Record<string, unknown>, secret: string): Promise<string> {
  const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: "HS256", typ: "JWT" })))
  const body = b64url(new TextEncoder().encode(JSON.stringify(payload)))
  const signingInput = `${header}.${body}`
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput))
  return `${signingInput}.${b64url(new Uint8Array(signature))}`
}

const dispatched: Array<{ servicePath: string; authorization: string | null; body: string }> = []

;(globalThis as Record<string, unknown>).EdgeRuntime = {
  applySupabaseTag() {},
  miCollect() {},
  userWorkers: {
    tryCleanupIdleWorkers() {
      return Promise.resolve(0)
    },
    create(options: { servicePath: string }) {
      return Promise.resolve({
        key: "worker-1",
        fetch(request: Request) {
          return request.text().then((body) => {
            dispatched.push({
              servicePath: options.servicePath,
              authorization: request.headers.get("authorization"),
              body,
            })
            return new Response(JSON.stringify({ success: true, queued: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          })
        },
      })
    },
  },
}

let handler: ((req: Request) => Promise<Response> | Response) | undefined
const originalServe = Deno.serve
Deno.serve = ((...args: unknown[]) => {
  handler = args.find((arg) => typeof arg === "function") as typeof handler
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

Deno.env.set("JWT_SECRET", SECRET)
Deno.env.set("VERIFY_JWT", "true")
await Deno.mkdir("/home/deno/functions/send-transactional-email", { recursive: true })
await import("./fixtures/edge-main-3580c144/index.ts")
Deno.serve = originalServe

if (!handler) throw new Error("edge main worker did not register a handler")
const handle = handler

async function post(token?: string, body = "{\"templateName\":\"contact-notification\"}") {
  const headers = new Headers({ "content-type": "application/json" })
  if (token) headers.set("authorization", `Bearer ${token}`)
  const response = await handle(
    new Request("http://edge.local/send-transactional-email", {
      method: "POST",
      headers,
      body,
    }),
  )
  return { status: response.status, text: await response.text() }
}

const now = Math.floor(Date.now() / 1000)
const anon = await sign(
  { role: "anon", iss: "supabase", iat: now, exp: now + 3600 },
  SECRET,
)
const anonResult = await post(anon)
check(
  "gateway forwards an anon-role HS256 JWT when verify_jwt is on",
  anonResult.status === 200 &&
    dispatched.length === 1 &&
    dispatched[0].servicePath === "/home/deno/functions/send-transactional-email" &&
    dispatched[0].body.includes("contact-notification"),
  `status=${anonResult.status} dispatched=${dispatched.length}`,
)

const beforeBad = dispatched.length
const bad = await post(`${anon}x`)
check(
  "gateway rejects a bad signature before the function runs",
  bad.status === 401 && dispatched.length === beforeBad,
  `status=${bad.status} dispatched=${dispatched.length}`,
)

const beforeMissing = dispatched.length
const missing = await post(undefined)
check(
  "gateway rejects a missing Authorization header",
  missing.status === 401 && dispatched.length === beforeMissing,
  `status=${missing.status}`,
)

if (failures.length > 0) {
  console.error(`\n${failures.length} gateway check(s) failed`)
  Deno.exit(1)
}
console.log("\ngateway checks passed")
Deno.exit(0)
