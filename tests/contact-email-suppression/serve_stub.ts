// Replaces deno.land/std http serve so the contact function's handler can be
// called in-process. The production module invokes serve() at import time.

type Handler = (request: Request) => Response | Promise<Response>;

export function serve(handler: Handler): void {
  Reflect.set(globalThis, "__sendContactEmailHandler", handler);
}
