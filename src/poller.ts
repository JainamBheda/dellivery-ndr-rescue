import { randomUUID } from "node:crypto";
import { log } from "./log.ts";
import type { Rescue } from "./service.ts";
import type { NdrEvent } from "./tms/types.ts";

const PER_PAGE = 50;
const FULL_SWEEP_MS = 6 * 3_600_000;

/**
 * Brings NDRs in. The webhook is fast but drops events, so polling is the source of truth.
 * New NDRs land on the last page, so a normal poll reads a page or two, not forty.
 */
export class Poller {
  readonly #s: Rescue;
  readonly #seen = new Set<string>();
  #timer: NodeJS.Timeout | null = null;
  #busy = false;
  #lastSweep = 0;
  synced = false;
  lastPollAt: Date | null = null;
  lastError: string | null = null;

  constructor(service: Rescue) {
    this.#s = service;
  }

  async start(): Promise<void> {
    const account = this.#s.liveAccount;
    if (!account) return;
    for (const r of await this.#s.db.query("select ndr_id from shipments where account_id=$1", [account])) this.#seen.add(r.ndr_id);
    this.synced = this.#seen.size > 0;
    void this.poll();
    this.#timer = setInterval(() => void this.poll(), this.#s.config.pollSeconds * 1000).unref();
  }
  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
  }

  async poll(): Promise<void> {
    const account = this.#s.liveAccount;
    if (!account || this.#busy) return;
    this.#busy = true;
    try {
      const { client } = await this.#s.tms(account);
      let added = 0;
      if (Date.now() - this.#lastSweep > FULL_SWEEP_MS) {
        for await (const page of client.allNdrs("open")) added += await this.#take(account, page);
        this.#lastSweep = Date.now();
        this.synced = true;
      } else {
        const first = await client.listNdrs(1);
        // Walk back from the end until a page holds nothing new.
        for (let p = Math.max(1, Math.ceil(first.total / PER_PAGE)); p >= 1; p--) {
          const n = await this.#take(account, p === 1 ? first.data : (await client.listNdrs(p)).data);
          added += n;
          if (n === 0) break;
        }
      }
      this.lastPollAt = new Date();
      this.lastError = null;
      if (added) log.info("ndrs received", { added });
      await this.#s.outreachWaiting();
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      log.warn("poll failed, will try again", { error: this.lastError });
    } finally {
      this.#busy = false;
    }
  }

  async #take(account: number, events: NdrEvent[]): Promise<number> {
    const fresh = events.filter((e) => !this.#seen.has(e.ndr_id));
    for (let i = 0; i < fresh.length; i += 5) {
      await Promise.all(fresh.slice(i, i + 5).map(async (e) => {
        await this.#s.saveNdr(account, e);
        this.#seen.add(e.ndr_id);
      }));
    }
    return fresh.length;
  }

  /** The webhook body is only a hint. We read the NDR back from the TMS before acting on it. */
  async hint(body: unknown): Promise<void> {
    const account = this.#s.liveAccount;
    const awb = findAwb(body);
    if (!account || !awb) return;
    const { client } = await this.#s.tms(account);
    const ndr = await client.getNdr(awb);
    if (!ndr || this.#seen.has(ndr.ndr_id)) return;
    const { shipment } = await this.#s.saveNdr(account, ndr, await client.getShipment(awb));
    this.#seen.add(ndr.ndr_id);
    await this.#s.outreach(shipment);
  }

  async registerWebhook(publicUrl: string, token: string): Promise<void> {
    const account = this.#s.liveAccount;
    if (!account) return;
    const { client } = await this.#s.tms(account);
    await client.registerWebhook(`${publicUrl}/api/tms/webhook/${token}`, randomUUID());
  }
}

export function findAwb(body: unknown, depth = 0): string | null {
  if (!body || typeof body !== "object" || depth > 3) return null;
  for (const [k, v] of Object.entries(body)) {
    if (k === "awb" && typeof v === "string" && /^[A-Z0-9]{6,40}$/i.test(v)) return v;
    const inner = findAwb(v, depth + 1);
    if (inner) return inner;
  }
  return null;
}
