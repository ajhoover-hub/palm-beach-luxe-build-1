// Replaces npm:@supabase/supabase-js@2 for tests.
// .eq() keeps the caller's value and matches with exact equality, the same
// comparison PostgREST builds as `eq.<value>` (see @supabase/postgrest-js).
// This module does not trim, lowercase, or fold email aliases.

import { getStore, type QueueMessage, type Row } from './store.ts'

// `any` matches the untyped Supabase client the functions already call.
// deno-lint-ignore no-explicit-any
type Result = { data: any; error: { message: string; code?: string } | null }

type Predicate = (row: Row) => boolean

class Builder implements PromiseLike<Result> {
  private op: 'select' | 'insert' | 'upsert' | 'update' = 'select'
  private filters: Predicate[] = []
  private patch: Row | null = null
  private rows: Row[] = []
  private onConflict = 'id'
  private ignoreDuplicates = false
  private returning = false
  private limitN: number | null = null

  constructor(private table: string) {}

  select(_columns?: string): this {
    this.returning = true
    if (this.op === 'select') {
      // from().select()
    }
    return this
  }

  insert(row: Row | Row[]): this {
    this.op = 'insert'
    this.rows = Array.isArray(row) ? row.map((item) => ({ ...item })) : [{ ...row }]
    return this
  }

  upsert(row: Row | Row[], options?: { onConflict?: string; ignoreDuplicates?: boolean }): this {
    this.op = 'upsert'
    this.rows = Array.isArray(row) ? row.map((item) => ({ ...item })) : [{ ...row }]
    this.onConflict = options?.onConflict ?? 'id'
    this.ignoreDuplicates = options?.ignoreDuplicates ?? false
    return this
  }

  update(patch: Row): this {
    this.op = 'update'
    this.patch = { ...patch }
    return this
  }

  eq(column: string, value: unknown): this {
    this.filters.push((row) => row[column] === value)
    return this
  }

  neq(column: string, value: unknown): this {
    this.filters.push((row) => row[column] !== value)
    return this
  }

  in(column: string, values: readonly unknown[]): this {
    const allowed = new Set(values)
    this.filters.push((row) => allowed.has(row[column]))
    return this
  }

  is(column: string, value: boolean | null): this {
    this.filters.push((row) => (value === null ? row[column] == null : row[column] === value))
    return this
  }

  not(column: string, operator: string, value: unknown): this {
    if (operator === 'is' && value === null) {
      this.filters.push((row) => row[column] != null)
      return this
    }
    if (operator === 'eq') {
      this.filters.push((row) => row[column] !== value)
      return this
    }
    throw new Error(`supabase stub: unsupported not(${column}, ${operator})`)
  }

  filter(column: string, operator: string, value: unknown): this {
    if (operator === 'eq') return this.eq(column, value)
    if (operator === 'neq') return this.neq(column, value)
    if (operator === 'is') return this.is(column, value as boolean | null)
    if (operator === 'in') return this.in(column, value as readonly unknown[])
    throw new Error(`supabase stub: unsupported filter operator ${operator}`)
  }

