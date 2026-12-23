import { after } from "node:test";
import { openDb, type Db } from "../src/db.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { Rescue, type ServiceDeps } from "../src/service.ts";
import { TmsClient } from "../src/tms/client.ts";
import { RateLimiter } from "../src/tms/limiter.ts";
import type { NdrEvent } from "../src/tms/types.ts";
import { FakeTms } from "./fake-tms.ts";

process.env.LOG_LEVEL ??= "silent";

/** Tuesday 22 Dec 2026, 10:00 IST. Bookable days: Tue 22, Wed 23, Thu 24, Fri 25. */
export const TUESDAY = Date.parse("2026-12-22T04:30:00Z");
export const HOUR = 3_600_000;

let shared: Promise<Db> | null = null;
/** Embedded Postgres by default; CI also runs the suite on a real server. */
export const testDb = (): Promise<Db> => (shared ??= openDb(process.env.TEST_DATABASE_URL || null));
// An open database keeps the test process alive long after the last test.
after(async () => (await shared)?.close());

export interface World {
  tms: FakeTms;
  service: Rescue;
  account: number;
  db: Db;
  clock: { at: number };
  open(over?: Partial<NdrEvent>): Promise<Chat>;
}
export interface Chat {
  id: string;
  awb: string;
  first: string[];
  /** Sends messages one by one and returns the replies to the last one. */
  say(...texts: string[]): Promise<string[]>;
}

let n = 0;
export async function world(o: { at?: number; llm?: ServiceDeps["llm"]; fetch?: typeof fetch; config?: Partial<Config> } = {}): Promise<World> {
  const db = await testDb();
  const tms = new FakeTms();
  const clock = { at: o.at ?? TUESDAY };
  tms.today = () => new Date(clock.at + 5.5 * HOUR).toISOString().slice(0, 10);
  const service = new Rescue({
    db,
    config: { ...loadConfig(), databaseUrl: null, gemini: null, ...o.config },
    llm: o.llm ?? null,
    ...(o.fetch && { fetch: o.fetch }),
    now: () => new Date(clock.at),
    tmsFor: (apiKey) => new TmsClient({ baseUrl: "http://tms.test", apiKey, fetch: tms.fetch, limiter: new RateLimiter(1e6), sleep: async () => {} }),
  });
  const account = await service.ensureAccount(`test-${process.pid}-${++n}`, "live");
  return {
    tms, service, account, db, clock,
    async open(over = {}) {
      const ndr = tms.add(over);
      const { id, messages } = await service.startForAwb(account, ndr.awb, "eval");
      return {
        id, awb: ndr.awb, first: messages,
        async say(...texts) {
          let out: string[] = [];
          for (const t of texts) out = await service.customerSays(id, t);
          return out;
        },
      };
    },
  };
}
