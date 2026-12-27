// In-memory stand-in for the PostgREST queries and pgmq RPC wrappers the email
// edge functions use. Equality is case-sensitive, matching PostgREST.
// `.is(column, null)` matches null and missing values.

export type Row = Record<string, unknown>;

type Filter =
  | { op: "eq"; column: string; value: unknown }
  | { op: "in"; column: string; value: unknown[] }
  | { op: "is"; column: string; value: null }
  | { op: "not"; column: string; operator: string; value: unknown };

interface QueryResult {
  // The edge functions use the untyped supabase-js client, so results stay `any`.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
  error: { message: string } | null;
}

interface QueueMessage {
  msg_id: number;
  read_ct: number;
  message: Row;
  visibleAt: number;
}

const tables = new Map<string, Row[]>();
const queues = new Map<string, QueueMessage[]>();
const failingWrites = new Set<string>();
const failingReads = new Set<string>();
let nextMsgId = 1;

function rowsOf(table: string): Row[] {
  let rows = tables.get(table);
  if (!rows) {
    rows = [];
    tables.set(table, rows);
  }
  return rows;
}

function queueOf(name: string): QueueMessage[] {
  let queue = queues.get(name);
  if (!queue) {
    queue = [];
    queues.set(name, queue);
  }
  return queue;
}

function isNull(value: unknown): boolean {
  return value === null || value === undefined;
}

function matches(row: Row, filters: Filter[]): boolean {
  return filters.every((filter) => {
    const value = row[filter.column];
    switch (filter.op) {
      case "eq":
        return value === filter.value;
      case "in":
        return filter.value.includes(value);
      case "is":
        return isNull(value);
      case "not":
        if (filter.operator === "is" && filter.value === null) return !isNull(value);
        throw new Error(`unsupported not(${filter.operator})`);
    }
  });
}

class Query implements PromiseLike<QueryResult> {
  private op: "select" | "insert" | "update" | "upsert" = "select";
  private filters: Filter[] = [];
  private payload: Row | Row[] | null = null;
  private onConflict: string | null = null;
  private ignoreDuplicates = false;
  private returning = false;
  private singleMode: "one" | "maybe" | null = null;
  private maxRows: number | null = null;

  constructor(private readonly table: string) {}

  select(_columns = "*"): this {
    this.returning = true;
    return this;
  }

  insert(payload: Row | Row[]): this {
    this.op = "insert";
    this.payload = payload;
    return this;
  }

  upsert(payload: Row | Row[], options?: { onConflict?: string; ignoreDuplicates?: boolean }): this {
    this.op = "upsert";
    this.payload = payload;
    this.onConflict = options?.onConflict ?? null;
    this.ignoreDuplicates = options?.ignoreDuplicates === true;
    return this;
  }

  update(payload: Row): this {
    this.op = "update";
    this.payload = payload;
    return this;
  }

  eq(column: string, value: unknown): this {
    this.filters.push({ op: "eq", column, value });
    return this;
  }

  in(column: string, value: unknown[]): this {
    this.filters.push({ op: "in", column, value });
    return this;
  }

  is(column: string, value: null): this {
    this.filters.push({ op: "is", column, value });
    return this;
  }

  not(column: string, operator: string, value: unknown): this {
    this.filters.push({ op: "not", column, operator, value });
    return this;
  }

  limit(count: number): this {
    this.maxRows = count;
    return this;
  }

  maybeSingle(): this {
    this.singleMode = "maybe";
    return this;
  }

  single(): this {
    this.singleMode = "one";
    return this;
  }

