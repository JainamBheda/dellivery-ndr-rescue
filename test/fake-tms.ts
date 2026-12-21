import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { NdrEvent, ShipmentState } from "../src/tms/types.ts";

export interface Faults {
  /** 500 before doing anything. */
  failBefore?: number;
  /** Apply the write, then answer 500: "the response was lost". */
  loseResponse?: number;
  /** Apply the write, then drop the connection without answering. */
  dropConnection?: number;
}

/**
 * In-process stand-in for the sandbox. Behaviour copied from probing the real one:
 * a new Idempotency-Key books again without complaint, a reused key replays the first
 * answer whatever the body says, re-attempts are accepted after an RTO, and only an
 * opted-out shipment answers 409.
 */
export class FakeTms {
  readonly shipments = new Map<string, { ndr: NdrEvent; state: ShipmentState }>();
  readonly calls: { method: string; path: string; key?: string }[] = [];
  readonly #replays = new Map<string, unknown>();
  faults: Faults = {};
  rateLimit = Infinity;
  retryAfter = 1;
  perPage = 50;
  today: () => string = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
  #server: Server | null = null;
  #n = 0;

  add(over: Partial<NdrEvent> & { awb?: string } = {}): NdrEvent {
    const n = ++this.#n;
    const ndr: NdrEvent = {
      ndr_id: `NDRTEST${String(n).padStart(5, "0")}`,
      awb: `DLVTEST${100000 + n}`,
      brand: "Plum",
      reason_code: "CUSTOMER_NOT_REACHABLE",
      courier_remark: "Phone switched off, no answer at door",
      attempt_no: 1,
      attempted_at: new Date().toISOString(),
      payment_mode: "COD",
      cod_amount: 549,
      customer: { name: "Nandini Testwala", phone: String(9100000000 + n), preferred_language: "en" },
      address: { line1: "27, Rose Garden", city: "Mumbai", pincode: "400013" },
      items: [{ sku: "SKU1", name: "Kurta", qty: 1 }],
      status: "open",
      ...over,
    };
    this.shipments.set(ndr.awb, {
      ndr,
      state: {
        awb: ndr.awb, status: "NDR", next_attempt: null, address: { ...ndr.address },
        payment_mode: "COD", payment_link: null, opted_out: false,
        timeline: [{ at: ndr.attempted_at, event: "DELIVERY_FAILED", detail: ndr.reason_code }],
      },
    });
    return ndr;
  }

  state(awb: string): ShipmentState {
    return this.shipments.get(awb)!.state;
  }
  count(awb: string, event: string): number {
    return this.state(awb).timeline!.filter((t) => t.event === event).length;
  }

