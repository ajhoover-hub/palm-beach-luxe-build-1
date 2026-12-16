// In-memory stand-in for the email tables and pgmq queues.
// Rows are stored exactly as the edge functions write them.
// Equality filters compare those stored strings with === and do not fold aliases.

export type Row = Record<string, unknown>

export type QueueMessage = {
  msg_id: number
  read_ct: number
  message: Record<string, unknown>
  enqueued_at: string
  inFlight: boolean
}

export type Store = {
  tables: Record<string, Row[]>
  queues: Record<string, QueueMessage[]>
  nextMsgId: number
}

export function createStore(): Store {
  return {
    tables: {
      suppressed_emails: [],
      email_send_log: [],
      email_unsubscribe_tokens: [],
      email_send_state: [
        {
          id: 1,
          retry_after_until: null,
          batch_size: 10,
          send_delay_ms: 0,
          auth_email_ttl_minutes: 15,
          transactional_email_ttl_minutes: 60,
        },
      ],
    },
    queues: {
      transactional_emails: [],
      auth_emails: [],
      transactional_emails_dlq: [],
      auth_emails_dlq: [],
    },
    nextMsgId: 1,
  }
}

let store = createStore()

export function getStore(): Store {
  return store
}

export function resetStore(): void {
  store = createStore()
}
