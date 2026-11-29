// Stand-in for the service-role client used by send-transactional-email.
//
// enqueue_email (supabase/migrations/20260603215630_email_infra.sql:137-147)
// calls pgmq.send(queue_name, payload) and, if the queue table is missing,
// pgmq.create then pgmq.send. It does not read the payload, cap its size,
// or count previous sends. This store does the same: it keeps the payload
// and returns a bigint-shaped id. It must not grow a limit of its own, or
// the tests would pass while the handler is still unbounded.

export interface SendLogRow {
  message_id?: string
  template_name?: string
  recipient_email?: string
  status?: string
  error_message?: string
}

export interface EnqueueArgs {
  queue_name: string
  payload: Record<string, unknown>
}

export interface InquiryEmailStore {
  inserts: Array<{ table: string; row: SendLogRow }>
  upserts: Array<{ table: string; row: Record<string, unknown> }>
  rpcs: Array<{ name: string; args: EnqueueArgs }>
  tokens: Map<string, { token: string; used_at: string | null }>
  suppressed: Set<string>
}

const STORE_KEY = "__inquiryEmailStore"

export function resetInquiryEmailStore(): InquiryEmailStore {
  const state: InquiryEmailStore = {
    inserts: [],
    upserts: [],
    rpcs: [],
    tokens: new Map(),
    suppressed: new Set(),
  }
  ;(globalThis as Record<string, unknown>)[STORE_KEY] = state
  return state
}

export function inquiryEmailStore(): InquiryEmailStore {
  const state = (globalThis as Record<string, unknown>)[STORE_KEY] as InquiryEmailStore | undefined
  if (!state) {
    throw new Error("inquiry email store was not reset before createClient")
  }
  return state
}

export function createClient(_url?: string, _key?: string) {
  const state = inquiryEmailStore()
  return {
    from(table: string) {
      const filters: Record<string, string> = {}
      const builder = {
        select() {
          return builder
        },
        eq(column: string, value: string) {
          filters[column] = value
          return builder
        },
        maybeSingle() {
          if (table === "suppressed_emails") {
            const email = filters.email ?? ""
            return Promise.resolve({
              data: state.suppressed.has(email) ? { id: "suppressed" } : null,
              error: null,
            })
          }
          if (table === "email_unsubscribe_tokens") {
            const email = filters.email ?? ""
            return Promise.resolve({
              data: state.tokens.get(email) ?? null,
              error: null,
            })
          }
          return Promise.resolve({ data: null, error: null })
        },
        insert(row: SendLogRow) {
          state.inserts.push({ table, row: { ...row } })
          return Promise.resolve({ data: null, error: null })
        },
        upsert(row: Record<string, unknown>) {
          state.upserts.push({ table, row: { ...row } })
          if (table === "email_unsubscribe_tokens" && typeof row.email === "string") {
            if (!state.tokens.has(row.email)) {
              state.tokens.set(row.email, {
                token: String(row.token ?? ""),
                used_at: null,
              })
            }
          }
          return Promise.resolve({ data: null, error: null })
        },
      }
      return builder
    },
    rpc(name: string, args: EnqueueArgs) {
      state.rpcs.push({
        name,
        args: {
          queue_name: args.queue_name,
          payload: args.payload,
        },
      })
      return Promise.resolve({ data: state.rpcs.length, error: null })
    },
  }
}
