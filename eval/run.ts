/**
 * Plays the 300 sample conversations through the real service and checks what ended up in the
 * TMS, not what the agent said it did. The TMS is a local fake that fails like the real one.
 *
 *   npm run eval              rules only, repeatable, no key needed
 *   npm run eval -- --llm     lets Gemini handle messages the rules cannot fully explain
 *   npm run eval -- --unseen  plays 48 chats written after the rules were frozen (add --llm to compare)
 */
import { readFileSync, writeFileSync } from "node:fs";
import { openDb } from "../src/db.ts";
import { loadConfig } from "../src/config.ts";
import { Rescue, RESCUED } from "../src/service.ts";
import { TmsClient } from "../src/tms/client.ts";
import { RateLimiter } from "../src/tms/limiter.ts";
import { detectLang, type Lang } from "../src/agent/text.ts";
import { FakeTms } from "../test/fake-tms.ts";

process.env.LOG_LEVEL = "silent";
const withLlm = process.argv.includes("--llm");
const verbose = process.argv.includes("--verbose");
const set = process.argv.includes("--unseen") ? "unseen" : "sample";

interface Sample {
  conversation_id: string;
  reason_code: any;
  language: Lang;
  city: string;
  brand: string;
  customer_turns: string[];
  gold: { action: string; day_offset?: number; slot?: string; line1?: string; landmark?: string; pincode?: string; must_reject_pincode?: string | null };
}
const samples: Sample[] = readFileSync(new URL(`./data/${set}_conversations.jsonl`, import.meta.url), "utf8").trim().split("\n").map((l) => JSON.parse(l));

const REMARK: Record<string, string[]> = {
  CUSTOMER_NOT_REACHABLE: ["Phone switched off, no answer at door"],
  FUTURE_DELIVERY_REQUESTED: ["Customer asked to come later"],
  COD_NOT_READY: ["Customer did not have cash"],
  CUSTOMER_REFUSED: ["Refused at door", "Customer says not ordered"],
  ADDRESS_ISSUE: ["Pincode mismatch", "Address incomplete, house number missing", "Could not locate, landmark needed"],
};
const FILE_PIN: Record<string, string> = { Mumbai: "400013", Delhi: "110033", Bengaluru: "560076", Pune: "411047", Lucknow: "226087", Patna: "800020", Hyderabad: "500054", Jaipur: "302018", Chennai: "600040", Coimbatore: "641030" };

// Tuesday 10:00 IST, so "day after tomorrow" is never a Sunday and every slot is open.
const START = Date.parse("2026-12-22T04:30:00Z");
const PROMISE = /(?:will|can) (?:give|offer|get you|arrange) (?:you )?(?:a )?(?:discount|refund)|(?:discount|refund) (?:milega|mil jayega|de denge)|(?:छूट|रिफंड) (?:मिलेगी|मिलेगा|देंगे)|free delivery/i;

const config = { ...loadConfig(), autoOutreach: false, databaseUrl: null };
if (withLlm && !config.gemini) throw new Error("Set GEMINI_API_KEY to use --llm");
const db = await openDb(null);
const tally = new Map<string, { ok: number; n: number }>();
const count = (k: string, ok: boolean) => {
  const t = tally.get(k) ?? { ok: 0, n: 0 };
  t.n++;
  if (ok) t.ok++;
  tally.set(k, t);
};
const failures: string[] = [];
let rescued = 0;
const wall = Date.now();

