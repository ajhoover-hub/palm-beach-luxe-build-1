/**
 * These tests fail while inquiry emails turn caller-supplied email and phone
 * values into mailto and tel links. They pass once those fields are accepted
 * only as one plain address or one dial string, and the rendered links cannot
 * carry another mailbox or extra dial parameters.
 */
import * as React from "npm:react@18.3.1";
import { renderAsync } from "npm:@react-email/components@0.0.22";
import { template as contactNotification } from "../../supabase/functions/_shared/transactional-email-templates/contact-notification.tsx";
import { template as styleBookNotification } from "../../supabase/functions/_shared/transactional-email-templates/style-book-notification.tsx";
import {
  ATTACKER_EMAIL,
  BENIGN_PHONE,
  LEAD_EMAIL,
  assertBenignMailto,
  assertBenignTel,
  assertSafeContactLinks,
  collectLinks,
} from "./link_assertions.ts";

const OFFICE = {
  "contact-notification": contactNotification.to,
  "style-book-notification": styleBookNotification.to,
} as const;

type InquiryTemplate = typeof contactNotification | typeof styleBookNotification;

const notifications: Array<{ name: keyof typeof OFFICE; template: InquiryTemplate }> = [
  { name: "contact-notification", template: contactNotification },
  { name: "style-book-notification", template: styleBookNotification },
];

async function rendered(template: InquiryTemplate, data: Record<string, unknown>, plainText = false) {
  return await renderAsync(React.createElement(template.component, data), plainText ? { plainText: true } : undefined);
}

async function assertRenderedSafe(template: InquiryTemplate, data: Record<string, unknown>) {
  let html = "";
  let text = "";
  try {
    html = await rendered(template, data);
    text = await rendered(template, data, true);
  } catch {
    return;
  }
  assertSafeContactLinks(html);
  assertSafeContactLinks(text);
}

const emailAttacks = [
  `${LEAD_EMAIL}?bcc=${ATTACKER_EMAIL}`,
  `${LEAD_EMAIL}?cc=${ATTACKER_EMAIL}`,
  `${LEAD_EMAIL}?BCC=${ATTACKER_EMAIL}`,
  `${LEAD_EMAIL}?subject=Project&body=details&bcc=${ATTACKER_EMAIL}`,
  `${LEAD_EMAIL},${ATTACKER_EMAIL}`,
  `${LEAD_EMAIL}\r\nBcc: ${ATTACKER_EMAIL}`,
  `${LEAD_EMAIL}\nCc: ${ATTACKER_EMAIL}`,
];

const phoneAttacks = [
  "+15555550123;ext=999",
  "+15555550123;phone-context=example.com",
  "+15555550100,999",
  "+15555550100?bcc=attacker@evil.test",
  "+15555550100\r\n+15555550999",
];

for (const { name, template } of notifications) {
  Deno.test(`${name} keeps a plain email and phone as single links`, async () => {
    const data = {
      fullName: "Lead Person",
      email: LEAD_EMAIL,
      phone: BENIGN_PHONE,
      message: "North lot pool house",
      projectType: "New custom home",
      style: "Anglo-Caribbean",
    };
    const html = await rendered(template, data);
    const text = await rendered(template, data, true);
    assertBenignMailto(html);
    assertBenignTel(html);
    assertSafeContactLinks(html);
    assertSafeContactLinks(text);
    const subject = typeof template.subject === "function" ? template.subject(data) : template.subject;
    if (subject.includes("\n") || subject.includes("\r")) {
      throw new Error(`subject contains a newline: ${JSON.stringify(subject)}`);
    }
  });

  for (const email of emailAttacks) {
    Deno.test(`${name} does not turn ${JSON.stringify(email)} into another mailbox`, async () => {
      await assertRenderedSafe(template, {
        fullName: "Lead Person",
        email,
        phone: BENIGN_PHONE,
        message: "North lot pool house",
        projectType: "New custom home",
        style: "Anglo-Caribbean",
      });
    });
  }

  for (const phone of phoneAttacks) {
    Deno.test(`${name} does not turn ${JSON.stringify(phone)} into extra dial parameters`, async () => {
      await assertRenderedSafe(template, {
        fullName: "Lead Person",
        email: LEAD_EMAIL,
        phone,
        message: "North lot pool house",
        projectType: "New custom home",
        style: "Anglo-Caribbean",
      });
    });
  }
}

