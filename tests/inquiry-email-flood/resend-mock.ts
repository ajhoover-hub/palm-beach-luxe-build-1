// Stand-in for https://esm.sh/resend@2.0.0, built from resend@2.0.0
// build/src/emails/emails.js and build/src/resend.js.
//
// Emails.send calls create(). create() renders payload.react when present,
// then resend.post('/emails', payload), which JSON.stringifies that object
// and POSTs it to https://api.resend.com/emails. send-contact-email passes
// html, not react, so the body is the payload unchanged aside from JSON.
// This records that JSON body and does not add a rate limit.

export interface RecordedResendSend {
  path: string
  body: Record<string, unknown>
}

const STORE_KEY = "__contactEmailSends"

export function resetContactEmailSends(): RecordedResendSend[] {
  const sends: RecordedResendSend[] = []
  ;(globalThis as Record<string, unknown>)[STORE_KEY] = sends
  return sends
}

export function contactEmailSends(): RecordedResendSend[] {
  const sends = (globalThis as Record<string, unknown>)[STORE_KEY] as RecordedResendSend[] | undefined
  if (!sends) throw new Error("contact email send store was not reset")
  return sends
}

export class Resend {
  emails: {
    send: (payload: Record<string, unknown>) => Promise<{ data: { id: string }; error: null }>
  }

  constructor(_key?: string) {
    this.emails = {
      send: async (payload) => {
        const body = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>
        contactEmailSends().push({ path: "/emails", body })
        return { data: { id: "local-resend" }, error: null }
      },
    }
  }
}
