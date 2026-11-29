// Uses @supabase/supabase-js 2.91.0, the version in package-lock.json.
// Shows a client with an empty auth store sends the publishable key as the
// bearer token on functions.invoke, and that the key baked into
// src/integrations/supabase/client.ts is an anon-role HS256 JWT for this project.
// The key value is never printed.

import { createRequire } from "node:module"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, "../..")
const require = createRequire("/tmp/inquiry-flood-client/package.json")
const { createClient } = require("@supabase/supabase-js")

const failures = []
function check(name, ok, detail) {
  const line = `${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`
  console.log(line)
  if (!ok) failures.push(line)
}

const clientSource = fs.readFileSync(path.join(root, "src/integrations/supabase/client.ts"), "utf8")
const keyMatch = clientSource.match(
  /SUPABASE_PUBLISHABLE_KEY = import\.meta\.env\.VITE_SUPABASE_PUBLISHABLE_KEY \|\| "([^"]+)"/,
)
const config = fs.readFileSync(path.join(root, "supabase/config.toml"), "utf8")
const projectMatch = config.match(/project_id = "([^"]+)"/)
if (!keyMatch || !projectMatch) {
  check("publishable key literal is present", false, "pattern did not match")
} else {
  const parts = keyMatch[1].split(".")
  let header = {}
  let payload = {}
  let decoded = false
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"))
    payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))
    decoded = parts.length === 3
  } catch {
    decoded = false
  }
  check(
    "baked publishable key is an HS256 anon JWT for this project",
    decoded && header.alg === "HS256" && payload.role === "anon" && payload.iss === "supabase" && payload.ref === projectMatch[1],
    `decoded=${decoded} alg=${header.alg} role=${payload.role} iss=${payload.iss} refMatches=${payload.ref === projectMatch[1]}`,
  )
}

const seen = []
const placeholder = "ANON_JWT_PLACEHOLDER"
const storage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
}
const supabase = createClient("http://127.0.0.1:9", placeholder, {
  auth: {
    persistSession: true,
    autoRefreshToken: false,
    detectSessionInUrl: false,
    storage,
  },
  global: {
    fetch: async (input, init) => {
      seen.push({ url: String(input), init })
      return new Response(JSON.stringify({ success: true, queued: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    },
  },
})

const invoked = await supabase.functions.invoke("send-transactional-email", {
  body: {
    templateName: "contact-notification",
    templateData: { message: "hello" },
  },
})
const call = seen.find((entry) => entry.url.includes("/functions/v1/send-transactional-email"))
const headers = call ? new Headers(call.init?.headers) : new Headers()
const bodyText = typeof call?.init?.body === "string" ? call.init.body : ""
check(
  "functions.invoke sends the publishable key as the bearer token",
  invoked.error == null &&
    headers.get("authorization") === `Bearer ${placeholder}` &&
    headers.get("apikey") === placeholder &&
    bodyText.includes("contact-notification"),
  `error=${invoked.error ? invoked.error.name : "none"} authorizationSet=${headers.get("authorization") === `Bearer ${placeholder}`} apikeySet=${headers.get("apikey") === placeholder}`,
)

if (failures.length > 0) {
  console.error(`\n${failures.length} client check(s) failed`)
  process.exit(1)
}
console.log("\nclient checks passed")
