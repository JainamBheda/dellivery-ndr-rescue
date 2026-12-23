import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Config } from "./config.ts";
import { Secrets, sha256 } from "./crypto.ts";
import type { Db, Queryable, Row } from "./db.ts";
import { addressNeed, decide, newState, report, ACTIONS, type Action, type ChatState, type Decision, type Env, type WriteIntent, type WriteResult } from "./agent/policy.ts";
import { istHour, openDays } from "./agent/dates.ts";
import { Gemini, type LlmUsage } from "./agent/llm.ts";
import { maskForLlm } from "./agent/mask.ts";
import { callOpener, hello, opener, say, when, type Facts } from "./agent/replies.ts";
import { understandByRules } from "./agent/rules.ts";
import { LANGS, type Lang } from "./agent/text.ts";
import type { Understanding } from "./agent/understand.ts";
import { log } from "./log.ts";
import { enqueue, send } from "./outbox.ts";
import { TmsClient, TmsUnavailable } from "./tms/client.ts";
import { RateLimiter } from "./tms/limiter.ts";
import type { NdrEvent, ReasonCode, ShipmentState, Slot } from "./tms/types.ts";
import { KeyedLock } from "./lock.ts";
import { introLines, keys, Phone, withoutAddress, wrongKey, type Key } from "./phone.ts";
import { Push } from "./push.ts";
import { speech } from "./voice.ts";

export type Source = "live" | "eval" | "simulator";
export interface BrandConfig {
  tone: "warm" | "plain";
  allowed: Action[];
  languages: Lang[];
}
export const DEFAULT_BRAND: BrandConfig = { tone: "plain", allowed: [...ACTIONS], languages: [...LANGS] };

export class NotFound extends Error {}
export class BadRequest extends Error {}

const MIN = 60_000;
/** A saved shipment, i.e. one that would otherwise have gone back to the seller. */
export const RESCUED = ["reattempt", "address_update", "prepaid"];
const GIVE_UP_AFTER = 8;
const RING_MS = 45_000;
/** The phone provider reports the end of a call. This only covers a lost report. */
const PHONE_MS = 5 * 60_000;
/** Marks a message as spoken when a call is on. $1 is the conversation. */
const VIA = "(select case when call_status='active' then 'voice' end from conversations where id=$1)";

export interface ServiceDeps {
  /** Stands in for the phone provider and the push services in tests. */
  fetch?: typeof fetch;
  db: Db;
  config: Config;
  now?: () => Date;
  llm?: Pick<Gemini, "label"> | null;
  tmsFor?: (apiKey: string) => TmsClient;
}

export class Rescue {
  readonly db: Db;
  readonly config: Config;
  readonly secrets: Secrets;
  readonly bus = new EventEmitter();
  readonly #now: () => Date;
  readonly #llm: Pick<Gemini, "label"> | null;
  readonly #tmsFor: (apiKey: string) => TmsClient;
  readonly #clients = new Map<number, { client: TmsClient; fingerprint: string }>();
  readonly #lock = new KeyedLock();
  readonly phone: Phone | null;
  readonly push: Push;
  readonly #retries = new Map<string, NodeJS.Timeout>();
  #brands: Map<string, BrandConfig> | null = null;
  #liveAccount: number | null = null;
  #nextDue = 0;
  #stopped = false;

