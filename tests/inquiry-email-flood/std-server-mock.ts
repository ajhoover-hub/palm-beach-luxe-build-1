// Stand-in for https://deno.land/std@0.190.0/http/server.ts serve().
//
// std Server.#serveHttp (server.ts around the handler call) invokes
// `this.#handler(requestEvent.request, connInfo)` and returns that response.
// It does not limit how often the handler runs. This records the handler so
// the test can call it the same way, with the request and connInfo, and does
// not open a port.

type Handler = (
  request: Request,
  connInfo: { remoteAddr: Deno.NetAddr; localAddr?: Deno.NetAddr },
) => Response | Promise<Response>

const KEY = "__sendContactEmailHandler"

export function serve(handler: Handler): Promise<void> {
  ;(globalThis as Record<string, unknown>)[KEY] = handler
  return Promise.resolve()
}

export function sendContactEmailHandler(): Handler | undefined {
  return (globalThis as Record<string, unknown>)[KEY] as Handler | undefined
}