  or(filters: string): this {
    const preds = filters.split(',').map((part) => {
      const match = part.match(/^([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\.(.*)$/)
      if (!match) throw new Error(`supabase stub: unsupported or() term ${part}`)
      const [, column, operator, raw] = match
      if (operator === 'eq') return (row: Row) => String(row[column]) === raw
      if (operator === 'neq') return (row: Row) => String(row[column]) !== raw
      if (operator === 'is' && raw === 'null') return (row: Row) => row[column] == null
      throw new Error(`supabase stub: unsupported or() operator ${operator}`)
    })
    this.filters.push((row) => preds.some((pred) => pred(row)))
    return this
  }

  ilike(column: string, pattern: string): this {
    const regex = wildcardToRegExp(pattern, true)
    this.filters.push((row) => regex.test(String(row[column] ?? '')))
    return this
  }

  like(column: string, pattern: string): this {
    const regex = wildcardToRegExp(pattern, false)
    this.filters.push((row) => regex.test(String(row[column] ?? '')))
    return this
  }

  limit(count: number): this {
    this.limitN = count
    return this
  }

  order(_column: string, _options?: unknown): this {
    return this
  }

  maybeSingle(): Promise<Result> {
    const result = this.execute()
    if (result.error) return Promise.resolve(result)
    const rows = asRows(result.data)
    if (rows.length === 0) return Promise.resolve({ data: null, error: null })
    if (rows.length > 1) {
      return Promise.resolve({
        data: null,
        error: { message: 'multiple rows returned', code: 'PGRST116' },
      })
    }
    return Promise.resolve({ data: rows[0], error: null })
  }

  single(): Promise<Result> {
    const result = this.execute()
    if (result.error) return Promise.resolve(result)
    const rows = asRows(result.data)
    if (rows.length !== 1) {
      return Promise.resolve({
        data: null,
        error: { message: 'JSON object requested, multiple (or no) rows returned', code: 'PGRST116' },
      })
    }
    return Promise.resolve({ data: rows[0], error: null })
  }

  then<TResult1 = Result, TResult2 = never>(
    onfulfilled?: ((value: Result) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return Promise.resolve().then(() => this.execute()).then(onfulfilled, onrejected)
  }

  private matching(): Row[] {
    const table = getStore().tables[this.table] ?? []
    let rows = table.filter((row) => this.filters.every((pred) => pred(row)))
    if (this.limitN != null) rows = rows.slice(0, this.limitN)
    return rows
  }

  private execute(): Result {
    const store = getStore()
    if (!store.tables[this.table]) store.tables[this.table] = []
    const table = store.tables[this.table]

    if (this.op === 'insert') {
      for (const row of this.rows) table.push(withId(row))
      return { data: null, error: null }
    }

    if (this.op === 'upsert') {
      const keys = this.onConflict.split(',').map((key) => key.trim()).filter(Boolean)
      for (const row of this.rows) {
        const existing = table.find((current) => keys.every((key) => current[key] === row[key]))
        if (!existing) {
          table.push(withId(row))
        } else if (!this.ignoreDuplicates) {
          Object.assign(existing, row)
        }
      }
      return { data: null, error: null }
    }

    if (this.op === 'update') {
      const matched = this.matching()
      for (const row of matched) Object.assign(row, this.patch)
      return this.returning
        ? { data: matched.map((row) => structuredClone(row)), error: null }
        : { data: null, error: null }
    }

    return { data: this.matching().map((row) => structuredClone(row)), error: null }
  }
}

function asRows(data: unknown): Row[] {
  if (Array.isArray(data)) return data as Row[]
  if (data && typeof data === 'object') return [data as Row]
  return []
}

function withId(row: Row): Row {
  if (row.id == null) return { id: crypto.randomUUID(), ...row }
  return { ...row }
}

function wildcardToRegExp(pattern: string, insensitive: boolean): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\*+]/g, '\\$&').replaceAll('%', '.*').replaceAll('_', '.')
  return new RegExp(`^${escaped}$`, insensitive ? 'i' : '')
}

function enqueue(queueName: string, payload: Record<string, unknown>): number {
  const store = getStore()
  if (!store.queues[queueName]) store.queues[queueName] = []
  const msgId = store.nextMsgId++
  store.queues[queueName].push({
    msg_id: msgId,
    read_ct: 0,
    message: structuredClone(payload),
    enqueued_at: new Date().toISOString(),
    inFlight: false,
  })
  return msgId
}

function readBatch(queueName: string, batchSize: number): QueueMessage[] {
  const queue = getStore().queues[queueName] ?? []
  const visible = queue.filter((message) => !message.inFlight).slice(0, batchSize)
  for (const message of visible) {
    message.inFlight = true
    message.read_ct += 1
  }
  return visible.map((message) => ({
    msg_id: message.msg_id,
    read_ct: message.read_ct,
    message: structuredClone(message.message),
    enqueued_at: message.enqueued_at,
    inFlight: true,
  }))
}

type EmailBatchRow = {
  msg_id: number
  read_ct: number
  // deno-lint-ignore no-explicit-any
  message: any
  enqueued_at: string
}

export function createClient(_url?: string, _key?: string) {
  const client = {
    from(table: string) {
      return new Builder(table)
    },
    rpc(name: string, args: Record<string, unknown> = {}): Promise<Result> {
      if (name === 'enqueue_email') {
        const id = enqueue(String(args.queue_name), args.payload as Record<string, unknown>)
        return Promise.resolve({ data: id, error: null })
      }
      if (name === 'read_email_batch') {
        const rows = readBatch(String(args.queue_name), Number(args.batch_size ?? 10))
        return Promise.resolve({
          data: rows.map((row) => ({
            msg_id: row.msg_id,
            read_ct: row.read_ct,
            message: row.message,
            enqueued_at: row.enqueued_at,
          })),
          error: null,
        })
      }
      if (name === 'delete_email') {
        const queue = getStore().queues[String(args.queue_name)] ?? []
        const index = queue.findIndex((message) => message.msg_id === args.message_id)
        if (index >= 0) queue.splice(index, 1)
        return Promise.resolve({ data: index >= 0, error: null })
      }
      if (name === 'move_to_dlq') {
        const source = getStore().queues[String(args.source_queue)] ?? []
        const index = source.findIndex((message) => message.msg_id === args.message_id)
        if (index >= 0) source.splice(index, 1)
        const id = enqueue(String(args.dlq_name), (args.payload ?? {}) as Record<string, unknown>)
        return Promise.resolve({ data: id, error: null })
      }
      return Promise.resolve({
        data: null,
        error: { message: `supabase stub: unsupported rpc ${name}` },
      })
    },
  }
  return client as {
    from: (table: string) => Builder
    rpc: {
      (
        name: 'read_email_batch',
        args?: Record<string, unknown>,
      ): Promise<{ data: EmailBatchRow[]; error: null }>
      // deno-lint-ignore no-explicit-any
      (name: string, args?: Record<string, unknown>): Promise<{ data: any; error: any }>
    }
  }
}
