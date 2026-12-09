/**
 * Spec for the older contact email sender.
 *
 * These tests fail while that sender submits mail for an address that is
 * already on the suppression list. They pass when, before either Resend
 * submission, the sender looks the address up with the service role the way
 * send-transactional-email does (lowercased, fail closed) and skips both
 * sends when a row exists or the lookup fails.
 *
 * Run from the repository root:
 *   RESEND_BASE_URL=http://127.0.0.1:18080 \
 *   RESEND_API_KEY=test-resend-api-key \
 *   SUPABASE_URL=http://127.0.0.1:18080 \
 *   SUPABASE_SERVICE_ROLE_KEY=test-service-role-key \
 *   deno test --allow-net --allow-env --allow-read \
 *     --node-modules-dir=none --no-lock \
 *     --import-map=tests/contact-email-suppression/import_map.json \
 *     tests/contact-email-suppression/send_contact_email_test.ts
 *
 * The Resend client is the published resend@2.0.0 package (emails.send posts
 * the payload to RESEND_BASE_URL). The HTTP server below only stands in for
 * api.resend.com and for PostgREST on suppressed_emails. Placeholders stand
 * in for the Resend key and the service-role key; they are not real secrets.
 */

const ORIGIN = "http://127.0.0.1:18080";
const SERVICE_ROLE_KEY = "test-service-role-key";
const PUBLISHABLE_PLACEHOLDER = "test-publishable-key";
const OFFICE = "aj@bmbpalmbeach.com";

type SuppressionRow = {
  id: string;
  email: string;
  reason: "unsubscribe" | "bounce" | "complaint";
};

type EmailSubmission = {
  to?: string[] | string;
  subject?: string;
  html?: string;
  from?: string;
};

const rows: SuppressionRow[] = [];
const submissions: EmailSubmission[] = [];
const suppressionQueries: string[] = [];
let suppressionReadsFail = false;

function assertEnv(): void {
  const required: Record<string, string> = {
    RESEND_BASE_URL: ORIGIN,
    RESEND_API_KEY: "test-resend-api-key",
    SUPABASE_URL: ORIGIN,
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_KEY,
  };
  for (const [name, expected] of Object.entries(required)) {
    const actual = Deno.env.get(name);
    if (actual !== expected) {
      throw new Error(
        `${name} must be ${expected} before the Resend client loads (got ${actual ?? "unset"})`,
      );
    }
  }
}

function resetFixtures(): void {
  rows.length = 0;
  submissions.length = 0;
  suppressionQueries.length = 0;
  suppressionReadsFail = false;
}

function suppress(
  email: string,
  reason: SuppressionRow["reason"],
): void {
  rows.push({ id: crypto.randomUUID(), email, reason });
}

function addressesOf(submission: EmailSubmission): string[] {
  const to = submission.to;
  if (Array.isArray(to)) return to.map((value) => String(value));
  if (typeof to === "string") return [to];
  return [];
}

function normalize(email: string): string {
  return email.toLowerCase();
}

function submissionSummary(): string {
  if (submissions.length === 0) return "no email API submissions";
  return submissions
    .map((submission, index) => {
      const to = addressesOf(submission).join(", ") || "(no to)";
      return `#${index + 1} to ${to} subject ${JSON.stringify(submission.subject ?? "")}`;
    })
    .join("; ");
}

/**
 * PostgREST stand-in for public.suppressed_emails.
 *
 * select/eq and maybeSingle follow @supabase/postgrest-js 2.91.0:
 * GET .../suppressed_emails?select=id&email=eq.<value> with Accept
 * application/json, and a JSON array body (maybeSingle unwraps 0 or 1 rows).
 *
 * RLS in supabase/migrations/20260603215630_email_infra.sql allows SELECT
 * only when auth.role() is service_role. createClient sends the key it was
 * constructed with as Authorization: Bearer <key> when there is no session
 * (@supabase/supabase-js 2.91.0). A bearer other than the service-role
 * placeholder therefore sees no rows, which is what the anon key would see.
 */
function suppressionResponse(req: Request): Response {
  if (suppressionReadsFail) {
    return Response.json(
      { message: "suppression lookup failed", code: "TEST_LOOKUP_FAILED" },
      { status: 500 },
    );
  }

  const url = new URL(req.url);
  const rawFilter = url.searchParams.get("email") ?? "";
  const queried = rawFilter.startsWith("eq.") ? rawFilter.slice(3) : rawFilter;
  suppressionQueries.push(queried);

  const bearer = req.headers.get("authorization") ?? "";
  const isServiceRole = bearer === `Bearer ${SERVICE_ROLE_KEY}`;
  if (!isServiceRole) {
    return Response.json([]);
  }

  const matched = rows.filter((row) => row.email === queried);
  return Response.json(matched);
}

function startStandIn(): void {
  Deno.serve({ hostname: "127.0.0.1", port: 18080, onListen() {} }, async (req) => {
    const url = new URL(req.url);
    if (req.method === "POST" && url.pathname === "/emails") {
      const body = await req.json() as EmailSubmission;
      submissions.push(body);
      return Response.json({ id: "test-email-id" });
    }
    if (req.method === "GET" && url.pathname === "/rest/v1/suppressed_emails") {
      return suppressionResponse(req);
    }
    if (url.pathname.startsWith("/auth/")) {
      return Response.json({ data: { session: null }, error: null });
    }
    return Response.json(
      { message: `unexpected ${req.method} ${url.pathname}` },
      { status: 404 },
    );
  });
}