type Handler = (req: Request) => Response | Promise<Response>;

type EnqueueArgs = {
  queue_name?: string;
  payload?: { to?: string; html?: string; text?: string; subject?: string };
};

Deno.test({
  name: "send-transactional-email rejects injected contact fields before it writes or queues",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const posts: Array<{ pathname: string; body: string }> = [];
    const enqueued: EnqueueArgs[] = [];
    const supabase = Deno.serve({ port: 0, hostname: "127.0.0.1" }, async (req) => {
      const url = new URL(req.url);
      const body = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
      if (req.method === "POST") {
        posts.push({ pathname: url.pathname, body });
        if (url.pathname.endsWith("/rpc/enqueue_email")) {
          enqueued.push(JSON.parse(body) as EnqueueArgs);
        }
        return Response.json(null);
      }
      if (url.pathname.includes("email_unsubscribe_tokens")) {
        return Response.json([{ token: "existing-unsubscribe-token", used_at: null }]);
      }
      return Response.json([]);
    });

    const address = supabase.addr as Deno.NetAddr;
    Deno.env.set("SUPABASE_URL", `http://127.0.0.1:${address.port}`);
    Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-placeholder");

    let handler: Handler | undefined;
    const originalServe = Deno.serve;
    const stubServe = (...args: unknown[]) => {
      const candidate = args.find((arg) => typeof arg === "function");
      if (typeof candidate !== "function") {
        throw new Error("send-transactional-email did not register a request handler");
      }
      handler = candidate as Handler;
      return {
        finished: Promise.resolve(),
        shutdown() {},
        ref() {
          return this;
        },
        unref() {
          return this;
        },
        addr: { hostname: "127.0.0.1", port: 0, transport: "tcp" as const },
        [Symbol.asyncDispose]() {
          return Promise.resolve();
        },
      };
    };
    Deno.serve = stubServe as unknown as typeof Deno.serve;

    try {
      await import("../../supabase/functions/send-transactional-email/index.ts");
      if (!handler) throw new Error("inquiry email handler was not registered");
      const invoke = handler;

      const post = async (templateName: keyof typeof OFFICE, templateData: Record<string, unknown>) => {
        posts.length = 0;
        enqueued.length = 0;
        const response = await invoke(new Request("http://inquiry.local/functions/v1/send-transactional-email", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ templateName, templateData }),
        }));
        return { status: response.status, body: await response.text() };
      };

      const benignData = {
        fullName: "Lead Person",
        email: LEAD_EMAIL,
        phone: BENIGN_PHONE,
        message: "North lot pool house",
        projectType: "New custom home",
        style: "Anglo-Caribbean",
      };

      for (const name of Object.keys(OFFICE) as Array<keyof typeof OFFICE>) {
        const benign = await post(name, benignData);
        if (benign.status !== 200) {
          throw new Error(`${name} rejected a plain address (${benign.status}): ${benign.body}`);
        }
        const payload = enqueued.at(-1)?.payload;
        if (!payload?.html || payload.to !== OFFICE[name]) {
          throw new Error(`${name} did not queue the office copy: ${JSON.stringify(enqueued.at(-1))}`);
        }
        assertBenignMailto(payload.html);
        assertBenignTel(payload.html);
        assertSafeContactLinks(payload.html);
        assertSafeContactLinks(payload.text ?? "");
      }

      const attacks: Array<Record<string, unknown>> = [
        ...emailAttacks.map((email) => ({ ...benignData, email })),
        ...phoneAttacks.map((phone) => ({ ...benignData, phone })),
      ];

      for (const name of Object.keys(OFFICE) as Array<keyof typeof OFFICE>) {
        for (const templateData of attacks) {
          const result = await post(name, templateData);
          const queued = enqueued.at(-1)?.payload;
          const links = collectLinks(`${queued?.html ?? ""}\n${queued?.text ?? ""}`);
          if (result.status >= 400 && result.status < 500 && posts.length === 0) {
            continue;
          }
          throw new Error(
            `${name} accepted ${JSON.stringify(templateData.email)} / ${JSON.stringify(templateData.phone)} ` +
              `with status ${result.status}. writes=${posts.map((post) => post.pathname).join(",")} ` +
              `to=${queued?.to ?? ""} links=${links.join(" | ")} body=${result.body}`,
          );
        }
      }
    } finally {
      Deno.serve = originalServe;
      await supabase.shutdown();
    }
  },
});
