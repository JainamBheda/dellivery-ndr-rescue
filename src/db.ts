import { mkdir } from "node:fs/promises";

/** Postgres in production, embedded Postgres (PGlite) for local runs and tests. Same SQL either way. */
export type Row = Record<string, any>;
export interface Queryable {
  query<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T[]>;
}
export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const SCHEMA = `
create table if not exists tms_accounts (
  id serial primary key,
  kind text not null,
  fingerprint text not null unique,
  key_enc text not null,
  created_at timestamptz not null default now()
);
create table if not exists shipments (
  id bigserial primary key,
  account_id int not null references tms_accounts(id),
  awb text not null,
  ndr_id text not null,
  brand text not null,
  reason_code text not null,
  courier_remark text not null default '',
  attempt_no int not null default 1,
  attempted_at timestamptz not null,
  payment_mode text not null default 'COD',
  payment_link text,
  cod_amount numeric not null default 0,
  customer_name text not null default '',
  phone text not null default '',
  person_hash text not null,
  preferred_language text,
  address jsonb not null,
  items jsonb not null default '[]',
  tms_status text not null default 'NDR',
  next_attempt jsonb,
  opted_out boolean not null default false,
  first_seen_at timestamptz not null default now(),
  unique (account_id, awb)
);
create index if not exists shipments_attempted on shipments (account_id, attempted_at desc);
create table if not exists conversations (
  id uuid primary key,
  shipment_id bigint not null references shipments(id),
  ndr_id text not null,
  source text not null,
  state jsonb not null,
  phase text not null,
  lang text not null,
  controller text not null default 'agent',
  assigned_to text,
  desk_reason text,
  desk_since timestamptz,
  outcome text,
  created_at timestamptz not null default now(),
  contacted_at timestamptz,
  last_customer_at timestamptz,
  last_message_at timestamptz,
  reminder_at timestamptz,
  reminded_at timestamptz,
  handoff_at timestamptz,
  resolved_at timestamptz,
  llm_cost_inr numeric not null default 0
);
alter table conversations add column if not exists call_status text;
alter table conversations add column if not exists called_at timestamptz;
alter table conversations add column if not exists call_answered_at timestamptz;
-- 'phone' while a real phone call is on; otherwise the call rings in the browser.
alter table conversations add column if not exists call_via text;
-- Where to ring a browser whose chat page is closed.
alter table conversations add column if not exists push_endpoint text;
create index if not exists conversations_shipment on conversations (shipment_id, created_at desc);
create index if not exists conversations_recent on conversations (last_message_at desc);
create index if not exists conversations_due on conversations (least(reminder_at, handoff_at));
create table if not exists messages (
  id bigserial primary key,
  conversation_id uuid not null references conversations(id),
  role text not null,
  author text,
  body text not null,
  created_at timestamptz not null default clock_timestamp()
);
-- 'voice' when it was said on a call.
alter table messages add column if not exists via text;
create index if not exists messages_conversation on messages (conversation_id, id);
create table if not exists events (
  id bigserial primary key,
  shipment_id bigint not null references shipments(id),
  conversation_id uuid,
  at timestamptz not null default clock_timestamp(),
  actor text not null,
  type text not null,
  detail text not null default ''
);
create index if not exists events_shipment on events (shipment_id, at);
create table if not exists writebacks (
  id bigserial primary key,
  shipment_id bigint not null references shipments(id),
  conversation_id uuid,
  ndr_id text not null,
  kind text not null,
  seq int not null default 1,
  payload jsonb not null,
  idempotency_key text not null unique,
  status text not null default 'pending',
  attempts int not null default 0,
  code text,
  response jsonb,
  actor text not null,
  created_at timestamptz not null default clock_timestamp(),
  done_at timestamptz
);
-- The guarantee behind "never double-book": one live re-attempt (or RTO, or prepaid switch)
-- per failed delivery, whatever the application code does. seq only rises when a lead overrides.
create unique index if not exists writebacks_once on writebacks (shipment_id, ndr_id, kind, seq)
  where kind <> 'address' and status in ('pending', 'succeeded');
create index if not exists writebacks_pending on writebacks (shipment_id, id) where status = 'pending';
create table if not exists opt_outs (
  account_id int not null references tms_accounts(id),
  person_hash text not null,
  awb text not null,
  at timestamptz not null default now(),
  primary key (account_id, person_hash)
);
create table if not exists llm_calls (
  id bigserial primary key,
  conversation_id uuid not null,
  at timestamptz not null default now(),
  model text not null,
  input_tokens int not null,
  output_tokens int not null,
  cost_inr numeric not null,
  latency_ms int not null,
  ok boolean not null,
  error text,
  prompt text not null
);
create index if not exists llm_calls_conversation on llm_calls (conversation_id, id);
create table if not exists brand_configs (
  brand text primary key,
  config jsonb not null,
  updated_by text,
  updated_at timestamptz not null default now()
);
`;

export async function openDb(url: string | null, dataDir?: string): Promise<Db> {
  const db = url ? await openPostgres(url) : await openEmbedded(dataDir);
  await db.exec(SCHEMA);
  return db;
}
type Opened = Db & { exec(sql: string): Promise<void> };

async function openPostgres(url: string): Promise<Opened> {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: url, max: 8, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 15_000 });
  // Neon closes idle connections when it suspends; without this handler that would crash the app.
  pool.on("error", () => {});
  return {
    async query(sql, params = []) {
      return (await pool.query(sql, params)).rows;
    },
    async tx(fn) {
      const c = await pool.connect();
      try {
        await c.query("begin");
        const out = await fn({ query: async (sql, params = []) => (await c.query(sql, params)).rows as any });
        await c.query("commit");
        return out;
      } catch (err) {
        await c.query("rollback").catch(() => {});
        throw err;
      } finally {
        c.release();
      }
    },
    async exec(sql) {
      await pool.query(sql);
    },
    close: () => pool.end(),
  };
}

async function openEmbedded(dataDir?: string): Promise<Opened> {
  const { PGlite } = await import("@electric-sql/pglite");
  if (dataDir) await mkdir(dataDir, { recursive: true });
  const lite = await PGlite.create(dataDir);
  return {
    async query(sql, params = []) {
      return (await lite.query(sql, params)).rows as any;
    },
    tx: (fn) => lite.transaction((t) => fn({ query: async (sql, params = []) => (await t.query(sql, params)).rows as any })) as Promise<any>,
    async exec(sql) {
      await lite.exec(sql);
    },
    close: () => lite.close(),
  };
}
