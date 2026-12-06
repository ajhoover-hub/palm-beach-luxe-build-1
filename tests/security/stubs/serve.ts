type Handler = (request: Request) => Response | Promise<Response>;

export function serve(handler: Handler): void {
  Reflect.set(globalThis, "__sendContactEmailHandler", handler);
}
