// Security spec for inquiry-email suppression.
//
// A mailbox that unsubscribed, bounced, or complained must not be handed to the
// mail sender under another spelling of the same mailbox. Gmail delivers dotted
// local parts, plus tags, and googlemail.com to that mailbox. Plus tags are
// stripped for every domain. Dots stay significant outside gmail.com.
//
// Run from the repository root:
//   deno test -c tests/deno.json --allow-net --allow-env --allow-read tests/email-opt-out-alias.test.ts
//
// These tests fail while an alias of a suppressed mailbox is still queued or posted.

import { assert, assertEquals } from 'jsr:@std/assert@1'
import { getStore, resetStore, type QueueMessage } from './support/store.ts'
import { capturedServers, expectServer, installFunctionServeCapture } from './support/serve-capture.ts'

const TEST_API_KEY = 'test-lovable-api-key'
const SINK_BODIES: Record<string, unknown>[] = []

const sink = Deno.serve({ port: 0, hostname: '127.0.0.1', onListen() {} }, async (req) => {
  const path = new URL(req.url).pathname
  if (path.endsWith('/prepare-uploads')) {
    return new Response(null, { status: 204 })
  }
  const body = await req.json()
  SINK_BODIES.push(body)
  return Response.json({ success: true, message_id: 'local-sink' })
})

Deno.env.set('LOVABLE_SEND_URL', `http://127.0.0.1:${(sink.addr as Deno.NetAddr).port}/v1/messaging/email/send`)
Deno.env.set('SUPABASE_URL', 'http://127.0.0.1')
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-key')
Deno.env.set('LOVABLE_API_KEY', TEST_API_KEY)

installFunctionServeCapture()

expectServer('send')
await import('../supabase/functions/send-transactional-email/index.ts')
expectServer('unsubscribe')
await import('../supabase/functions/handle-email-unsubscribe/index.ts')
expectServer('suppression')
await import('../supabase/functions/handle-email-suppression/index.ts')
expectServer('queue')
await import('../supabase/functions/process-email-queue/index.ts')

const base = Object.fromEntries(capturedServers().map((server) => [server.name, `http://127.0.0.1:${server.port}`]))

function testCase(name: string, fn: () => Promise<void>): void {
  Deno.test({ name, sanitizeOps: false, sanitizeResources: false, fn })
}

type TemplateName = 'contact-confirmation' | 'style-book-confirmation'

