/**
 * send-contact-email interpolates the same email and phone fields into
 * mailto and tel links. These cases fail until that function refuses anything
 * other than one plain address and one dial string before it sends.
 */
import {
  ATTACKER_EMAIL,
  BENIGN_PHONE,
  LEAD_EMAIL,
  assertBenignMailto,
  assertBenignTel,
  assertSafeContactLinks,
  collectLinks,
} from "./link_assertions.ts";
import type { RecordedSend } from "./stubs/resend.ts";

type Handler = (request: Request) => Response | Promise<Response>;

const OFFICE = "aj@bmbpalmbeach.com";

function sends(): RecordedSend[] {
  return (Reflect.get(globalThis, "__resendSends") as RecordedSend[] | undefined) ?? [];
}

function resetSends() {
  Reflect.set(globalThis, "__resendSends", []);
}

Deno.test({
  name: "send-contact-email rejects injected contact fields before sending",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    Deno.env.set("RESEND_API_KEY", "test-resend-key-placeholder");
    resetSends();
    await import("../../supabase/functions/send-contact-email/index.ts");
    const handler = Reflect.get(globalThis, "__sendContactEmailHandler") as Handler | undefined;
    if (!handler) {
      throw new Error("send-contact-email did not register a request handler");
    }

    const post = async (body: Record<string, unknown>) => {
      resetSends();
      const response = await handler(new Request("http://inquiry.local/functions/v1/send-contact-email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }));
      return { status: response.status, body: await response.text(), sent: sends().slice() };
    };

    const benign = await post({
      firstName: "Lead",
      lastName: "Person",
      email: LEAD_EMAIL,
      phone: BENIGN_PHONE,
      message: "North lot pool house",
      projectType: "New custom home",
    });
    if (benign.status !== 200 || benign.sent.length === 0) {
      throw new Error(`plain contact email was not sent (${benign.status}): ${benign.body}`);
    }
    const team = benign.sent[0];
    if (!team.to?.includes(OFFICE)) {
      throw new Error(`team copy was not addressed to the office: ${JSON.stringify(team.to)}`);
    }
    assertBenignMailto(team.html ?? "");
    assertBenignTel(team.html ?? "");
    assertSafeContactLinks(team.html ?? "");
    for (const message of benign.sent) {
      for (const recipient of message.to ?? []) {
        if (recipient !== LEAD_EMAIL && recipient !== OFFICE) {
          throw new Error(`unexpected recipient ${recipient}`);
        }
      }
    }

    const attacks = [
      { email: `${LEAD_EMAIL}?bcc=${ATTACKER_EMAIL}`, phone: BENIGN_PHONE },
      { email: `${LEAD_EMAIL}?cc=${ATTACKER_EMAIL}`, phone: BENIGN_PHONE },
      { email: `${LEAD_EMAIL},${ATTACKER_EMAIL}`, phone: BENIGN_PHONE },
      { email: `${LEAD_EMAIL}\r\nBcc: ${ATTACKER_EMAIL}`, phone: BENIGN_PHONE },
      { email: LEAD_EMAIL, phone: "+15555550123;ext=999" },
      { email: LEAD_EMAIL, phone: "+15555550100,999" },
      { email: LEAD_EMAIL, phone: "+15555550100?param=1" },
    ];

    for (const fields of attacks) {
      const result = await post({
        firstName: "Lead",
        lastName: "Person",
        message: "North lot pool house",
        ...fields,
      });
      if (result.status >= 400 && result.status < 500 && result.sent.length === 0) {
        continue;
      }
      const links = result.sent.flatMap((message) => collectLinks(message.html ?? ""));
      const recipients = result.sent.flatMap((message) => message.to ?? []);
      throw new Error(
        `send-contact-email accepted ${JSON.stringify(fields)} with status ${result.status}. ` +
          `recipients=${recipients.join(",")} links=${links.join(" | ")}`,
      );
    }

    const styleBook = await post({
      firstName: "Lead",
      email: `${LEAD_EMAIL}?bcc=${ATTACKER_EMAIL}`,
      phone: "+15555550123;ext=999",
      source: "style-book",
      style: "Anglo-Caribbean",
    });
    if (styleBook.status >= 400 && styleBook.status < 500 && styleBook.sent.length === 0) {
      return;
    }
    const links = styleBook.sent.flatMap((message) => collectLinks(message.html ?? ""));
    throw new Error(
      `style-book send-contact-email accepted injected fields with status ${styleBook.status}. links=${links.join(" | ")}`,
    );
  },
});
