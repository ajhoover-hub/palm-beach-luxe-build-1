// Queued transactional mail must not reach the mail API once the recipient is
// suppressed or has used their unsubscribe token, even if it was queued (or
// the worker batch was claimed) before the opt-out happened.

import { assert, assertEquals } from "jsr:@std/assert@1";
import {
  failNextRead,
  failNextWrite,
  queuedMessages,
  releaseQueueVisibility,
  resetEmailStore,
  tableRows,
} from "./support/memory-supabase.ts";

const RECIPIENT = "Client@Example.com";
const PLACEHOLDER_API_KEY = "placeholder-lovable-api-key";
const SEND_URL = "https://email-api.test/v1/messaging/email/send";

type Handler = (req: Request) => Promise<Response>;

let handlers: { send: Handler; process: Handler; unsubscribe: Handler; suppression: Handler };
const deliveries: { to: string; unsubscribeToken: string | null }[] = [];
let onDelivery: ((token: string | null) => Promise<void>) | null = null;

async function stubMailApi(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin !== new URL(SEND_URL).origin) {
    throw new Error(`unexpected fetch to ${url.origin}`);
  }
  if (url.pathname.endsWith("/prepare-uploads")) return new Response(null, { status: 204 });
  const body = JSON.parse(String(init?.body ?? "{}"));
  const token = typeof body.unsubscribe_token === "string" ? body.unsubscribe_token : null;
  deliveries.push({ to: String(body.to), unsubscribeToken: token });
  if (onDelivery) {
    const hook = onDelivery;
    onDelivery = null;
    await hook(token);
  }
  return Response.json({ success: true });
}

async function loadHandlers(): Promise<void> {
  const captured: Handler[] = [];
  const realServe = Deno.serve;
  Deno.serve = ((handler: Handler) => {
    captured.push(handler);
    return { finished: Promise.resolve(), shutdown: () => Promise.resolve(), ref() {}, unref() {} };
  }) as unknown as typeof Deno.serve;
  try {
    await import("../supabase/functions/send-transactional-email/index.ts");
    await import("../supabase/functions/process-email-queue/index.ts");
    await import("../supabase/functions/handle-email-unsubscribe/index.ts");
    await import("../supabase/functions/handle-email-suppression/index.ts");
  } finally {
    Deno.serve = realServe;
  }
  const [send, process, unsubscribe, suppression] = captured;
  handlers = { send, process, unsubscribe, suppression };
}

const ready = (async () => {
  Deno.env.set("SUPABASE_URL", "http://127.0.0.1:54321");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "placeholder-service-role-key");
  Deno.env.set("LOVABLE_API_KEY", PLACEHOLDER_API_KEY);
  Deno.env.set("LOVABLE_SEND_URL", SEND_URL);
  globalThis.fetch = stubMailApi as typeof fetch;
  await loadHandlers();
})();

async function setup(): Promise<void> {
  await ready;
  resetEmailStore();
  deliveries.length = 0;
  onDelivery = null;
}

function base64Url(value: unknown): string {
  return btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function enqueueConfirmation(recipient: string, idempotencyKey: string): Promise<Response> {
  return await handlers.send(
    new Request("http://localhost/functions/v1/send-transactional-email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        templateName: "contact-confirmation",
        recipientEmail: recipient,
        idempotencyKey,
        templateData: { firstName: "Alex", projectType: "New custom home" },
      }),
    }),
  );
}

async function runWorker(): Promise<void> {
  // The gateway verifies the JWT signature; the worker only checks the role claim.
  const jwt = `${base64Url({ alg: "none", typ: "JWT" })}.${base64Url({ role: "service_role" })}.sig`;
  const response = await handlers.process(
    new Request("http://localhost/functions/v1/process-email-queue", {
      method: "POST",
      headers: { authorization: `Bearer ${jwt}` },
    }),
  );
  assertEquals(response.status, 200);
}

async function drainQueue(): Promise<void> {
  await runWorker();
  releaseQueueVisibility();
  await runWorker();
}

