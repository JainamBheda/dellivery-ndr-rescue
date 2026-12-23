import type { Db, Row } from "./db.ts";
import { RESCUED, type Source } from "./service.ts";

export interface Filters {
  view?: string;
  reason?: string;
  brand?: string;
  lang?: string;
  outcome?: string;
  source?: string;
  q?: string;
  page?: number;
}
const PAGE = 50;
export const maskPhone = (p: string): string => (p ? `••••••${p.slice(-4)}` : "");

/** Chats started by the test hooks stay out of the numbers unless someone asks for them. */
const sources = (s?: string): Source[] =>
  s === "live" || s === "simulator" || s === "eval" ? [s] : s === "all" ? ["live", "simulator", "eval"] : ["live", "simulator"];

/** What one chat is doing right now. Kept in SQL so filters and counts always agree. */
const STATUS = `case
  when c.phase = 'opted_out' then 'opted_out'
  when c.controller = 'human' then 'with_human'
  when c.desk_reason is not null then 'needs_desk'
  when c.phase = 'closed' then 'closed'
  when c.resolved_at is not null then 'resolved'
  when c.last_customer_at is null then 'waiting'
  else 'in_chat' end`;

export async function listConversations(db: Db, f: Filters): Promise<{ rows: Row[]; total: number; counts: Record<string, number> }> {
  const params: unknown[] = [sources(f.source)];
  const where = ["c.source = any($1)"];
  const add = (sql: string, v: unknown) => where.push(sql.replaceAll("?", `$${params.push(v)}`));
  if (f.reason) add("s.reason_code = ?", f.reason);
  if (f.brand) add("s.brand = ?", f.brand);
  if (f.lang) add("c.lang = ?", f.lang);
  if (f.outcome) add("c.outcome = ?", f.outcome);
  if (f.q) add("(s.awb ilike ? or s.customer_name ilike ?)", `%${f.q.replace(/[%_\\]/g, "\\$&")}%`);
  const base = `from conversations c join shipments s on s.id = c.shipment_id where ${where.join(" and ")}`;
  const counted = await db.query(`select ${STATUS} as status, count(*)::int as n ${base} group by 1`, params);
  const counts: Record<string, number> = Object.fromEntries(counted.map((r) => [r.status, r.n]));

  const view = f.view && f.view !== "all" ? f.view : null;
  const listParams = [...params];
  const extra = view ? ` and ${STATUS} = $${listParams.push(view)}` : "";
  const offset = Math.max(0, (f.page ?? 1) - 1) * PAGE;
  const rows = await db.query(
    `select c.id, c.source, c.lang, c.outcome, c.controller, c.assigned_to, c.desk_reason, c.desk_since, c.last_message_at, c.contacted_at,
       ${STATUS} as status, s.awb, s.brand, s.reason_code, s.customer_name, s.address->>'city' as city, s.cod_amount::float8 as amount,
       (select left(m.body, 120) from messages m where m.conversation_id = c.id order by m.id desc limit 1) as last_text,
       (select m.role from messages m where m.conversation_id = c.id order by m.id desc limit 1) as last_role
     ${base}${extra}
     order by (${STATUS} = 'needs_desk') desc, c.last_message_at desc nulls last limit ${PAGE} offset ${offset}`,
    listParams,
  );
  const total = view ? counts[view] ?? 0 : Object.values(counts).reduce((a, b) => a + b, 0);
  return { rows, total, counts };
}

export async function conversationDetail(db: Db, c: Row, s: Row): Promise<Row> {
  const [messages, events, writes, llm] = await Promise.all([
    db.query("select id, role, author, body, via = 'voice' as voice, created_at from messages where conversation_id=$1 order by id", [c.id]),
    db.query("select at, actor, type, detail, conversation_id = $2 as here from events where shipment_id=$1 order by at, id", [s.id, c.id]),
    db.query("select kind, payload, status, attempts, code, actor, seq, left(idempotency_key, 14) as key, created_at, done_at from writebacks where shipment_id=$1 order by id", [s.id]),
    db.query("select at, model, cost_inr::float8 as cost, latency_ms, ok, error, prompt from llm_calls where conversation_id=$1 order by id", [c.id]),
  ]);
  const { person_hash: _hash, phone, ...shipment } = s;
  return {
    id: c.id, source: c.source, phase: c.phase, lang: c.lang, controller: c.controller, assigned_to: c.assigned_to,
    desk_reason: c.desk_reason, outcome: c.outcome, contacted_at: c.contacted_at, resolved_at: c.resolved_at,
    call: c.call_status, reminder_at: c.reminder_at, reminded_at: c.reminded_at, llm_cost_inr: Number(c.llm_cost_inr), draft: c.state.draft, done: c.state.done,
    shipment: { ...shipment, cod_amount: Number(s.cod_amount), phone: maskPhone(phone) },
    messages, events, writes, llm,
  };
}