  #take(k: keyof Faults): boolean {
    const n = this.faults[k] ?? 0;
    if (n <= 0) return false;
    this.faults[k] = n - 1;
    return true;
  }

  handle(method: string, url: string, key: string | undefined, body: any): { status: number; body: unknown; headers?: Record<string, string>; drop?: boolean } {
    const u = new URL(url, "http://x");
    this.calls.push({ method, path: u.pathname, ...(key && { key }) });
    const err = (status: number, code: string, message = code) => ({ status, body: { error: { code, message } } });
    if (this.calls.length > this.rateLimit) {
      this.rateLimit = Infinity;
      return { ...err(429, "RATE_LIMITED"), headers: { "retry-after": String(this.retryAfter) } };
    }
    if (this.#take("failBefore")) return err(500, "INTERNAL", "Upstream timeout");

    if (method === "GET" && u.pathname === "/v1/ndr") {
      const awb = u.searchParams.get("awb");
      const status = u.searchParams.get("status");
      const all = [...this.shipments.values()].map((s) => ({
        ...s.ndr, status: ["REATTEMPT_SCHEDULED", "RTO_CONFIRMED"].includes(s.state.status) ? "closed" : "open",
      })).filter((e) => (!awb || e.awb === awb) && (!status || e.status === status));
      const page = Number(u.searchParams.get("page") ?? 1);
      const per = Math.min(Number(u.searchParams.get("per_page") ?? 50), this.perPage);
      const data = all.slice((page - 1) * per, page * per);
      return { status: 200, body: { data, page, per_page: per, total: all.length, next_page: page * per < all.length ? page + 1 : null } };
    }
    const pin = u.pathname.match(/^\/v1\/pincodes\/(.+)$/);
    if (pin) {
      const p = pin[1]!;
      const valid = /^[1-9]\d{5}$/.test(p);
      return { status: 200, body: { pincode: p, valid, serviceable: valid && /^(110|400|560|411|226|800|500|302|600|641)0(?!01$|02$)\d\d$/.test(p) } };
    }
    if (method === "POST" && u.pathname === "/v1/sandbox/ndr") {
      const e = this.add({
        reason_code: body.reason_code,
        customer: { name: body.customer_name, phone: "9000012345", preferred_language: body.language ?? null },
      });
      return { status: 201, body: e };
    }
    if (method === "POST" && u.pathname === "/v1/webhooks") return { status: 201, body: { ok: true } };

    const m = u.pathname.match(/^\/v1\/shipments\/([^/]+)(?:\/(.+))?$/);
    const rec = m && this.shipments.get(decodeURIComponent(m[1]!));
    if (!m || !rec) return err(404, "NOT_FOUND", "No such shipment");
    const s = rec.state;
    if (method === "GET") return { status: 200, body: structuredClone(s) };

    if (key && this.#replays.has(key)) return { status: 200, body: this.#replays.get(key), headers: { "idempotent-replay": "true" } };
    const log = (event: string, detail = "") => s.timeline!.push({ at: new Date().toISOString(), event, detail });
    if (s.opted_out && m[2] !== "opt-out") return err(409, "OPTED_OUT", "Customer opted out of messages");
    switch (m[2]) {
      case "reattempt": {
        const days = (Date.parse(body.date) - Date.parse(this.today())) / 86_400_000;
        if (!(days >= 0 && days <= 3)) return err(422, "BAD_DATE");
        if (new Date(body.date).getUTCDay() === 0) return err(422, "BAD_DATE", "no Sunday deliveries");
        if (!["morning", "afternoon", "evening"].includes(body.slot)) return err(422, "BAD_SLOT");
        s.status = "REATTEMPT_SCHEDULED";
        s.next_attempt = { date: body.date, slot: body.slot };
        log("REATTEMPT_SCHEDULED", `${body.date} ${body.slot}`);
        break;
      }
      case "address": {
        if (!body.line1) return err(422, "BAD_ADDRESS", "line1 is required");
        if (!(this.handle("GET", `/v1/pincodes/${body.pincode}`, undefined, null).body as any).serviceable) return err(422, "NOT_SERVICEABLE");
        s.address = { line1: body.line1, landmark: body.landmark ?? null, city: body.city, pincode: body.pincode };
        log("ADDRESS_UPDATED");
        break;
      }
      case "payment-mode":
        s.payment_mode = "PREPAID_PENDING";
        s.payment_link = `https://pay.dellivery.example/${s.awb}`;
        log("PAYMENT_LINK_SENT", s.payment_link);
        break;
      case "rto":
        s.status = "RTO_CONFIRMED";
        s.next_attempt = null;
        log("RTO_CONFIRMED", body.reason);
        break;
      case "opt-out":
        s.opted_out = true;
        log("CUSTOMER_OPTED_OUT");
        break;
      default:
        return err(404, "NOT_FOUND");
    }
    const { timeline: _t, ...answer } = structuredClone(s);
    if (key) this.#replays.set(key, answer);
    if (this.#take("loseResponse")) return err(500, "INTERNAL", "Upstream timeout");
    if (this.#take("dropConnection")) return { status: 0, body: null, drop: true };
    return { status: 200, body: answer };
  }

  /** A fetch that talks to this fake directly, for tests that do not need a socket. */
  readonly fetch: typeof fetch = async (input, init) => {
    const h = new Headers(init?.headers);
    const r = this.handle(init?.method ?? "GET", String(input), h.get("idempotency-key") ?? undefined, init?.body ? JSON.parse(String(init.body)) : null);
    if (r.drop) throw new TypeError("fetch failed");
    return new Response(JSON.stringify(r.body), { status: r.status, headers: r.headers ?? {} });
  };

  async listen(): Promise<string> {
    this.#server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const r = this.handle(req.method!, req.url!, req.headers["idempotency-key"] as string, raw ? JSON.parse(raw) : null);
        if (r.drop) return void req.socket.destroy();
        res.writeHead(r.status, { "content-type": "application/json", ...r.headers }).end(JSON.stringify(r.body));
      });
    });
    await new Promise<void>((r) => this.#server!.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }
  close(): void {
    this.#server?.close();
  }
}