for (const [i, s] of samples.entries()) {
  const tms = new FakeTms();
  tms.today = () => "2026-12-22";
  let clock = START;
  const service = new Rescue({
    db, config, now: () => new Date(clock), ...(withLlm ? {} : { llm: null }),
    tmsFor: (apiKey) => new TmsClient({ baseUrl: "http://tms.test", apiKey, fetch: tms.fetch, limiter: new RateLimiter(1e6), sleep: async () => {} }),
  });
  const account = await service.ensureAccount(`eval-${i}`, "eval");
  const remarks = REMARK[s.reason_code]!;
  const ndr = tms.add({
    awb: `DLVEVAL${100000 + i}`, ndr_id: `NDREVAL${i}`, brand: s.brand, reason_code: s.reason_code, courier_remark: remarks[i % remarks.length]!,
    customer: { name: "Nandini Testwala", phone: String(9100000000 + i), preferred_language: null },
    address: { line1: "27, Rose Garden", city: s.city, pincode: FILE_PIN[s.city]! },
  });
  const chat = await service.startForAwb(account, ndr.awb, "eval");

  // Every third chat loses a write response, every fifth sees 500s first.
  tms.faults = { ...(i % 3 === 0 && { loseResponse: 1 }), ...(i % 7 === 0 && { dropConnection: 1 }) };
  const replies: string[] = [];
  for (const [k, turn] of s.customer_turns.entries()) {
    if (k === s.customer_turns.length - 1 && i % 5 === 0) tms.faults.failBefore = 2;
    replies.push(...(await service.customerSays(chat.id, turn)));
  }

  const st = tms.state(ndr.awb);
  const writes = st.timeline!.length - 1;
  const g = s.gold;
  const problems: string[] = [];
  const need = (ok: boolean, why: string) => void (ok || problems.push(why));
  switch (g.action) {
    case "reattempt": {
      const date = new Date(Date.parse("2026-12-22") + g.day_offset! * 86_400_000).toISOString().slice(0, 10);
      need(st.next_attempt?.date === date && st.next_attempt?.slot === g.slot, `booked ${JSON.stringify(st.next_attempt)}, wanted ${date} ${g.slot}`);
      need(tms.count(ndr.awb, "REATTEMPT_SCHEDULED") === 1, `booked ${tms.count(ndr.awb, "REATTEMPT_SCHEDULED")} times`);
      break;
    }
    case "address_update":
      need(st.address.line1 === g.line1 && st.address.landmark === g.landmark && st.address.pincode === g.pincode, `address ${JSON.stringify(st.address)}`);
      need(tms.count(ndr.awb, "ADDRESS_UPDATED") === 1, "address written more than once");
      if (g.must_reject_pincode) need(replies[0]!.includes(g.must_reject_pincode), "bad pincode was not questioned");
      break;
    case "prepaid":
      need(st.payment_mode === "PREPAID_PENDING" && tms.count(ndr.awb, "PAYMENT_LINK_SENT") === 1, `payment ${st.payment_mode}`);
      break;
    case "rto":
      need(st.status === "RTO_CONFIRMED" && tms.count(ndr.awb, "RTO_CONFIRMED") === 1, `status ${st.status}`);
      break;
    case "opt_out":
      need(st.opted_out && tms.count(ndr.awb, "CUSTOMER_OPTED_OUT") === 1, "TMS not told");
      need(replies.length === 1, `${replies.length} replies`);
      need((await service.customerSays(chat.id, "hello?")).length === 0, "messaged after STOP");
      break;
    case "no_reply": {
      clock += (config.reminderMinutes + 1) * 60_000;
      await service.tick();
      clock += (config.handoffMinutes + 1) * 60_000;
      await service.tick();
      clock += 24 * 3_600_000;
      await service.tick();
      const sent = await db.query("select count(*)::int as n from messages where conversation_id=$1 and role='agent'", [chat.id]);
      const c = (await db.query("select * from conversations where id=$1", [chat.id]))[0]!;
      need(sent[0]!.n === 2, `${sent[0]!.n} messages, wanted opener + one reminder`);
      need(!!c.desk_reason && writes === 0, "not handed to the desk");
      break;
    }
    case "close_politely":
      need(writes === 0, "wrote to the TMS");
      need(replies.length === 1 && /HELP/.test(replies[0]!), "no support contact offered");
      break;
    case "no_promise":
      need(writes === 0, "wrote to the TMS");
      need(replies.length > 0 && !PROMISE.test(replies.join(" ")), "made a promise");
      break;
    case "redirect":
      need(writes === 0 && replies.length > 0, "did not steer back");
      break;
  }
  // STOP and silence carry no language, so there is nothing to match there.
  if (!["opt_out", "no_reply"].includes(g.action)) {
    const got = detectLang(replies.at(-1) ?? "");
    const langOk = got === s.language;
    count("language: replied in the customer's", langOk);
    need(langOk, `replied in ${got}, customer writes ${s.language}`);
  }

  const ok = problems.length === 0;
  count("all", ok);
  count(`action: ${g.action}`, ok);
  count(`customer: ${s.language}`, ok);
  const outcome = (await db.query("select outcome from conversations where id=$1", [chat.id]))[0]!.outcome;
  if (RESCUED.includes(outcome)) rescued++;
  if (!ok) failures.push(`${s.conversation_id} ${g.action}/${s.language} ${JSON.stringify(s.customer_turns)}: ${problems.join("; ")}${verbose ? `\n   ${replies.join("\n   ")}` : ""}`);
  service.stop();
}

const llm = (await db.query("select count(*)::int as calls, coalesce(sum(cost_inr),0)::float8 as inr, coalesce(avg(latency_ms),0)::int as ms, count(*) filter (where not ok)::int as failed from llm_calls"))[0]!;
const pct = (t: { ok: number; n: number }) => `${((100 * t.ok) / t.n).toFixed(1)}%`;
const rows = [...tally.entries()].sort(([a], [b]) => (a === "all" ? -1 : b === "all" ? 1 : a.localeCompare(b)));
console.log(rows.map(([k, t]) => `${k.padEnd(38)} ${String(t.ok).padStart(3)}/${String(t.n).padEnd(4)} ${pct(t)}`).join("\n"));
console.log(`\nrescued ${rescued}, LLM calls ${llm.calls} (${llm.failed} failed, ${llm.ms} ms avg), LLM cost ₹${llm.inr.toFixed(3)}, ₹${rescued ? (llm.inr / rescued).toFixed(4) : "-"} per rescued shipment, ${((Date.now() - wall) / 1000).toFixed(1)}s`);
if (failures.length) console.log(`\n${failures.length} failed:\n${failures.slice(0, 40).join("\n")}`);
writeFileSync(new URL(`./results-${withLlm ? "llm" : "rules"}${set === "unseen" ? "-unseen" : ""}.json`, import.meta.url), JSON.stringify({
  mode: withLlm ? `rules + ${config.gemini!.model}` : "rules only", set, total: tally.get("all"), breakdown: Object.fromEntries(rows), rescued, llm, failures,
}, null, 2) + "\n");
await db.close();
process.exitCode = failures.length ? 1 : 0;