function serviceJwt(): string {
  const encode = (value: object) =>
    btoa(JSON.stringify(value)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode({ role: 'service_role' })}.test-signature`
}

// Same mailbox as Gmail documents it: trim, case-fold, map googlemail.com to
// gmail.com, drop dots in a gmail.com local part, and drop a plus tag.
function canonicalMailbox(address: string): string | null {
  const trimmed = address.trim().toLowerCase()
  if (!/^[^\s@]+@[^\s@]+$/.test(trimmed)) return null
  const at = trimmed.lastIndexOf('@')
  let local = trimmed.slice(0, at)
  let domain = trimmed.slice(at + 1)
  if (domain === 'googlemail.com') domain = 'gmail.com'
  const plus = local.indexOf('+')
  if (plus >= 0) local = local.slice(0, plus)
  if (domain === 'gmail.com') local = local.replaceAll('.', '')
  if (!local || !domain || local.startsWith('.') || local.endsWith('.')) return null
  return `${local}@${domain}`
}

function addressesOf(body: Record<string, unknown>): string[] {
  const found: string[] = []
  if (typeof body.to === 'string') found.push(body.to)
  for (const field of ['cc', 'bcc'] as const) {
    const value = body[field]
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') found.push(item)
      }
    }
  }
  return found
}

function releaseVisibility(): void {
  for (const queue of Object.values(getStore().queues)) {
    for (const message of queue) message.inFlight = false
  }
}

function queuedPayloads(): Record<string, unknown>[] {
  const payloads: Record<string, unknown>[] = []
  for (const [name, queue] of Object.entries(getStore().queues)) {
    if (name.endsWith('_dlq')) continue
    for (const message of queue as QueueMessage[]) payloads.push(message.message)
  }
  return payloads
}

function mailTouching(mailbox: string): string[] {
  const key = canonicalMailbox(mailbox)
  assert(key, `test mailbox is not a single address: ${mailbox}`)
  const seen: string[] = []
  for (const body of SINK_BODIES) {
    for (const address of addressesOf(body)) {
      if (canonicalMailbox(address) === key) seen.push(address)
    }
  }
  for (const payload of queuedPayloads()) {
    for (const address of addressesOf(payload)) {
      if (canonicalMailbox(address) === key) seen.push(address)
    }
  }
  return seen
}

function assertNotMailed(mailbox: string): void {
  assertEquals(mailTouching(mailbox), [], `mail for ${canonicalMailbox(mailbox)} was queued or posted`)
}

function assertMailed(mailbox: string): void {
  const key = canonicalMailbox(mailbox)
  const posted = SINK_BODIES.flatMap((body) => addressesOf(body)).filter((address) => canonicalMailbox(address) === key)
  assert(posted.length > 0, `expected a posted message for ${key}`)
}

async function sendInquiry(templateName: TemplateName, recipientEmail: string): Promise<Response> {
  return await fetch(base.send, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      templateName,
      recipientEmail,
      idempotencyKey: `inquiry-${templateName}-${recipientEmail}-${crypto.randomUUID()}`,
      templateData: templateName === 'style-book-confirmation'
        ? { firstName: 'Ada', style: 'Anglo-Caribbean' }
        : { firstName: 'Ada', projectType: 'New custom home' },
    }),
  })
}

async function runQueue(): Promise<void> {
  const response = await fetch(base.queue, {
    method: 'POST',
    headers: { authorization: `Bearer ${serviceJwt()}` },
  })
  await response.text()
  releaseVisibility()
}

async function deliverInquiry(templateName: TemplateName, recipientEmail: string): Promise<void> {
  const response = await sendInquiry(templateName, recipientEmail)
  await response.text()
  await runQueue()
}

function suppress(email: string, reason: 'unsubscribe' | 'bounce' | 'complaint'): void {
  getStore().tables.suppressed_emails.push({
    id: crypto.randomUUID(),
    email,
    reason,
    metadata: null,
    created_at: new Date().toISOString(),
  })
}

async function signSuppression(email: string, reason: 'bounce' | 'complaint' | 'unsubscribe'): Promise<Request> {
  const body = JSON.stringify({
    data: {
      email,
      reason,
      message_id: crypto.randomUUID(),
      is_retry: false,
      retry_count: 0,
    },
  })
  const timestamp = String(Date.now())
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(TEST_API_KEY),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(`${timestamp}.${body}`),
  )
  const hex = Array.from(new Uint8Array(signature)).map((byte) => byte.toString(16).padStart(2, '0')).join('')
  return new Request(base.suppression, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-lovable-timestamp': timestamp,
      'x-lovable-signature': `sha256=${hex}`,
    },
    body,
  })
}

function resetCase(): void {
  resetStore()
  SINK_BODIES.length = 0
}

testCase('exact suppressed address is not posted', async () => {
  resetCase()
  suppress('patron@gmail.com', 'unsubscribe')
  await deliverInquiry('contact-confirmation', 'patron@gmail.com')
  assertNotMailed('patron@gmail.com')
})

testCase('a different mailbox is still posted', async () => {
  resetCase()
  suppress('patron@gmail.com', 'unsubscribe')
  await deliverInquiry('contact-confirmation', 'other.person@gmail.com')
  assertMailed('other.person@gmail.com')
  assertNotMailed('patron@gmail.com')
})

testCase('dots outside gmail.com are a different mailbox', async () => {
  resetCase()
  suppress('ada@example.com', 'complaint')
  await deliverInquiry('style-book-confirmation', 'a.da@example.com')
  assertMailed('a.da@example.com')
  assertNotMailed('ada@example.com')
})

const aliasCases: Array<{ template: TemplateName; recipient: string; stored: string }> = [
  { template: 'contact-confirmation', recipient: 'patron+news@gmail.com', stored: 'patron@gmail.com' },
  { template: 'style-book-confirmation', recipient: 'p.a.t.r.o.n@gmail.com', stored: 'patron@gmail.com' },
  { template: 'contact-confirmation', recipient: 'patron@googlemail.com', stored: 'patron@gmail.com' },
  { template: 'style-book-confirmation', recipient: 'P.a.t.r.o.n+Tag@GoogleMail.com', stored: 'patron@gmail.com' },
  { template: 'contact-confirmation', recipient: '  patron+tag@gmail.com  ', stored: 'patron@gmail.com' },
  { template: 'style-book-confirmation', recipient: 'Patron@Gmail.com', stored: 'patron@gmail.com' },
  { template: 'contact-confirmation', recipient: 'ada+list@example.com', stored: 'ada@example.com' },
]

for (const item of aliasCases) {
  testCase(
    `${item.template} does not mail ${JSON.stringify(item.recipient)} when ${item.stored} is suppressed`,
    async () => {
      resetCase()
      suppress(item.stored, 'unsubscribe')
      await deliverInquiry(item.template, item.recipient)
      assertNotMailed(item.stored)
    },
  )
}

testCase('unsubscribe of a plus-tag stores the mailbox, not only that spelling', async () => {
  resetCase()
  await deliverInquiry('contact-confirmation', 'patron+news@gmail.com')
  assertMailed('patron+news@gmail.com')

  const tokenRow = getStore().tables.email_unsubscribe_tokens[0]
  assert(tokenRow?.token, 'send did not store an unsubscribe token')
  const response = await fetch(base.unsubscribe, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: tokenRow.token }),
  })
  assertEquals(response.status, 200)
  await response.text()

  SINK_BODIES.length = 0
  for (const recipient of ['patron@gmail.com', 'p.a.tron@gmail.com', 'patron@googlemail.com', 'patron+other@gmail.com']) {
    await deliverInquiry('style-book-confirmation', recipient)
    assertNotMailed('patron@gmail.com')
  }
})

testCase('bounce of a googlemail alias suppresses the gmail mailbox', async () => {
  resetCase()
  const request = await signSuppression('p.a.tron+bounce@googlemail.com', 'bounce')
  const recorded = await fetch(request)
  assertEquals(recorded.status, 200)
  await recorded.text()

  await deliverInquiry('contact-confirmation', 'patron@gmail.com')
  assertNotMailed('patron@gmail.com')
})

testCase('complaint of a dotted gmail alias suppresses every spelling of that mailbox', async () => {
  resetCase()
  const request = await signSuppression('p.a.t.ron@gmail.com', 'complaint')
  const recorded = await fetch(request)
  assertEquals(recorded.status, 200)
  await recorded.text()

  for (const recipient of ['patron@gmail.com', 'patron+spam@gmail.com', 'patron@googlemail.com']) {
    await deliverInquiry('style-book-confirmation', recipient)
    assertNotMailed('patron@gmail.com')
  }
})

testCase('shutdown listeners', async () => {
  await sink.shutdown()
  for (const server of capturedServers()) await server.shutdown()
})
