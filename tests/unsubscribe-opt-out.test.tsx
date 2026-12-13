import { act, cleanup, render, waitFor } from "@testing-library/react";
import { HelmetProvider } from "react-helmet-async";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { supabase } from "@/integrations/supabase/client";
import Unsubscribe from "@/pages/Unsubscribe";

/**
 * Security property under test:
 * A recipient who opens the public email preferences page with their own
 * unsubscribe token can finish opting out even when the build has no
 * VITE_SUPABASE_URL or VITE_SUPABASE_PUBLISHABLE_KEY. That address is then
 * on the suppression list, and a later inquiry confirmation is not queued.
 *
 * The stand-in answers only when the request is for the unsubscribe function
 * on the same project host the shared Supabase client already uses. Every
 * other URL is the marketing site and does not run the function. The
 * function steps follow supabase/functions/handle-email-unsubscribe/index.ts.
 * The queue decision follows the suppression check in
 * supabase/functions/send-transactional-email/index.ts.
 */

const RECIPIENT = "recipient@example.com";
const VALID_TOKEN = "preferences-page-opt-out-token";
const UNKNOWN_TOKEN = "preferences-page-unknown-token";

type TokenRow = { token: string; email: string; used_at: string | null };

const tokens = new Map<string, TokenRow>();
const suppressed = new Map<string, { email: string; reason: string }>();
const inquiryQueue: string[] = [];

let functionCalls = 0;
let pageRequests = 0;
let restoreFetch: (() => void) | undefined;

function projectUnsubscribeUrl(): URL {
  return new URL(`${supabase.functions.url}/handle-email-unsubscribe`);
}

function requestUrl(input: RequestInfo | URL): URL {
  const raw =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  return new URL(raw, window.location.href);
}

function isProjectUnsubscribe(url: URL): boolean {
  const expected = projectUnsubscribeUrl();
  return url.origin === expected.origin && url.pathname === expected.pathname;
}

function jsonResponse(data: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function bodyText(init: RequestInit | undefined): Promise<string> {
  const body = init?.body;
  if (body == null) return "";
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof Blob) return body.text();
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(body);
  if (ArrayBuffer.isView(body)) {
    return new TextDecoder().decode(
      new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
    );
  }
  return "";
}

/**
 * Same decisions as handle-email-unsubscribe: GET only validates, POST records
 * the address on the suppression list for the token that was presented.
 */
async function runUnsubscribeFunction(url: URL, init: RequestInit | undefined): Promise<Response> {
  functionCalls += 1;
  const method = (init?.method ?? "GET").toUpperCase();
  if (method === "OPTIONS") return new Response(null, { status: 200 });
  if (method !== "GET" && method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  let token = url.searchParams.get("token");
  if (method === "POST") {
    const contentType = new Headers(init?.headers).get("content-type") ?? "";
    const raw = await bodyText(init);
    if (contentType.includes("application/x-www-form-urlencoded")) {
      const params = new URLSearchParams(raw);
      if (!params.get("List-Unsubscribe")) {
        const formToken = params.get("token");
        if (formToken) token = formToken;
      }
    } else if (raw) {
      try {
        const body = JSON.parse(raw) as { token?: string };
        if (body.token) token = body.token;
      } catch {
        // Token stays the query value, matching the function.
      }
    }
  }

  if (!token) return jsonResponse({ error: "Token is required" }, 400);

  const tokenRecord = tokens.get(token);
  if (!tokenRecord) return jsonResponse({ error: "Invalid or expired token" }, 404);
  if (tokenRecord.used_at) return jsonResponse({ valid: false, reason: "already_unsubscribed" });
  if (method === "GET") return jsonResponse({ valid: true });

  if (tokenRecord.used_at) {
    return jsonResponse({ success: false, reason: "already_unsubscribed" });
  }
  tokenRecord.used_at = new Date().toISOString();
  const email = tokenRecord.email.toLowerCase();
  suppressed.set(email, { email, reason: "unsubscribe" });
  return jsonResponse({ success: true });
}

/**
 * Same gate as send-transactional-email before enqueue_email: a suppressed
 * address is not queued, and a token already marked used is not queued either.
 */
function queueInquiryConfirmation(recipientEmail: string): { queued: boolean } {
  const effectiveRecipient = recipientEmail.toLowerCase();
  if (suppressed.has(effectiveRecipient)) return { queued: false };

  const existing = [...tokens.values()].find((row) => row.email === effectiveRecipient);
  if (existing?.used_at) return { queued: false };

  inquiryQueue.push(effectiveRecipient);
  return { queued: true };
}

function installFetch() {
  const previous = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = requestUrl(input);
    pageRequests += 1;
    if (isProjectUnsubscribe(url)) return runUnsubscribeFunction(url, init);
    // Any other host, including a relative URL on the marketing site, is not
    // the unsubscribe function and cannot write the suppression list.
    return new Response("<!doctype html><title>Not found</title>", {
      status: 404,
      headers: { "Content-Type": "text/html" },
    });
  };
  restoreFetch = () => {
    globalThis.fetch = previous;
  };
}