  constructor(d: ServiceDeps) {
    this.db = d.db;
    this.config = d.config;
    this.secrets = new Secrets(d.config.appSecret);
    this.#now = d.now ?? (() => new Date());
    this.#llm = d.llm !== undefined ? d.llm : d.config.gemini
      ? new Gemini({ ...d.config.gemini, inrPerUsd: d.config.inrPerUsd })
      : null;
    this.#tmsFor = d.tmsFor ?? ((apiKey) => new TmsClient({
      baseUrl: d.config.tmsBaseUrl, apiKey, limiter: new RateLimiter(d.config.tmsPerMinute),
    }));
    this.bus.setMaxListeners(200);
    // Without a public address the provider could not reach us to ask what to say.
    this.phone = d.config.phone && d.config.publicUrl ? new Phone(d.config.phone, d.fetch) : null;
    this.push = new Push(this.secrets.hmac("push", "vapid"), d.config.publicUrl ?? "mailto:ops@dellivery.test", d.fetch);
  }

  stop(): void {
    this.#stopped = true;
    for (const t of this.#retries.values()) clearTimeout(t);
    this.#retries.clear();
  }

  // --- TMS accounts -------------------------------------------------------------------

  async ensureAccount(apiKey: string, kind: "live" | "eval"): Promise<number> {
    const fingerprint = sha256(apiKey);
    const rows = await this.db.query(
      `insert into tms_accounts (kind, fingerprint, key_enc) values ($1,$2,$3)
       on conflict (fingerprint) do update set key_enc = excluded.key_enc returning id`,
      [kind, fingerprint, this.secrets.encrypt(apiKey)],
    );
    const id = Number(rows[0]!.id);
    if (!this.#clients.has(id)) this.#clients.set(id, { client: this.#tmsFor(apiKey), fingerprint });
    if (kind === "live") this.#liveAccount = id;
    return id;
  }
  get liveAccount(): number | null {
    return this.#liveAccount;
  }

  async tms(accountId: number): Promise<{ client: TmsClient; fingerprint: string }> {
    const hit = this.#clients.get(accountId);
    if (hit) return hit;
    const row = (await this.db.query("select * from tms_accounts where id=$1", [accountId]))[0];
    if (!row) throw new NotFound("Unknown TMS account");
    const made = { client: this.#tmsFor(this.secrets.decrypt(row.key_enc)), fingerprint: row.fingerprint };
    this.#clients.set(accountId, made);
    return made;
  }

  // --- shipments ----------------------------------------------------------------------

  /**
   * Who the customer is, for opt-outs. Normally the phone number. NDRs made with the sandbox's
   * "create a fresh NDR" call all share one phone, so for those the AWB is part of the identity;
   * otherwise the first test customer to say STOP would silence every later one.
   */
  #personHash(e: NdrEvent): string {
    const sandboxMade = e.ndr_id.startsWith("NDRS") && !e.ndr_id.startsWith("NDRSAMPLE");
    return this.secrets.hmac("person", sandboxMade ? `${e.customer.phone}|${e.awb}` : e.customer.phone);
  }

  async saveNdr(accountId: number, e: NdrEvent, state?: ShipmentState | null): Promise<{ shipment: Row; isNew: boolean }> {
    const address = state?.address ?? e.address;
    const rows = await this.db.query(
      `insert into shipments (account_id, awb, ndr_id, brand, reason_code, courier_remark, attempt_no, attempted_at,
         payment_mode, payment_link, cod_amount, customer_name, phone, person_hash, preferred_language, address, items,
         tms_status, next_attempt, opted_out)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17::jsonb,$18,$19::jsonb,$20)
       on conflict (account_id, awb) do update set
         ndr_id=excluded.ndr_id, reason_code=excluded.reason_code, courier_remark=excluded.courier_remark,
         attempt_no=excluded.attempt_no, attempted_at=excluded.attempted_at
         ${state ? ", payment_mode=excluded.payment_mode, payment_link=excluded.payment_link, address=excluded.address, tms_status=excluded.tms_status, next_attempt=excluded.next_attempt, opted_out=shipments.opted_out or excluded.opted_out" : ""}
       returning *, (xmax = 0) as is_new`,
      [accountId, e.awb, e.ndr_id, e.brand, e.reason_code, e.courier_remark, e.attempt_no, e.attempted_at,
        state?.payment_mode ?? e.payment_mode, state?.payment_link ?? null, e.cod_amount, e.customer.name, e.customer.phone,
        this.#personHash(e), e.customer.preferred_language, JSON.stringify(address), JSON.stringify(e.items),
        state?.status ?? "NDR", state?.next_attempt ? JSON.stringify(state.next_attempt) : null, state?.opted_out ?? false],
    );
    const shipment = rows[0]!;
    if (shipment.is_new) {
      await this.event(this.db, shipment.id, null, "courier", "delivery_failed", `${e.reason_code}: ${e.courier_remark}`, new Date(e.attempted_at));
      await this.event(this.db, shipment.id, null, "system", "ndr_received", `Attempt ${e.attempt_no}`);
    }
    return { shipment, isNew: shipment.is_new };
  }

  async #saveTmsState(q: Queryable, shipmentId: number, s: ShipmentState): Promise<void> {
    await q.query(
      `update shipments set tms_status=$2, next_attempt=$3::jsonb, address=$4::jsonb, payment_mode=$5,
         payment_link=coalesce($6, payment_link), opted_out=opted_out or $7 where id=$1`,
      [shipmentId, s.status, s.next_attempt ? JSON.stringify(s.next_attempt) : null, JSON.stringify(s.address), s.payment_mode, s.payment_link ?? null, s.opted_out],
    );
  }

  async event(q: Queryable, shipmentId: number, conversationId: string | null, actor: string, type: string, detail = "", at?: Date): Promise<void> {
    await q.query(
      "insert into events (shipment_id, conversation_id, actor, type, detail, at) values ($1,$2,$3,$4,$5,coalesce($6, clock_timestamp()))",
      [shipmentId, conversationId, actor, type, detail, at ?? null],
    );
  }

  // --- brand rules --------------------------------------------------------------------

  async brand(name: string): Promise<BrandConfig> {
    if (!this.#brands) {
      const rows = await this.db.query("select brand, config from brand_configs");
      this.#brands = new Map(rows.map((r) => [r.brand, { ...DEFAULT_BRAND, ...r.config }]));
    }
    return this.#brands.get(name) ?? DEFAULT_BRAND;
  }
  async saveBrand(name: string, c: Partial<BrandConfig>, by: string): Promise<BrandConfig> {
    const next: BrandConfig = {
      tone: c.tone === "warm" ? "warm" : "plain",
      allowed: ACTIONS.filter((a) => c.allowed?.includes(a)),
      languages: LANGS.filter((l) => c.languages?.includes(l)),
    };
    if (!next.languages.length) throw new BadRequest("Pick at least one language");
    await this.db.query(
      `insert into brand_configs (brand, config, updated_by) values ($1,$2::jsonb,$3)
       on conflict (brand) do update set config=excluded.config, updated_by=excluded.updated_by, updated_at=now()`,
      [name, JSON.stringify(next), by],
    );
    this.#brands = null;
    return next;
  }

  // --- conversations ------------------------------------------------------------------

  #env(shipment: Row, brand: BrandConfig, client: TmsClient): Env {
    const items = shipment.items as { name: string; qty: number }[];
    const facts: Facts = {
      brand: shipment.brand,
      item: items.map((i) => (i.qty > 1 ? `${i.name} x${i.qty}` : i.name)).join(", ") || "order",
      amount: Number(shipment.cod_amount),
      cod: shipment.payment_mode === "COD",
      reason: shipment.reason_code as ReasonCode,
      remark: shipment.courier_remark,
      firstName: String(shipment.customer_name).split(/\s+/)[0] ?? "",
    };
    return {
      facts,
      fileAddress: shipment.address,
      need: addressNeed(shipment.courier_remark),
      allowed: brand.allowed,
      languages: brand.languages,
      paymentLink: shipment.payment_link,
      now: this.#now(),
      checkPincode: async (pin) => {
        try {
          return await client.checkPincode(pin);
        } catch (err) {
          if (err instanceof TmsUnavailable) return null;
          throw err;
        }
      },
    };
  }

  #firstLanguage(shipment: Row, brand: BrandConfig): Lang {
    const byCity: Record<string, Lang> = { Chennai: "ta", Coimbatore: "ta", Lucknow: "hinglish", Patna: "hinglish", Jaipur: "hinglish", Delhi: "hinglish" };
    const want = (LANGS as readonly string[]).includes(shipment.preferred_language)
      ? (shipment.preferred_language as Lang)
      : byCity[shipment.address.city] ?? "en";
    return brand.languages.includes(want) ? want : brand.languages.includes("en") ? "en" : brand.languages[0]!;
  }

  async startForAwb(accountId: number, awb: string, source: Source): Promise<{ id: string; messages: string[] }> {
    const { client } = await this.tms(accountId);
    const [ndr, state] = await Promise.all([
      client.getNdr(awb),
      client.getShipment(awb).catch((err: unknown) => {
        if (err instanceof TmsUnavailable) return null;
        throw err;
      }),
    ]);
    if (!ndr) throw new NotFound("No NDR for this AWB");
    const { shipment } = await this.saveNdr(accountId, ndr, state);
    return this.start(shipment, source);
  }

  /** Opens a chat and sends the first message, unless this person has opted out. */
  async start(shipment: Row, source: Source): Promise<{ id: string; messages: string[] }> {
    const brand = await this.brand(shipment.brand);
    const { client } = await this.tms(shipment.account_id);
    const env = this.#env(shipment, brand, client);
    const lang = this.#firstLanguage(shipment, brand);
    const state = newState(lang);
    const id = randomUUID();
    const now = this.#now();

    const optedOut = shipment.opted_out ||
      (await this.db.query("select 1 from opt_outs where account_id=$1 and person_hash=$2", [shipment.account_id, shipment.person_hash])).length > 0;
    let text: string | null;
    if (optedOut) {
      state.phase = "opted_out";
      text = null;
    } else if (shipment.tms_status === "REATTEMPT_SCHEDULED" && shipment.next_attempt) {
      state.phase = "done";
      state.done.reattempt = shipment.next_attempt;
      text = say("alreadyBooked", lang, { when: when(lang, shipment.next_attempt.date, shipment.next_attempt.slot, now) });
    } else if (shipment.tms_status === "RTO_CONFIRMED") {
      state.phase = "done";
      state.done.rto = true;
      text = say("alreadyRto", lang);
    } else {
      text = opener(env.facts, lang, env.need, { warm: brand.tone === "warm" });
    }

    const waiting = state.phase === "open";
    await this.db.tx(async (q) => {
      await q.query(
        `insert into conversations (id, shipment_id, ndr_id, source, state, phase, lang, created_at, contacted_at, last_message_at, reminder_at, outcome)
         values ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$8,$10,$11)`,
        [id, shipment.id, shipment.ndr_id, source, JSON.stringify(state), state.phase, lang, now, text ? now : null,
          waiting ? new Date(now.getTime() + this.config.reminderMinutes * MIN) : null, optedOut ? "opt_out" : null],
      );
      if (text) await q.query("insert into messages (conversation_id, role, body) values ($1,'agent',$2)", [id, text]);
      await this.event(q, shipment.id, id, "agent", text ? "contacted" : "not_contacted", text ? `First message sent (${lang})` : "Customer has opted out");
    });
    if (waiting) this.#dueAt(now.getTime() + this.config.reminderMinutes * MIN);
    this.#changed(id);
    return { id, messages: text ? [text] : [] };
  }

  async load(id: string): Promise<{ c: Row; shipment: Row }> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new NotFound("No such conversation");
    const c = (await this.db.query("select * from conversations where id=$1", [id]))[0];
    if (!c) throw new NotFound("No such conversation");
    const shipment = (await this.db.query("select * from shipments where id=$1", [c.shipment_id]))[0]!;
    return { c, shipment };
  }

  /** One customer message in, the agent's replies out, with any TMS write already attempted. */
  customerSays(id: string, raw: string): Promise<string[]> {
    const text = raw.trim().slice(0, 2000);
    if (!text) throw new BadRequest("text is required");
    return this.#lock.run(id, async () => {
      const { c, shipment } = await this.load(id);
      const now = this.#now();
      await this.db.tx(async (q) => {
        await q.query(`insert into messages (conversation_id, role, body, via) values ($1,'customer',$2,${VIA})`, [id, text]);
        // Typing a reply answers the question, so a call that is still ringing stops.
        await q.query(`update conversations set last_customer_at=$2, last_message_at=$2, reminder_at=null, handoff_at=null,
          call_status=case when call_status='ringing' then 'ended' else call_status end where id=$1`, [id, now]);
        if (!c.last_customer_at) await this.event(q, shipment.id, id, "customer", "replied", "First reply");
      });
      this.#changed(id);

      const state = c.state as ChatState;
      if (state.phase === "opted_out" || shipment.opted_out) {
        await this.event(this.db, shipment.id, id, "customer", "message_after_opt_out", "No reply sent");
        return [];
      }
      const { u, usage } = await this.#understand(c, shipment, state, text);
      if (usage) await this.#saveUsage(id, usage);
      if (c.controller === "human" && !u.optOut) return [];

      const brand = await this.brand(shipment.brand);
      const { client } = await this.tms(shipment.account_id);
      const first = await decide(state, u, this.#env(shipment, brand, client));
      if (first.state.phase === "opted_out") {
        // Block future contact in the same breath as recording the request, whatever the TMS does.
        await this.#silence(id, shipment);
      }
      const replies = [...first.say];
      let last: Decision = first;
      if (first.writes.length) {
        await this.#saveState(id, shipment, first.state);
        const results = await this.#runWrites(shipment, id, first.writes, "agent");
        const fresh = (await this.db.query("select * from shipments where id=$1", [shipment.id]))[0]!;
        last = report(first.state, results, this.#env(fresh, brand, client));
        replies.push(...last.say);
      }
      await this.#finishTurn(id, shipment, last.state, replies, last.desk ?? first.desk);
      return replies;
    });
  }

  /** STOP is about the person, not the parcel: it covers every chat they have open and every later one. */
  async #silence(id: string, shipment: Row): Promise<void> {
    const person = [shipment.account_id, shipment.person_hash];
    const others = await this.db.tx(async (q) => {
      await q.query("insert into opt_outs (account_id, person_hash, awb) values ($1,$2,$3) on conflict do nothing", [...person, shipment.awb]);
      await q.query("update shipments set opted_out=true where account_id=$1 and person_hash=$2", person);
      const rows = await q.query(
        `update conversations set phase='opted_out', state=jsonb_set(state, '{phase}', '"opted_out"'), reminder_at=null, handoff_at=null, desk_reason=null, desk_since=null, call_status=case when call_status in ('ringing','active') then 'ended' else call_status end
         where id <> $3 and phase <> 'opted_out' and shipment_id in (select id from shipments where account_id=$1 and person_hash=$2) returning id, shipment_id`,
        [...person, id],
      );
      for (const r of rows) await this.event(q, r.shipment_id, r.id, "system", "opted_out", `STOP received in the chat about ${shipment.awb}`);
      return rows;
    });
    for (const r of others) this.#changed(r.id);
  }

  async #understand(c: Row, shipment: Row, state: ChatState, text: string): Promise<{ u: Understanding; usage: LlmUsage | null }> {
    const expectingAddress = !!state.draft.address || (shipment.reason_code === "ADDRESS_ISSUE" && !state.done.address);
    const { u, explained } = understandByRules(text, { expectingAddress });
    if (explained || !this.#llm || u.optOut) return { u, usage: null };

    const pii = { name: shipment.customer_name, phone: shipment.phone, address: shipment.address, awb: shipment.awb };
    const masked = maskForLlm(text, pii);
    if (masked === null) return { u, usage: null };
    const recent = await this.db.query("select role, body from messages where conversation_id=$1 order by id desc limit 5", [c.id]);
    const lines = recent.reverse().slice(0, -1).map((m) => ({
      from: m.role === "customer" ? ("customer" as const) : ("assistant" as const),
      text: maskForLlm(m.body, pii) ?? "[hidden]",
    }));
    const waitingFor = state.phase === "confirming"
      ? state.draft.rto ? "a yes or no to sending the parcel back" : "a yes or no to the details just read back"
      : "the customer's answer";
    const day = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", weekday: "long", day: "numeric", month: "long" }).format(this.#now());
    const { u: model, usage } = await this.#llm.label(
      [...lines, { from: "customer", text: masked }],
      `Today is ${day}. Delivery failed because: ${shipment.reason_code}. The assistant is waiting for ${waitingFor}.`,
    );
    if (!model) return { u, usage };
    // Addresses are read locally and never sent, so they always come from the rules.
    return { u: { ...model, address: u.address, addressWrong: model.addressWrong || u.addressWrong, lang: u.lang ?? model.lang }, usage };
  }

  async #saveUsage(id: string, x: LlmUsage): Promise<void> {
    await this.db.query(
      `insert into llm_calls (conversation_id, model, input_tokens, output_tokens, cost_inr, latency_ms, ok, error, prompt)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, x.model, x.inputTokens, x.outputTokens, x.costInr, x.latencyMs, x.ok, x.error ?? null, x.prompt],
    );
    if (x.costInr) await this.db.query("update conversations set llm_cost_inr = llm_cost_inr + $2 where id=$1", [id, x.costInr]);
    if (!x.ok) log.warn("llm call failed, using rules", { conversation: id, error: x.error });
  }

  // --- TMS writes ---------------------------------------------------------------------

  /** Records every write first, then sends them in order. A later write waits for the earlier ones. */
  async #runWrites(shipment: Row, conversationId: string | null, intents: WriteIntent[], actor: string, seq = 1): Promise<WriteResult[]> {
    const { fingerprint } = await this.tms(shipment.account_id);
    const rows = await this.db.tx(async (q) => {
      const out: { intent: WriteIntent; row: Row | null }[] = [];
      for (const intent of intents) out.push({ intent, row: await enqueue(q, { shipment, account: fingerprint, conversationId, intent, actor, seq }) });
      return out;
    });
    return this.#lock.run(`ship:${shipment.id}`, async () => {
      const { client } = await this.tms(shipment.account_id);
      const results: WriteResult[] = [];
      for (const { intent, row } of rows) {
        const prior = results.at(-1);
        if (prior && prior.status !== "succeeded") {
          // Pending: leave the rest queued behind it. Refused: do not send a courier to a bad address.
          if (prior.status !== "pending" && row?.status === "pending") {
            await this.db.query("update writebacks set status='cancelled' where id=$1 and status='pending'", [row.id]);
          }
          results.push({ kind: intent.kind, status: "cancelled" });
          continue;
        }
        if (!row) {
          // The unique index refused it: this delivery already has a different booking.
          results.push({ kind: intent.kind, status: "conflict", tms: await client.getShipment(shipment.awb) });
          continue;
        }
        const already = row.status === "succeeded";
        const r = await send(this.db, client, shipment.awb, row);
        results.push(r);
        await this.#recordResult(shipment, conversationId, row, r, actor, already);
      }
      if (results.some((r) => r.status === "pending")) this.#scheduleRetry(shipment.id, 1);
      return results;
    });
  }

  async #recordResult(shipment: Row, conversationId: string | null, row: Row, r: WriteResult, actor: string, already = false): Promise<void> {
    const detail: Record<string, string> = {
      reattempt: `${row.payload.date} ${row.payload.slot}`, address: "New address and pincode saved",
      prepaid: "Switched to online payment", rto: row.payload.reason ?? "", opt_out: "No more messages",
    };
    const names: Record<string, string> = {
      reattempt: "reattempt_scheduled", address: "address_updated", prepaid: "switched_to_prepaid", rto: "rto_confirmed", opt_out: "opted_out",
    };
    if (r.status === "succeeded") {
      if (r.tms) await this.#saveTmsState(this.db, shipment.id, r.tms);
      if (already) return;
      await this.event(this.db, shipment.id, conversationId, actor, names[row.kind]!, detail[row.kind]);
      const outcome = { reattempt: "reattempt", address: "address_update", prepaid: "prepaid", rto: "rto", opt_out: "opt_out" }[row.kind as string]!;
      if (conversationId) {
        await this.db.query(
          `update conversations set
             outcome = case when $2 in ('reattempt','opt_out') and outcome in ('reattempt','address_update','prepaid') then outcome else $2 end,
             resolved_at = case when $2 = 'opt_out' then resolved_at else coalesce(resolved_at, $3) end where id=$1`,
          [conversationId, outcome, this.#now()],
        );
      }
    } else if (r.status === "conflict") {
      await this.#saveTmsState(this.db, shipment.id, r.tms);
      await this.event(this.db, shipment.id, conversationId, actor, "write_blocked", "The TMS already has a different outcome; nothing was changed");
    } else if (r.status === "rejected") {
      await this.event(this.db, shipment.id, conversationId, "tms", "write_rejected", `${row.kind}: ${r.code}`);
    } else {
      await this.event(this.db, shipment.id, conversationId, "tms", "write_delayed", `${row.kind}: no answer yet, retrying with the same key`);
    }
  }

  #scheduleRetry(shipmentId: number, attempt: number): void {
    const key = String(shipmentId);
    if (this.#stopped || this.#retries.has(key)) return;
    const wait = Math.min(15_000 * 2 ** (attempt - 1), 10 * MIN);
    this.#retries.set(key, setTimeout(() => {
      this.#retries.delete(key);
      this.retryPending(shipmentId, attempt).catch((err) => {
        log.error("outbox retry crashed", { shipment: shipmentId, err });
        this.#scheduleRetry(shipmentId, attempt + 1);
      });
    }, wait).unref());
  }

  /** Finishes writes whose first try got no answer, then tells the customer. */
  async retryPending(shipmentId: number, attempt = 1): Promise<void> {
    const rows = await this.db.query("select * from writebacks where shipment_id=$1 and status='pending' order by id", [shipmentId]);
    if (!rows.length) return;
    const shipment = (await this.db.query("select * from shipments where id=$1", [shipmentId]))[0]!;
    const conversationId = rows[0]!.conversation_id as string | null;
    const work = async () => {
      const { client } = await this.tms(shipment.account_id);
      const results = await this.#lock.run(`ship:${shipmentId}`, async () => {
        const out: WriteResult[] = [];
        for (const row of rows) {
          const r = await send(this.db, client, shipment.awb, row);
          out.push(r);
          if (r.status === "pending") break;
          await this.#recordResult(shipment, row.conversation_id, row, r, row.actor);
          if (r.status !== "succeeded") {
            await this.db.query("update writebacks set status='cancelled' where shipment_id=$1 and status='pending'", [shipmentId]);
            break;
          }
        }
        return out;
      });
      const stuck = results.some((r) => r.status === "pending");
      if (stuck && attempt < GIVE_UP_AFTER) return this.#scheduleRetry(shipmentId, attempt + 1);
      if (stuck) {
        await this.db.query("update writebacks set status='failed' where shipment_id=$1 and status='pending'", [shipmentId]);
        await this.event(this.db, shipmentId, conversationId, "system", "write_failed", "Gave up after repeated TMS failures; desk must check the TMS before booking");
      }
      if (!conversationId) return;
      const { c } = await this.load(conversationId);
      if (stuck) return this.#toDesk(conversationId, "The TMS did not confirm this update. Check it before booking by hand.");
      const fresh = (await this.db.query("select * from shipments where id=$1", [shipmentId]))[0]!;
      const d = report(c.state as ChatState, results, this.#env(fresh, await this.brand(shipment.brand), client));
      await this.#finishTurn(conversationId, shipment, d.state, d.say, d.desk);
    };
    await (conversationId ? this.#lock.run(conversationId, work) : work());
  }

  // --- saving a turn ------------------------------------------------------------------

  async #saveState(id: string, _shipment: Row, s: ChatState): Promise<void> {
    await this.db.query("update conversations set state=$2::jsonb, phase=$3, lang=$4 where id=$1", [id, JSON.stringify(s), s.phase, s.lang]);
  }

  async #finishTurn(id: string, shipment: Row, s: ChatState, replies: string[], desk?: string): Promise<void> {
    const now = this.#now();
    const waiting = (s.phase === "open" || s.phase === "confirming") && replies.length > 0;
    await this.db.tx(async (q) => {
      for (const body of replies) await q.query(`insert into messages (conversation_id, role, body, via) values ($1,'agent',$2,${VIA})`, [id, body]);
      const c = (await q.query("select reminded_at, outcome, controller from conversations where id=$1", [id]))[0]!;
      // One reminder per chat, ever. After that, silence goes to the desk.
      const remindAt = waiting && !c.reminded_at && c.controller === "agent" ? new Date(now.getTime() + this.config.reminderMinutes * MIN) : null;
      const handoffAt = waiting && c.reminded_at && !c.outcome && c.controller === "agent" ? new Date(now.getTime() + this.config.handoffMinutes * MIN) : null;
      await q.query(
        `update conversations set state=$2::jsonb, phase=$3, lang=$4, last_message_at=$5, reminder_at=$6, handoff_at=$7,
           outcome = case when $3 = 'closed' and outcome is null then 'closed_politely' when $3 <> 'closed' and outcome = 'closed_politely' then null else outcome end
         where id=$1`,
        [id, JSON.stringify(s), s.phase, s.lang, now, remindAt, handoffAt],
      );
      if (s.phase === "closed" && c.outcome !== "closed_politely") await this.event(q, shipment.id, id, "agent", "closed_politely", "Customer was upset; chat ended without a write");
      const due = remindAt ?? handoffAt;
      if (due) this.#dueAt(due.getTime());
    });
    if (desk) await this.#toDesk(id, desk);
    this.#changed(id);
  }

  async #toDesk(id: string, reason: string): Promise<void> {
    const c = (await this.db.query("update conversations set desk_reason=$2, desk_since=coalesce(desk_since, $3) where id=$1 returning shipment_id", [id, reason, this.#now()]))[0]!;
    await this.event(this.db, c.shipment_id, id, "agent", "sent_to_desk", reason);
    this.#changed(id);
  }

  #changed(id: string): void {
    this.bus.emit("change", { conversation: id });
  }

  // --- reminders ----------------------------------------------------------------------

  #dueAt(ms: number): void {
    if (!this.#nextDue || ms < this.#nextDue) this.#nextDue = ms;
  }

  /** Cheap when nothing is due: it does not touch the database, so a free Postgres can sleep. */
  async tick(): Promise<void> {
    const now = this.#now();
    if (this.#nextDue && now.getTime() < this.#nextDue) return;
    const remind = await this.db.query("select id from conversations where reminder_at <= $1 and controller='agent' limit 200", [now]);
    for (const { id } of remind) await this.#lock.run(id, () => this.#remind(id));
    const quiet = await this.db.query("select id from conversations where handoff_at <= $1 and controller='agent' limit 200", [now]);
    for (const { id } of quiet) await this.#lock.run(id, () => this.#noReply(id));
    const next = (await this.db.query("select min(least(reminder_at, handoff_at)) as at from conversations"))[0]?.at;
    // With nothing scheduled, new chats lower this through #dueAt.
    this.#nextDue = next ? new Date(next).getTime() : now.getTime() + 24 * 60 * MIN;
  }

  async #remind(id: string): Promise<void> {
    const { c, shipment } = await this.load(id);
    const now = this.#now();
    if (!c.reminder_at || new Date(c.reminder_at) > now || c.reminded_at || shipment.opted_out) return;
    const brand = await this.brand(shipment.brand);
    const { facts } = this.#env(shipment, brand, (await this.tms(shipment.account_id)).client);
    const text = say("reminder", c.lang as Lang, { brand: facts.brand, item: facts.item });
    await this.db.tx(async (q) => {
      await q.query("insert into messages (conversation_id, role, body) values ($1,'agent',$2)", [id, text]);
      await q.query("update conversations set reminder_at=null, reminded_at=$2, last_message_at=$2, handoff_at=$3 where id=$1", [id, now, new Date(now.getTime() + this.config.handoffMinutes * MIN)]);
      await this.event(q, shipment.id, id, "agent", "reminder_sent", "The only reminder");
    });
    this.#changed(id);
  }

  async #noReply(id: string): Promise<void> {
    const { c, shipment } = await this.load(id);
    const now = this.#now();
    if (!c.handoff_at || new Date(c.handoff_at) > now) return;
    const h = istHour(now);
    const [from, to] = this.config.contactHours;
    if (this.config.voiceCalls && !c.called_at && !shipment.opted_out && h >= from && h < to) return this.#ring(id, c, shipment);
    const missed = c.call_status === "ringing";
    await this.#giveUp(id, missed ? "missed" : c.call_status === "active" ? "ended" : c.call_status,
      missed ? "No reply after one reminder and one voice call" : c.call_answered_at ? "Answered the voice call but did not finish" : "No reply after one reminder");
    if (missed) await this.event(this.db, shipment.id, id, "customer", "call_missed", "Nobody answered");
  }

  async #giveUp(id: string, callStatus: string | null, reason: string): Promise<void> {
    await this.db.query("update conversations set handoff_at=null, reminder_at=null, call_status=$2, call_via=null, outcome=coalesce(outcome,'no_reply') where id=$1", [id, callStatus]);
    await this.#toDesk(id, reason);
  }

  // --- voice call ---------------------------------------------------------------------

  /** Rings the customer's phone if that is set up, otherwise their chat page. Only ever once per chat, unless a tester asks for it. */
  async #ring(id: string, c: Row, shipment: Row): Promise<void> {
    const to = await this.#phoneNumber(c, shipment);
    const until = new Date(this.#now().getTime() + (to ? PHONE_MS : RING_MS));
    // Saved before dialling, so a crash can never lead to a second call.
    await this.db.query("update conversations set call_status='ringing', call_via=$4, called_at=$2, reminder_at=null, handoff_at=$3 where id=$1", [id, this.#now(), until, to && "phone"]);
    await this.event(this.db, shipment.id, id, "agent", to ? "phone_dialled" : "call_placed", "The only voice call");
    this.#dueAt(until.getTime());
    if (to && (await this.phone!.dial(to, this.phoneUrl(id))) === "refused") {
      const web = new Date(this.#now().getTime() + RING_MS);
      await this.db.query("update conversations set call_via=null, handoff_at=$2 where id=$1", [id, web]);
      await this.event(this.db, shipment.id, id, "agent", "phone_failed", "The phone company refused the call, so the chat page rings instead");
      this.#dueAt(web.getTime());
    } else if (to) return this.#changed(id);
    this.#changed(id);
    if (c.push_endpoint) {
      void this.push.ring(c.push_endpoint, RING_MS / 1000)
        .then((alive) => alive ? null : this.db.query("update conversations set push_endpoint=null where id=$1", [id]))
        .catch((err) => log.warn("push not recorded", { err }));
    }
  }

  phoneUrl(id: string): string {
    return `${this.config.publicUrl}/api/phone/${id}`;
  }

  async #phoneNumber(c: Row, shipment: Row): Promise<string | null> {
    // Chats started by the test hooks never dial: the number in them belongs to somebody else's test data.
    const h = istHour(this.#now());
    if (!this.phone || c.source === "eval" || h < this.config.contactHours[0] || h >= this.config.contactHours[1]) return null;
    const to = this.phone.allowed((c.source === "simulator" ? this.phone.config.testNumber : shipment.phone) ?? "");
    if (!to) return null;
    const used = (await this.db.query("select count(*)::int as n from events where type='phone_dialled' and at > now() - interval '24 hours'"))[0]!.n;
    return used < this.phone.config.dailyMax ? to : null;
  }

  /**
   * One step of a phone call: what to say, and what each key does next. The call only counts as answered
   * once a key is pressed, so a voicemail box is a missed call. `seen` is the last message the caller heard
   * a menu for; a repeated request with an old one only reads the current menu again.
   */
  async phoneStep(id: string, digit: string | null, seen: number): Promise<{ lang: Lang; words: string[]; menu: Key[]; seen: number }> {
    let words: string[] = [];
    const now = this.#now();
    const read = async () => {
      const { c, shipment } = await this.load(id);
      const { facts } = this.#env(shipment, await this.brand(shipment.brand), (await this.tms(shipment.account_id)).client);
      const last = Number((await this.db.query("select max(id) as id from messages where conversation_id=$1", [id]))[0]?.id ?? 0);
      const live = c.call_via === "phone" && ["ringing", "active"].includes(c.call_status) && callable(c, shipment);
      return { c, shipment, facts, last, state: c.state as ChatState, menu: live ? keys(c.state as ChatState, facts, openDays(now), now) : [] };
    };
    let v = await read();
    if (v.menu.length && !digit) words = introLines(hello(v.state.lang, v.facts.firstName), v.facts, v.state);
    else if (v.menu.length && seen === v.last) {
      const key = v.menu.find((k) => k.digit === digit);
      if (!key) words = [wrongKey(v.state.lang)];
      else {
        if (v.c.call_status === "ringing") await this.answerCall(id, "phone");
        const replies = await this.customerSays(id, key.text);
        v = await read();
        words = withoutAddress(replies, v.state, String(v.shipment.address?.line1 ?? ""));
        if (digit === "0") v.menu = []; // our team takes it from here
      }
    }
    return { lang: v.state.lang, words, menu: v.menu, seen: v.last };
  }

  /** The provider says the phone call is over. */
  async phoneEnded(id: string): Promise<void> {
    await this.#lock.run(id, async () => {
      const { c, shipment } = await this.load(id);
      if (c.call_via !== "phone") return;
      if (c.call_status === "ringing") {
        await this.event(this.db, shipment.id, id, "customer", "call_missed", "Nobody pressed a key");
        await this.#giveUp(id, "missed", "No reply after one reminder and one phone call");
      } else if (c.call_status === "active") {
        await this.db.query("update conversations set call_status='ended' where id=$1", [id]);
        await this.event(this.db, shipment.id, id, "customer", "call_ended");
      }
      await this.db.query("update conversations set call_via=null where id=$1", [id]);
    });
    this.#changed(id);
  }

  /** The customer allowed this browser to ring with the page closed. */
  async savePush(id: string, endpoint: string | null): Promise<void> {
    const { shipment } = await this.load(id);
    await this.db.query("update conversations set push_endpoint=$2 where id=$1", [id, shipment.opted_out ? null : endpoint]);
  }

  async speak(id: string, messageId: number): Promise<Buffer> {
    const { c } = await this.load(id);
    const m = (await this.db.query("select body from messages where conversation_id=$1 and id=$2 and role <> 'customer'", [id, messageId]))[0];
    if (!m) throw new NotFound("No such message");
    return speech(m.body, c.lang as Lang);
  }

  /** Testers can skip the two hours of silence that normally come before a call. */
  async demoCall(id: string): Promise<void> {
    await this.#lock.run(id, async () => {
      const { c, shipment } = await this.load(id);
      if (c.source !== "simulator") throw new NotFound("No such conversation");
      if (!callable(c, shipment) || c.call_status === "ringing" || c.call_status === "active") throw new BadRequest("This chat cannot be called right now");
      await this.#ring(id, c, shipment);
    });
  }

  async answerCall(id: string, via: "web" | "phone" = "web"): Promise<void> {
    await this.#lock.run(id, async () => {
      const { c, shipment } = await this.load(id);
      // A missed call can still be picked up later: that is the customer calling back.
      if (!callable(c, shipment) || !["ringing", "missed"].includes(c.call_status) || (c.call_via === "phone") !== (via === "phone")) throw new BadRequest("This call has ended");
      const lang = c.lang as Lang;
      const env = this.#env(shipment, await this.brand(shipment.brand), (await this.tms(shipment.account_id)).client);
      const reminder = say("reminder", lang, { brand: env.facts.brand, item: env.facts.item });
      const last = c.last_customer_at
        ? (await this.db.query("select body from messages where conversation_id=$1 and role='agent' and body <> $2 order by id desc limit 1", [id, reminder]))[0]?.body ?? null
        : null;
      const now = this.#now();
      const handoff = new Date(now.getTime() + this.config.handoffMinutes * MIN);
      await this.db.tx(async (q) => {
        await q.query("update conversations set call_status='active', call_answered_at=$2, last_message_at=$2, handoff_at=$3 where id=$1", [id, now, handoff]);
        await q.query("insert into messages (conversation_id, role, body, via) values ($1,'agent',$2,'voice')", [id, callOpener(env.facts, lang, env.need, last)]);
        await this.event(q, shipment.id, id, "customer", "call_answered");
      });
      this.#dueAt(handoff.getTime());
    });
    this.#changed(id);
  }

  /** Declining goes to the desk like a missed call. Hanging up keeps the chat open. */
  async endCall(id: string): Promise<void> {
    await this.#lock.run(id, async () => {
      const { c, shipment } = await this.load(id);
      if (c.call_via === "phone") return; // the page cannot hang up a phone
      if (c.call_status === "ringing") {
        await this.event(this.db, shipment.id, id, "customer", "call_declined");
        await this.#giveUp(id, "declined", "Declined the voice call");
      } else if (c.call_status === "active") {
        await this.db.query("update conversations set call_status='ended' where id=$1", [id]);
        await this.event(this.db, shipment.id, id, "customer", "call_ended");
      }
    });
    this.#changed(id);
  }

  // --- the desk -----------------------------------------------------------------------

  async takeOver(id: string, who: string): Promise<void> {
    await this.#lock.run(id, async () => {
      const { shipment } = await this.load(id);
      await this.db.query("update conversations set controller='human', assigned_to=$2, reminder_at=null, handoff_at=null, call_status=case when call_status in ('ringing','active') then 'ended' else call_status end where id=$1", [id, who]);
      await this.event(this.db, shipment.id, id, who, "human_took_over");
    });
    this.#changed(id);
  }
  async handBack(id: string, who: string): Promise<void> {
    await this.#lock.run(id, async () => {
      const { shipment } = await this.load(id);
      await this.db.query("update conversations set controller='agent', assigned_to=null, desk_reason=null, desk_since=null where id=$1", [id]);
      await this.event(this.db, shipment.id, id, who, "handed_back_to_agent");
    });
    this.#changed(id);
  }
  async humanSays(id: string, who: string, raw: string): Promise<void> {
    const text = raw.trim().slice(0, 2000);
    if (!text) throw new BadRequest("Write a message first");
    await this.#lock.run(id, async () => {
      const { c, shipment } = await this.load(id);
      // Legal: after STOP nobody can message, not even the desk.
      if (shipment.opted_out || c.phase === "opted_out") throw new BadRequest("This customer opted out. Messages are blocked.");
      if (c.controller !== "human") throw new BadRequest("Take over the chat first");
      await this.db.query("insert into messages (conversation_id, role, author, body) values ($1,'human',$2,$3)", [id, who, text]);
      await this.db.query("update conversations set last_message_at=$2 where id=$1", [id, this.#now()]);
    });
    this.#changed(id);
  }

  /** A desk action goes through the same outbox and the same double-booking guard as the agent. */
  async humanWrite(id: string, who: string, intent: WriteIntent, opts: { replace?: boolean } = {}): Promise<WriteResult> {
    return this.#lock.run(id, async () => {
      const { c, shipment } = await this.load(id);
      let seq = 1;
      if (intent.kind === "reattempt") {
        const max = (await this.db.query("select coalesce(max(seq),0)::int as n from writebacks where shipment_id=$1 and ndr_id=$2 and kind='reattempt' and status in ('pending','succeeded')", [shipment.id, shipment.ndr_id]))[0]!.n as number;
        if (max > 0 && !opts.replace) throw new BadRequest("A re-attempt is already booked. A lead can replace it.");
        if (opts.replace) seq = Math.max(max, 1) + 1;
      }
      const [r] = await this.#runWrites(shipment, id, [intent], who, seq);
      if (r!.status === "succeeded") {
        const s = c.state as ChatState;
        if (intent.kind === "reattempt") s.done.reattempt = { date: intent.payload.date, slot: intent.payload.slot as Slot };
        if (intent.kind === "rto") s.done.rto = true;
        if (intent.kind === "address") s.done.address = true;
        if (intent.kind === "prepaid") s.done.prepaid = true;
        if (s.done.reattempt || s.done.rto) s.phase = "done";
        s.draft = {};
        await this.#saveState(id, shipment, s);
        await this.db.query("update conversations set desk_reason=null, desk_since=null where id=$1", [id]);
      }
      this.#changed(id);
      return r!;
    });
  }

  // --- getting NDRs in ----------------------------------------------------------------

  /** Within contact hours, message anyone whose delivery failed recently and who has no chat yet. */
  async outreach(shipment: Row): Promise<boolean> {
    const now = this.#now();
    const h = istHour(now);
    const [from, to] = this.config.contactHours;
    if (!this.config.autoOutreach || h < from || h >= to) return false;
    if (shipment.tms_status !== "NDR" || now.getTime() - new Date(shipment.attempted_at).getTime() > this.config.outreachMaxAgeHours * 60 * MIN) return false;
    return this.#lock.run(`ship:${shipment.id}`, async () => {
      const has = await this.db.query("select 1 from conversations where shipment_id=$1 and ndr_id=$2 limit 1", [shipment.id, shipment.ndr_id]);
      if (has.length) return false;
      await this.start(shipment, "live");
      return true;
    });
  }

  /** NDRs that arrived at night, or while we were down, and are still inside the age limit. */
  async outreachWaiting(limit = 100): Promise<number> {
    if (!this.#liveAccount) return 0;
    const rows = await this.db.query(
      `select s.* from shipments s where s.account_id=$1 and s.tms_status='NDR' and not s.opted_out
         and s.attempted_at > $2 and not exists (select 1 from conversations c where c.shipment_id=s.id and c.ndr_id=s.ndr_id)
       order by s.attempted_at desc limit $3`,
      [this.#liveAccount, new Date(this.#now().getTime() - this.config.outreachMaxAgeHours * 60 * MIN), limit],
    );
    let n = 0;
    for (const s of rows) if (!this.#stopped && (await this.outreach(s))) n++;
    return n;
  }

  /** Continues whatever a restart interrupted. */
  async resume(): Promise<void> {
    for (const r of await this.db.query("select distinct shipment_id from writebacks where status='pending'")) this.#scheduleRetry(Number(r.shipment_id), 1);
    this.#nextDue = 0;
  }
}

const callable = (c: Row, shipment: Row): boolean =>
  !shipment.opted_out && c.controller === "agent" && (c.phase === "open" || c.phase === "confirming");