  then<TResult1 = QueryResult, TResult2 = never>(
    onfulfilled?: ((value: QueryResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve().then(() => this.execute()).then(onfulfilled, onrejected);
  }

  private execute(): QueryResult {
    const failures = this.op === "select" ? failingReads : failingWrites;
    if (failures.delete(this.table)) {
      return { data: null, error: { message: `${this.table} ${this.op} failed` } };
    }

    const table = rowsOf(this.table);
    const incoming = Array.isArray(this.payload) ? this.payload : [this.payload ?? {}];

    if (this.op === "insert") {
      for (const row of incoming) table.push({ id: crypto.randomUUID(), ...structuredClone(row) });
      return { data: null, error: null };
    }

    if (this.op === "upsert") {
      for (const row of incoming) {
        const key = this.onConflict;
        const existing = key ? table.find((candidate) => candidate[key] === row[key]) : undefined;
        if (!existing) {
          table.push({ id: crypto.randomUUID(), ...structuredClone(row) });
        } else if (!this.ignoreDuplicates) {
          Object.assign(existing, structuredClone(row));
        }
      }
      return { data: null, error: null };
    }

    const found = table.filter((row) => matches(row, this.filters));
    if (this.op === "update") {
      for (const row of found) Object.assign(row, structuredClone(this.payload ?? {}));
      if (!this.returning) return { data: null, error: null };
    }
    const limited = this.maxRows === null ? found : found.slice(0, this.maxRows);
    return shapeRows(structuredClone(limited), this.singleMode);
  }
}

function shapeRows(found: Row[], singleMode: "one" | "maybe" | null): QueryResult {
  if (singleMode === "maybe" && found.length > 1) {
    return { data: null, error: { message: "multiple rows returned" } };
  }
  if (singleMode === "maybe") return { data: found[0] ?? null, error: null };
  if (singleMode === "one" && found.length !== 1) {
    return { data: null, error: { message: "JSON object requested, multiple (or no) rows returned" } };
  }
  if (singleMode === "one") return { data: found[0], error: null };
  return { data: found, error: null };
}

function rpc(name: string, args: Row): QueryResult {
  if (name === "enqueue_email") {
    const msgId = nextMsgId++;
    queueOf(String(args.queue_name)).push({
      msg_id: msgId,
      read_ct: 0,
      message: structuredClone(args.payload as Row),
      visibleAt: 0,
    });
    return { data: msgId, error: null };
  }

  if (name === "read_email_batch") {
    const now = Date.now();
    const claimed = queueOf(String(args.queue_name))
      .filter((message) => message.visibleAt <= now)
      .slice(0, Number(args.batch_size));
    for (const message of claimed) {
      message.read_ct += 1;
      message.visibleAt = now + Number(args.vt) * 1000;
    }
    return {
      data: claimed.map(({ msg_id, read_ct, message }) => ({
        msg_id,
        read_ct,
        message: structuredClone(message),
      })),
      error: null,
    };
  }

  if (name === "delete_email" || name === "move_to_dlq") {
    const source = String(name === "delete_email" ? args.queue_name : args.source_queue);
    const queue = queueOf(source);
    const index = queue.findIndex((message) => message.msg_id === Number(args.message_id));
    if (index >= 0) queue.splice(index, 1);
    if (name === "delete_email") return { data: index >= 0, error: null };
    const newId = nextMsgId++;
    queueOf(String(args.dlq_name)).push({
      msg_id: newId,
      read_ct: 0,
      message: structuredClone(args.payload as Row),
      visibleAt: 0,
    });
    return { data: newId, error: null };
  }

  return { data: null, error: { message: `unknown rpc ${name}` } };
}

export function createClient(_url: string, _key: string) {
  return {
    from: (table: string) => new Query(table),
    rpc: (name: string, args: Row = {}) => Promise.resolve().then(() => rpc(name, args)),
  };
}

export function resetEmailStore(): void {
  tables.clear();
  queues.clear();
  failingWrites.clear();
  failingReads.clear();
  nextMsgId = 1;
  rowsOf("email_send_state").push({
    id: 1,
    retry_after_until: null,
    batch_size: 10,
    // Migration default is 200ms; the delay does not affect delivery decisions.
    send_delay_ms: 0,
    auth_email_ttl_minutes: 15,
    transactional_email_ttl_minutes: 60,
    updated_at: new Date().toISOString(),
  });
}

export function failNextWrite(table: string): void {
  failingWrites.add(table);
}

export function failNextRead(table: string): void {
  failingReads.add(table);
}

export function releaseQueueVisibility(): void {
  for (const queue of queues.values()) {
    for (const message of queue) message.visibleAt = 0;
  }
}

export function queuedMessages(queueName: string): Row[] {
  return queueOf(queueName).map((message) => structuredClone(message.message));
}

export function tableRows(table: string): Row[] {
  return structuredClone(rowsOf(table));
}