export async function metrics(db: Db, price: { channelCostInr: number; voiceCostInr: number }, source?: string): Promise<Row> {
  const p = [sources(source), RESCUED];
  // One row per failed delivery, so a second chat neither inflates the numbers nor hides a rescue.
  const latest = `with latest as (
    select distinct on (c.shipment_id, c.ndr_id) c.*, s.reason_code, s.attempted_at from conversations c join shipments s on s.id=c.shipment_id
    where c.source = any($1) and c.contacted_at is not null order by c.shipment_id, c.ndr_id, (c.resolved_at is not null) desc, c.created_at desc, c.id)`;
  const [head, byReason, byLang, byOutcome, writes] = await Promise.all([
    db.query(
      `${latest} select count(*)::int as contacted,
         count(*) filter (where last_customer_at is not null)::int as replied,
         count(*) filter (where resolved_at is not null)::int as resolved,
         count(*) filter (where outcome = any($2))::int as rescued,
         count(*) filter (where outcome = 'rto')::int as returned,
         count(called_at)::int as called, count(call_answered_at)::int as call_answered,
         count(*) filter (where call_answered_at is not null and outcome = any($2))::int as call_rescued,
         count(*) filter (where outcome = 'opt_out')::int as opted_out,
         count(*) filter (where desk_reason is not null or controller='human')::int as with_desk,
         count(*) filter (where contacted_at - attempted_at <= interval '30 minutes')::int as within_30,
         percentile_cont(0.5) within group (order by extract(epoch from resolved_at - contacted_at)) filter (where resolved_at is not null)::float8 as median_seconds,
         coalesce(sum(llm_cost_inr),0)::float8 as llm_inr from latest`, p),
    db.query(`${latest} select reason_code as key, count(*)::int as contacted, count(*) filter (where outcome = any($2))::int as rescued from latest group by 1 order by 2 desc`, p),
    db.query(`${latest} select lang as key, count(*)::int as contacted, count(*) filter (where outcome = any($2))::int as rescued from latest group by 1 order by 2 desc`, p),
    db.query(`${latest} select coalesce(outcome, case when last_customer_at is null then 'waiting' else 'in_chat' end) as key, count(*)::int as n from latest where $2::text[] is not null group by 1 order by 2 desc`, p),
    db.query(
      `select count(*) filter (where w.status='succeeded')::int as ok, count(*) filter (where w.status='pending')::int as pending,
         count(*) filter (where w.status='failed')::int as failed, count(*) filter (where w.attempts > 1)::int as retried
       from writebacks w join conversations c on c.id=w.conversation_id where c.source = any($1)`, [p[0]]),
  ]);
  const h = head[0]!;
  const cost = h.llm_inr + h.contacted * price.channelCostInr + h.called * price.voiceCostInr;
  return { ...h, cost_inr: cost, cost_per_rescue: h.rescued ? cost / h.rescued : null, by_reason: byReason, by_lang: byLang, by_outcome: byOutcome, writes: writes[0] };
}

/** Failed deliveries nobody has messaged yet, newest first. */
export async function uncontacted(db: Db, account: number | null, page = 1): Promise<{ rows: Row[]; total: number }> {
  if (!account) return { rows: [], total: 0 };
  const base = `from shipments s where s.account_id=$1 and s.tms_status='NDR' and not s.opted_out
    and not exists (select 1 from conversations c where c.shipment_id=s.id and c.ndr_id=s.ndr_id)`;
  const [rows, total] = await Promise.all([
    db.query(`select s.id, s.awb, s.brand, s.reason_code, s.customer_name, s.address->>'city' as city, s.cod_amount::float8 as amount, s.attempted_at, s.attempt_no ${base} order by s.attempted_at desc limit ${PAGE} offset ${Math.max(0, page - 1) * PAGE}`, [account]),
    db.query(`select count(*)::int as n ${base}`, [account]),
  ]);
  return { rows, total: total[0]!.n };
}
