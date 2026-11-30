/**
 * The site calls send-transactional-email through @supabase/supabase-js 2.91.0,
 * the version locked in package-lock.json. With no session, functions.invoke
 * sends the publishable key as the bearer token and the caller's recipient.
 *
 * Run this file by itself so its 2.91.0 import does not collapse the
 * function's unpinned `@2` specifier:
 *
 *   deno test --allow-net --allow-env --allow-read \
 *     tests/send-transactional-email-client.test.ts
 */
import { assert, assertEquals } from "jsr:@std/assert@1"
import { createClient } from "npm:@supabase/supabase-js@2.91.0"

Deno.test("locked supabase-js 2.91.0 invoke sends the publishable key and the chosen recipient", async () => {
  const seen: Array<{ url: string; authorization: string; apikey: string; body: string }> = []
  const placeholderKey = "placeholder-publishable-key"
  const supabase = createClient("http://127.0.0.1:9", placeholderKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: {
      fetch: (input, init) => {
        const headers = new Headers(init?.headers)
        seen.push({
          url: String(input),
          authorization: headers.get("authorization") ?? "",
          apikey: headers.get("apikey") ?? "",
          body: typeof init?.body === "string" ? init.body : "",
        })
        return Promise.resolve(
          new Response(JSON.stringify({ success: true, queued: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        )
      },
    },
  })

  const { error } = await supabase.functions.invoke("send-transactional-email", {
    body: {
      templateName: "contact-confirmation",
      recipientEmail: "visitor@example.com",
    },
  })
  assertEquals(error, null)
  assertEquals(seen.length, 1)
  assert(seen[0].url.endsWith("/functions/v1/send-transactional-email"), seen[0].url)
  assertEquals(seen[0].authorization, `Bearer ${placeholderKey}`)
  assertEquals(seen[0].apikey, placeholderKey)
  assertEquals(JSON.parse(seen[0].body), {
    templateName: "contact-confirmation",
    recipientEmail: "visitor@example.com",
  })
})