function Preferences({ token }: { token: string }) {
  return (
    <HelmetProvider>
      <MemoryRouter initialEntries={[`/unsubscribe?token=${encodeURIComponent(token)}`]}>
        <Routes>
          <Route path="/unsubscribe" element={<Unsubscribe />} />
        </Routes>
      </MemoryRouter>
    </HelmetProvider>
  );
}

/** Use whatever opt-out control the page offers, including none. */
async function recipientAttemptsOptOut() {
  const clicked = new Set<Element>();
  let requestsAtRest = -1;
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (suppressed.has(RECIPIENT)) return;
    const controls = [
      ...document.querySelectorAll("main button, main input[type='submit'], main form"),
    ];
    const next = controls.find((element) => !clicked.has(element));
    if (next instanceof HTMLFormElement) {
      clicked.add(next);
      await act(async () => {
        next.requestSubmit();
      });
      continue;
    }
    if (next instanceof HTMLElement) {
      clicked.add(next);
      await act(async () => {
        next.click();
      });
      continue;
    }
    if (pageRequests > 0 && pageRequests === requestsAtRest) return;
    requestsAtRest = pageRequests;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
  }
}

beforeEach(() => {
  tokens.clear();
  suppressed.clear();
  inquiryQueue.length = 0;
  functionCalls = 0;
  pageRequests = 0;
  tokens.set(VALID_TOKEN, { token: VALID_TOKEN, email: RECIPIENT, used_at: null });
  installFetch();
});

afterEach(() => {
  cleanup();
  restoreFetch?.();
  restoreFetch = undefined;
});

describe("email preferences opt-out", () => {
  it("runs with no project URL or publishable key in the build", () => {
    expect(import.meta.env.VITE_SUPABASE_URL).toBeFalsy();
    expect(import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY).toBeFalsy();
  });

  it("records the recipient and blocks a later inquiry after they use the preferences page", async () => {
    render(<Preferences token={VALID_TOKEN} />);

    await waitFor(() => {
      expect(document.querySelector("main")).not.toBeNull();
    });
    await recipientAttemptsOptOut();

    expect(suppressed.has(RECIPIENT)).toBe(true);
    expect(queueInquiryConfirmation(RECIPIENT)).toEqual({ queued: false });
    expect(inquiryQueue).not.toContain(RECIPIENT);
  });

  it("does not suppress an address when the token is not valid", async () => {
    render(<Preferences token={UNKNOWN_TOKEN} />);
    await recipientAttemptsOptOut();

    expect(suppressed.has(RECIPIENT)).toBe(false);
    expect(queueInquiryConfirmation(RECIPIENT).queued).toBe(true);
  });

  it("still suppresses when the shared project client posts the same token", async () => {
    const { error } = await supabase.functions.invoke("handle-email-unsubscribe", {
      body: { token: VALID_TOKEN },
    });

    expect(error).toBeNull();
    expect(functionCalls).toBe(1);
    expect(suppressed.has(RECIPIENT)).toBe(true);
    expect(queueInquiryConfirmation(RECIPIENT).queued).toBe(false);
  });
});