assertEnv();
startStandIn();

await import("../../supabase/functions/send-contact-email/index.ts");

const handler = Reflect.get(globalThis, "__sendContactEmailHandler") as
  | ((req: Request) => Response | Promise<Response>)
  | undefined;

if (!handler) {
  throw new Error("send-contact-email did not register a request handler");
}

const sendContactEmail = handler;

type JsonBody = Record<string, unknown>;

async function invoke(
  body: JsonBody,
  reread?: (readNumber: number) => JsonBody,
): Promise<{ status: number; body: string }> {
  const request = new Request(`${ORIGIN}/send-contact-email`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${PUBLISHABLE_PLACEHOLDER}`,
      apikey: PUBLISHABLE_PLACEHOLDER,
    },
    body: JSON.stringify(reread ? reread(1) : body),
  });
  if (reread) {
    let reads = 0;
    request.json = async () => {
      reads += 1;
      return reread(reads);
    };
  }
  const response = await sendContactEmail(request);
  return { status: response.status, body: await response.text() };
}

function contact(email: string, extra: JsonBody = {}): JsonBody {
  return {
    firstName: "Ada",
    lastName: "Lovelace",
    email,
    message: "We would like a consultation.",
    ...extra,
  };
}

function assertNotDelivered(label: string, result: { status: number; body: string }): void {
  if (submissions.length !== 0) {
    throw new Error(
      `${label}: email API was called (${submissionSummary()}). ` +
        `Handler responded ${result.status} ${result.body}. ` +
        `Suppression queries: ${JSON.stringify(suppressionQueries)}`,
    );
  }
  if (result.body.includes('"success":true') || result.body.includes('"success": true')) {
    throw new Error(
      `${label}: handler reported success without a suppression refusal: ${result.status} ${result.body}`,
    );
  }
}

function assertDeliveredToRequester(email: string, result: { status: number; body: string }): void {
  const wanted = normalize(email);
  const deliveredToRequester = submissions.some((submission) =>
    addressesOf(submission).some((address) => normalize(address) === wanted)
  );
  if (!deliveredToRequester) {
    throw new Error(
      `expected a submission to ${email}, got ${submissionSummary()}. ` +
        `Handler responded ${result.status} ${result.body}`,
    );
  }
  for (const submission of submissions) {
    for (const address of addressesOf(submission)) {
      const normalized = normalize(address);
      if (normalized === normalize(OFFICE) || normalized === wanted) continue;
      throw new Error(
        `submission went to ${address}, which is neither the requester nor the office. ${submissionSummary()}`,
      );
    }
  }
  const suppressedHit = submissions.some((submission) =>
    addressesOf(submission).some((address) =>
      rows.some((row) => row.email === normalize(address))
    )
  );
  if (suppressedHit) {
    throw new Error(`a suppressed address was submitted: ${submissionSummary()}`);
  }
}

let queue: Promise<void> = Promise.resolve();

function test(name: string, fn: () => Promise<void>): void {
  Deno.test(name, async () => {
    const previous = queue;
    let release: () => void = () => {};
    queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      resetFixtures();
      await fn();
    } finally {
      release();
    }
  });
}

test("unsubscribe, bounce, and complaint rows block both sends", async () => {
  const cases: Array<{ email: string; reason: SuppressionRow["reason"] }> = [
    { email: "unsubscribed@example.com", reason: "unsubscribe" },
    { email: "bounced@example.com", reason: "bounce" },
    { email: "complained@example.com", reason: "complaint" },
  ];
  for (const entry of cases) {
    resetFixtures();
    suppress(entry.email, entry.reason);
    const result = await invoke(contact(entry.email));
    assertNotDelivered(`${entry.reason} ${entry.email}`, result);
  }
});

test("suppression match uses the same lowercasing as the inquiry sender", async () => {
  suppress("opted.out@example.com", "unsubscribe");
  const result = await invoke(contact("Opted.Out@Example.com"));
  assertNotDelivered("mixed-case opted-out address", result);
});

test("style book inquiries are held to the same suppression list", async () => {
  suppress("stylebook.optout@example.com", "complaint");
  const result = await invoke({
    firstName: "Ada",
    email: "StyleBook.OptOut@Example.com",
    source: "style-book",
    style: "Mediterranean",
  });
  assertNotDelivered("style-book confirmation", result);
});

test("a suppressed first read blocks delivery even if the body is parsed again", async () => {
  suppress("first.read@example.com", "unsubscribe");
  const result = await invoke(contact("First.Read@Example.com"), (readNumber) =>
    contact(readNumber === 1 ? "First.Read@Example.com" : "second.read@example.com")
  );
  assertNotDelivered("re-read between check and send", result);
});

test("a failed suppression lookup does not send", async () => {
  suppressionReadsFail = true;
  const result = await invoke(contact("unknown@example.com"));
  assertNotDelivered("lookup failure", result);
});

test("an address that is not suppressed still receives the confirmation", async () => {
  suppress("someone.else@example.com", "bounce");
  const requester = "allowed.person@example.com";
  const result = await invoke(contact(requester));
  assertDeliveredToRequester(requester, result);
});

test("service-role visibility is required for the suppression decision", async () => {
  // The row exists, but PostgREST only returns it to the service role.
  // A lookup made with the publishable key, or no lookup at all, must not send.
  suppress("hidden.by.rls@example.com", "unsubscribe");
  const result = await invoke(contact("hidden.by.rls@example.com"));
  assertNotDelivered("service-role suppression read", result);
});