async function unsubscribe(token: string): Promise<Response> {
  return await handlers.unsubscribe(
    new Request("http://localhost/functions/v1/handle-email-unsubscribe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    }),
  );
}

async function reportSuppression(recipient: string, reason: "bounce" | "complaint"): Promise<Response> {
  const body = JSON.stringify({ data: { email: recipient, reason, is_retry: false, retry_count: 0 } });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(PLACEHOLDER_API_KEY),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${body}`)),
  );
  const hex = Array.from(signature, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return await handlers.suppression(
    new Request("http://localhost/functions/v1/handle-email-suppression", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-lovable-signature": `sha256=${hex}`,
        "x-lovable-timestamp": timestamp,
      },
      body,
    }),
  );
}

function storedToken(): string {
  const row = tableRows("email_unsubscribe_tokens")[0];
  assert(row && typeof row.token === "string");
  return row.token;
}

function suppressedLogCount(): number {
  return tableRows("email_send_log").filter((row) =>
    row.status === "suppressed" && row.template_name === "contact-confirmation"
  ).length;
}

Deno.test("delivers a queued confirmation to a recipient who has not opted out", async () => {
  await setup();
  assertEquals((await enqueueConfirmation(RECIPIENT, "confirm-open")).status, 200);
  await runWorker();
  assertEquals(deliveries.map((delivery) => delivery.to), [RECIPIENT]);
  assertEquals(queuedMessages("transactional_emails").length, 0);
});

Deno.test("drops mail queued before the recipient unsubscribed", async () => {
  await setup();
  assertEquals((await enqueueConfirmation(RECIPIENT, "confirm-1")).status, 200);
  assertEquals((await enqueueConfirmation(RECIPIENT, "confirm-2")).status, 200);
  assertEquals((await unsubscribe(storedToken())).status, 200);

  await drainQueue();

  assertEquals(deliveries, []);
  assertEquals(queuedMessages("transactional_emails").length, 0);
  assertEquals(suppressedLogCount(), 2);
});

Deno.test("drops the rest of a claimed batch when the recipient unsubscribes mid-batch", async () => {
  await setup();
  assertEquals((await enqueueConfirmation(RECIPIENT, "batch-1")).status, 200);
  assertEquals((await enqueueConfirmation(RECIPIENT, "batch-2")).status, 200);
  assertEquals((await enqueueConfirmation(RECIPIENT, "batch-3")).status, 200);
  onDelivery = async (token) => {
    assert(token);
    assertEquals((await unsubscribe(token)).status, 200);
  };

  await drainQueue();

  assertEquals(deliveries.length, 1);
  assertEquals(queuedMessages("transactional_emails").length, 0);
});

for (const reason of ["bounce", "complaint"] as const) {
  Deno.test(`drops queued mail after a ${reason} suppression`, async () => {
    await setup();
    assertEquals((await enqueueConfirmation(RECIPIENT, `${reason}-1`)).status, 200);
    assertEquals((await reportSuppression(RECIPIENT.toUpperCase(), reason)).status, 200);

    await drainQueue();

    assertEquals(deliveries, []);
    assertEquals(queuedMessages("transactional_emails").length, 0);
  });
}

Deno.test("drops queued mail for a padded address once the bare address is suppressed", async () => {
  await setup();
  assertEquals((await enqueueConfirmation(`  ${RECIPIENT} `, "padded")).status, 200);
  assertEquals((await reportSuppression(RECIPIENT, "bounce")).status, 200);

  await drainQueue();

  assertEquals(deliveries, []);
});

Deno.test("drops queued mail when the token was used but the suppression write failed", async () => {
  await setup();
  assertEquals((await enqueueConfirmation(RECIPIENT, "token-used")).status, 200);
  failNextWrite("suppressed_emails");
  assertEquals((await unsubscribe(storedToken())).status, 500);
  assertEquals(tableRows("suppressed_emails"), []);

  await drainQueue();

  assertEquals(deliveries, []);
  assertEquals(queuedMessages("transactional_emails").length, 0);
});

Deno.test("keeps queued mail unsent when the suppression lookup fails", async () => {
  await setup();
  assertEquals((await enqueueConfirmation(RECIPIENT, "lookup-error")).status, 200);
  failNextRead("suppressed_emails");

  await runWorker();

  assertEquals(deliveries, []);
  assertEquals(queuedMessages("transactional_emails").length, 1);
});

Deno.test("does not queue mail for an address that is already suppressed", async () => {
  await setup();
  assertEquals((await enqueueConfirmation(RECIPIENT, "before-opt-out")).status, 200);
  assertEquals((await unsubscribe(storedToken())).status, 200);
  await drainQueue();

  const response = await enqueueConfirmation(RECIPIENT, "after-opt-out");

  assertEquals(await response.json(), { success: false, reason: "email_suppressed" });
  assertEquals(queuedMessages("transactional_emails").length, 0);
});
