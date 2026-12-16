// The edge functions call Deno.serve() at import time. Capture those listeners
// on an ephemeral port so tests can POST to the real handlers.

export type CapturedServer = {
  name: string
  port: number
  shutdown: () => Promise<void>
}

const captured: CapturedServer[] = []
let pendingName = 'function'
let installed = false

export function expectServer(name: string): void {
  pendingName = name
}

export function capturedServers(): CapturedServer[] {
  return captured
}

export function installFunctionServeCapture(): void {
  if (installed) return
  installed = true
  const original = Deno.serve.bind(Deno)
  Deno.serve = ((...args: unknown[]) => {
    let options: Record<string, unknown> = {}
    let handler: (request: Request) => Response | Promise<Response>
    if (typeof args[0] === 'function') {
      handler = args[0] as (request: Request) => Response | Promise<Response>
    } else {
      options = { ...(args[0] as Record<string, unknown>) }
      handler = args[1] as (request: Request) => Response | Promise<Response>
    }
    const server = original({
      ...options,
      hostname: '127.0.0.1',
      port: 0,
      onListen() {},
    }, handler)
    const port = (server.addr as Deno.NetAddr).port
    captured.push({
      name: pendingName,
      port,
      shutdown: () => server.shutdown(),
    })
    pendingName = 'function'
    return server
  }) as typeof Deno.serve
}
