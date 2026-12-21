import { RateLimiter, type Priority } from "./limiter.ts";
import type {
  NdrEvent, NdrPage, ReasonCode, ShipmentState, WriteKind, WritePayloads,
} from "./types.ts";

/** The TMS understood the request and said no. Retrying the same thing cannot help. */
export class TmsRejected extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(`TMS ${status} ${code}: ${message}`);
    this.status = status;
    this.code = code;
  }
}

/**
 * We ran out of retries. For a write this does NOT mean it failed: the TMS sometimes
 * applies a write and loses the response. Callers must read back or retry with the same key.
 */
export class TmsUnavailable extends Error {
  constructor(message: string) {
    super(`TMS unavailable: ${message}`);
  }
}

export interface TmsClientOptions {
  baseUrl: string;
  apiKey: string;
  limiter?: RateLimiter;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  maxAttempts?: number;
  random?: () => number;
}

const WRITE_PATH: Record<WriteKind, string> = {
  reattempt: "reattempt",
  address: "address",
  prepaid: "payment-mode",
  rto: "rto",
  opt_out: "opt-out",
};

export class TmsClient {
  readonly #o: Required<TmsClientOptions>;
  readonly #pincodes = new Map<string, { valid: boolean; serviceable: boolean }>();

  constructor(opts: TmsClientOptions) {
    this.#o = {
      limiter: new RateLimiter(),
      fetch: globalThis.fetch,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      timeoutMs: 6_000,
      maxAttempts: 6,
      random: Math.random,
      ...opts,
      baseUrl: opts.baseUrl.replace(/\/+$/, ""),
    };
  }

  async #request<T>(
    method: "GET" | "POST",
    path: string,
    o: { body?: unknown; idempotencyKey?: string; priority?: Priority } = {},
  ): Promise<T> {
    const { limiter, maxAttempts, random, timeoutMs } = this.#o;
    if (method === "POST" && !o.idempotencyKey) {
      throw new Error(`Refusing to POST ${path} without an Idempotency-Key`);
    }
    let last = "no attempt made";
    let throttled = 0;
    for (let attempt = 1; attempt <= maxAttempts; ) {
      await limiter.acquire(o.priority ?? "interactive");
      let res: Response;
      let text: string;
      try {
        res = await this.#o.fetch(this.#o.baseUrl + path, {
          method,
          headers: {
            authorization: `Bearer ${this.#o.apiKey}`,
            accept: "application/json",
            ...(o.body !== undefined && { "content-type": "application/json" }),
            ...(o.idempotencyKey && { "idempotency-key": o.idempotencyKey }),
          },
          ...(o.body !== undefined && { body: JSON.stringify(o.body) }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        text = await res.text();
      } catch (err) {
        last = err instanceof Error ? err.name : "network error";
        await this.#backoff(attempt++);
        continue;
      }

      if (res.status === 429) {
        // Being throttled is not a failure, so it does not burn a retry. Still bounded.
        if (++throttled > 5) throw new TmsUnavailable("rate limited repeatedly");
        const seconds = Number(res.headers.get("retry-after"));
        const wait = (Number.isFinite(seconds) && seconds > 0 ? seconds : 5) * 1000;
        limiter.penalise(Math.min(wait, 60_000) + random() * 250);
        continue;
      }
      if (res.status >= 500 || res.status === 408) {
        last = `HTTP ${res.status}`;
        await this.#backoff(attempt++);
        continue;
      }

      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        // A cut-off body is the same problem as a lost response.
        last = `HTTP ${res.status} with an unreadable body`;
        await this.#backoff(attempt++);
        continue;
      }
      if (!res.ok) {
        const e = (json as { error?: { code?: string; message?: string } }).error;
        throw new TmsRejected(res.status, e?.code ?? "UNKNOWN", e?.message ?? "no message");
      }
      return json as T;
    }
    throw new TmsUnavailable(`${method} ${path.split("?")[0]} gave up after ${maxAttempts} tries (${last})`);
  }

  /** Full-jitter exponential backoff, capped so a customer is not left waiting. */
  async #backoff(attempt: number): Promise<void> {
    if (attempt >= this.#o.maxAttempts) return;
    const ceiling = Math.min(4_000, 250 * 2 ** (attempt - 1));
    await this.#o.sleep(ceiling / 2 + this.#o.random() * (ceiling / 2));
  }

  listNdrs(page = 1, status: "open" | "closed" = "open", priority: Priority = "background"): Promise<NdrPage> {
    return this.#request("GET", `/v1/ndr?status=${status}&page=${page}&per_page=50`, { priority });
  }

  /** Walks every page. Pages can shift while we read, so callers must upsert by ndr_id. */
  async *allNdrs(status: "open" | "closed" = "open"): AsyncGenerator<NdrEvent[]> {
    let page: number | null = 1;
    while (page !== null) {
      const res: NdrPage = await this.listNdrs(page, status);
      yield res.data;
      page = res.next_page;
    }
  }

  async getNdr(awb: string): Promise<NdrEvent | null> {
    const res = await this.#request<NdrPage>("GET", `/v1/ndr?awb=${encodeURIComponent(awb)}`);
    const matches = res.data.filter((e) => e.awb === awb);
    return matches.sort((a, b) => b.attempt_no - a.attempt_no)[0] ?? null;
  }

  getShipment(awb: string, priority: Priority = "interactive"): Promise<ShipmentState> {
    return this.#request("GET", `/v1/shipments/${encodeURIComponent(awb)}`, { priority });
  }

  async checkPincode(pincode: string): Promise<{ valid: boolean; serviceable: boolean }> {
    if (!/^[1-9]\d{5}$/.test(pincode)) return { valid: false, serviceable: false };
    const hit = this.#pincodes.get(pincode);
    if (hit) return hit;
    const r = await this.#request<{ valid: boolean; serviceable: boolean }>("GET", `/v1/pincodes/${pincode}`);
    this.#pincodes.set(pincode, r);
    return r;
  }

  write<K extends WriteKind>(
    kind: K, awb: string, payload: WritePayloads[K], idempotencyKey: string,
  ): Promise<ShipmentState> {
    return this.#request("POST", `/v1/shipments/${encodeURIComponent(awb)}/${WRITE_PATH[kind]}`, {
      body: payload,
      idempotencyKey,
    });
  }

  registerWebhook(url: string, idempotencyKey: string): Promise<unknown> {
    return this.#request("POST", "/v1/webhooks", { body: { url }, idempotencyKey, priority: "background" });
  }

  createSandboxNdr(
    input: { reason_code: ReasonCode; language: string | null; customer_name: string },
    idempotencyKey: string,
  ): Promise<NdrEvent> {
    return this.#request("POST", "/v1/sandbox/ndr", { body: input, idempotencyKey });
  }
}
