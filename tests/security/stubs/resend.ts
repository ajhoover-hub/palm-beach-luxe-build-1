/**
 * Records the message Resend 2.0.0 would post. emails.send forwards a string
 * html body unchanged (resend@2.0.0 build/src/emails/emails.js create()).
 */
export type RecordedSend = {
  from?: string;
  to?: string[];
  subject?: string;
  html?: string;
};

export class Resend {
  emails: { send: (payload: RecordedSend) => Promise<{ data: { id: string }; error: null }> };

  constructor(_key?: string) {
    if (!Array.isArray(Reflect.get(globalThis, "__resendSends"))) {
      Reflect.set(globalThis, "__resendSends", []);
    }
    this.emails = {
      send: (payload: RecordedSend) => {
        const current = Reflect.get(globalThis, "__resendSends");
        const bucket = Array.isArray(current) ? current as RecordedSend[] : [];
        if (!Array.isArray(current)) {
          Reflect.set(globalThis, "__resendSends", bucket);
        }
        bucket.push(payload);
        return Promise.resolve({ data: { id: "test-send" }, error: null });
      },
    };
  }
}
