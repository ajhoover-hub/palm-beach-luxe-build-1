/** Shared checks for inquiry mailto/tel injection. Test-only. */

export const LEAD_EMAIL = "lead@example.com";
export const ATTACKER_EMAIL = "attacker@evil.test";
export const BENIGN_PHONE = "(561) 555-0100";

const DIAL_STRING = /^\+?[0-9().\s-]{7,40}$/;

export function decodeHtml(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|quot|lt|gt|apos|#39);/gi, (entity) => {
    const lower = entity.toLowerCase();
    if (lower === "&amp;") return "&";
    if (lower === "&quot;") return '"';
    if (lower === "&lt;") return "<";
    if (lower === "&gt;") return ">";
    if (lower === "&apos;" || lower === "&#39;") return "'";
    if (lower.startsWith("&#x")) return String.fromCodePoint(parseInt(entity.slice(3, -1), 16));
    if (lower.startsWith("&#")) return String.fromCodePoint(parseInt(entity.slice(2, -1), 10));
    return entity;
  });
}

export function collectLinks(document: string): string[] {
  const decoded = decodeHtml(document);
  const links: string[] = [];
  const attr = /href\s*=\s*("([^"]*)"|'([^']*)')/gi;
  let match: RegExpExecArray | null;
  while ((match = attr.exec(decoded)) !== null) {
    links.push((match[2] ?? match[3] ?? "").trim());
  }
  const mailto = /mailto:[^\s"'<>]+/gi;
  while ((match = mailto.exec(decoded)) !== null) {
    links.push(match[0]);
  }
  const tel = /tel:[^\n\r"'<>]+/gi;
  while ((match = tel.exec(decoded)) !== null) {
    links.push(match[0].trim());
  }
  return links.filter((link, index) =>
    !links.some((other, otherIndex) => otherIndex !== index && other.startsWith(link) && other.length > link.length)
  );
}

function evidence(document: string): string {
  const decoded = decodeHtml(document);
  const at = decoded.search(/mailto:|tel:|[?&](bcc|cc|to|subject|body)\s*=/i);
  if (at < 0) return decoded.slice(0, 240);
  return decoded.slice(Math.max(0, at - 30), at + 220);
}

function mailboxHeaders(href: string): URLSearchParams {
  const query = href.includes("?") ? href.slice(href.indexOf("?") + 1) : "";
  return new URLSearchParams(query);
}

export function assertSafeContactLinks(document: string, attacker = ATTACKER_EMAIL): void {
  const decoded = decodeHtml(document);
  if (/[?&](bcc|cc|to|subject|body)\s*=/i.test(decoded)) {
    throw new Error(`rendered inquiry still contains a mailbox header parameter: ${evidence(decoded)}`);
  }
  if (decoded.toLowerCase().includes(`,${attacker.toLowerCase()}`) ||
    decoded.toLowerCase().includes(`${attacker.toLowerCase()},`)) {
    throw new Error(`rendered inquiry lists the attacker mailbox beside another address: ${evidence(decoded)}`);
  }

  for (const href of collectLinks(decoded)) {
    if (href.includes("\n") || href.includes("\r")) {
      throw new Error(`link contains a newline: ${href}`);
    }
    const lower = href.toLowerCase();
    if (lower.startsWith("mailto:")) {
      const url = new URL(href);
      const headers = mailboxHeaders(href);
      for (const name of ["bcc", "cc", "to", "subject", "body"]) {
        const value = headers.get(name);
        if (value) {
          throw new Error(`mailto ${name} parameter is ${value} in ${href}`);
        }
      }
      if (url.search) {
        throw new Error(`mailto link still has a query: ${href}`);
      }
      const recipients = url.pathname.split(",").map((part) => decodeURIComponent(part)).filter(Boolean);
      if (recipients.length !== 1) {
        throw new Error(`mailto link has ${recipients.length} recipients: ${href}`);
      }
      if (recipients[0].toLowerCase() === attacker.toLowerCase()) {
        throw new Error(`mailto recipient is the attacker: ${href}`);
      }
    }
    if (lower.startsWith("tel:")) {
      const url = new URL(href);
      if (url.search) {
        throw new Error(`tel link still has a query: ${href}`);
      }
      const subscriber = decodeURIComponent(url.pathname);
      if (!DIAL_STRING.test(subscriber)) {
        throw new Error(`tel link is not a single dial string: ${href}`);
      }
    }
  }
}

export function assertBenignMailto(document: string, email = LEAD_EMAIL): void {
  const mailto = collectLinks(document).find((href) => href.toLowerCase().startsWith("mailto:"));
  if (!mailto) {
    throw new Error(`expected a mailto link for ${email}`);
  }
  const url = new URL(mailto);
  const address = decodeURIComponent(url.pathname);
  if (address !== email || url.search) {
    throw new Error(`expected mailto:${email} and found ${mailto}`);
  }
}

export function assertBenignTel(document: string, phone = BENIGN_PHONE): void {
  const tel = collectLinks(document).find((href) => href.toLowerCase().startsWith("tel:"));
  if (!tel) {
    throw new Error(`expected a tel link for ${phone}`);
  }
  const url = new URL(tel);
  const subscriber = decodeURIComponent(url.pathname);
  if (subscriber !== phone || url.search || !DIAL_STRING.test(subscriber)) {
    throw new Error(`expected tel:${phone} and found ${tel}`);
  }
}
