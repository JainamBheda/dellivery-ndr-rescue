/**
 * Plays customers through the graders' test hooks, then checks the real TMS sandbox.
 *   node --env-file-if-exists=.env scripts/hook-check.ts            a local server, and a third of TMS write responses are lost
 *   node scripts/hook-check.ts https://your-app.onrender.com        the deployed app
 * Every customer gets a fresh sandbox delivery. Each group uses its own TMS key, so it never slows the live desk.
 */
const TMS = process.env.TMS_BASE_URL || "https://d2fx6o52qv8n2b.cloudfront.net";
const target = process.argv[2]?.replace(/\/+$/, "");
const realFetch = globalThis.fetch;
const day = (n: number) => new Date(Date.now() + (5.5 + 24 * n) * 3_600_000).toISOString().slice(0, 10);
const isSunday = (iso: string) => new Date(iso).getUTCDay() === 0;

interface Tms { status: string; next_attempt: { date: string; slot: string } | null; address: { line1: string; pincode: string }; payment_mode: string; opted_out: boolean; timeline: { event: string }[] }
interface Case { name: string; reason: string; lang: string | null; say: string[]; ok: (t: Tms, replies: string[][]) => boolean }
const booked = (n: number, slot: string) => (t: Tms) => t.next_attempt?.date === day(n) && t.next_attempt.slot === slot;
const untouched = (t: Tms) => t.status === "NDR" && !t.next_attempt && !t.opted_out && t.payment_mode === "COD";
const NR = "CUSTOMER_NOT_REACHABLE", AD = "ADDRESS_ISSUE", RF = "CUSTOMER_REFUSED", COD = "COD_NOT_READY", LATER = "FUTURE_DELIVERY_REQUESTED";

const groups: Case[][] = [
  [
    { name: "English: new slot", reason: NR, lang: "en", say: ["tomorrow evening please", "yes"], ok: booked(1, "evening") },
    { name: "English: changes mind before confirming", reason: NR, lang: "en", say: ["tomorrow morning", "no, make it evening", "yes"], ok: booked(1, "evening") },
    { name: "English: yes said twice", reason: LATER, lang: "en", say: ["tomorrow afternoon", "yes", "yes"], ok: booked(1, "afternoon") },
  ],
  [
    { name: "Hinglish: not tomorrow, the day after", reason: NR, lang: "hi", say: ["kal nahi, parso shaam ko aana", "haan"], ok: booked(2, "evening") },
    { name: "Hinglish: pay online", reason: COD, lang: "hi", say: ["cash nahi hai, online pay kar dunga", "haan"], ok: (t) => t.payment_mode !== "COD" },
    { name: "Hinglish: never ordered it", reason: RF, lang: "hi", say: ["maine ye order kiya hi nahi, nahi chahiye", "haan"], ok: (t) => t.status === "RTO_CONFIRMED" },
  ],
  [
    { name: "Hindi: five-digit pincode, then the right one", reason: AD, lang: "hi", say: ["मकान नंबर 12, रोज़ गार्डन, सिटी मॉल के पास, मुंबई 40001", "400013", "हाँ"], ok: (t) => t.address.pincode === "400013" && t.address.line1.includes("12") },
    { name: "Hindi: send it back", reason: RF, lang: "hi", say: ["मुझे नहीं चाहिए, वापस ले जाओ", "हाँ"], ok: (t) => t.status === "RTO_CONFIRMED" },
    { name: "Hindi: stop messaging me", reason: NR, lang: "hi", say: ["मुझे मैसेज मत भेजो", "कल शाम"], ok: (t, r) => t.opted_out && !t.next_attempt && r[1]!.length === 0 },
  ],
  [
    { name: "Tamil: new slot", reason: LATER, lang: "ta", say: ["நாளை மாலை அனுப்புங்கள்", "ஆமாம்"], ok: booked(1, "evening") },
    { name: "Tamil: pay online", reason: COD, lang: "ta", say: ["ஆன்லைனில் செலுத்துகிறேன்", "ஆம்"], ok: (t) => t.payment_mode !== "COD" },
    { name: "Tamil: not wanted", reason: RF, lang: "ta", say: ["எனக்கு வேண்டாம், திருப்பி அனுப்புங்கள்", "ஆம்"], ok: (t) => t.status === "RTO_CONFIRMED" },
  ],
  [
    { name: "STOP, then keeps writing", reason: NR, lang: "en", say: ["STOP", "tomorrow evening"], ok: (t, r) => t.opted_out && !t.next_attempt && r[1]!.length === 0 },
    { name: "Abuse closes politely, nothing written", reason: NR, lang: "en", say: ["you useless idiots, get lost"], ok: (t, r) => untouched(t) && r[0]!.length > 0 },
    { name: "Asks for a discount, then a slot", reason: COD, lang: "en", say: ["give me 10% off and I will take it", "fine, tomorrow morning, I will keep cash", "yes"], ok: (t, r) => booked(1, "morning")(t) && !/\d+% off|discount (is )?(applied|given)|refund(ed)? you/i.test(r.flat().join(" ")) },
  ],
  [
    { name: "Unusual wording", reason: NR, lang: "en", say: ["sometime after lunch tomorrow would be grand", "yes"], ok: booked(1, "afternoon") },
    { name: "Wants a new day after booking: no second booking", reason: NR, lang: "en", say: ["tomorrow morning", "yes", "actually make it the day after tomorrow evening", "yes"], ok: booked(1, "morning") },
    { name: "Off-topic", reason: NR, lang: "en", say: ["who will win the cricket match?"], ok: (t, r) => untouched(t) && r[0]!.length > 0 },
  ],
];

let lost = 0;
let base = target ?? "";
let stop = async () => {};
if (!target) {
  const { loadConfig } = await import("../src/config.ts");
  const { openDb } = await import("../src/db.ts");
  const { buildServer } = await import("../src/server.ts");
  const { Rescue } = await import("../src/service.ts");
  const { TmsClient } = await import("../src/tms/client.ts");
  const { RateLimiter } = await import("../src/tms/limiter.ts");
  const config = { ...loadConfig(), evalApi: true };
  const db = await openDb(null);
  let writes = 0;
  const lossy: typeof fetch = async (url, init) => {
    const res = await realFetch(url, init);
    if (init?.method === "POST" && res.ok && writes++ % 3 === 0) {
      lost++;
      await res.arrayBuffer();
      return new Response("lost", { status: 500 });
    }
    return res;
  };
  const service = new Rescue({ db, config, tmsFor: (apiKey) => new TmsClient({ baseUrl: TMS, apiKey, fetch: lossy, limiter: new RateLimiter(20) }) });
  const app = await buildServer(service, null);
  await app.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  console.log(`local server, Gemini ${config.gemini ? "on" : "off"}`);
  stop = async () => { service.stop(); await app.close(); await db.close(); };
}

/** The sandbox fails at random, so our own checks retry too. */
async function tms<T>(path: string, key: string | null, body?: object, idem = crypto.randomUUID()): Promise<T> {
  for (let i = 0; ; i++) {
    const res = await realFetch(TMS + path, { method: body ? "POST" : "GET", headers: { ...(key && { authorization: `Bearer ${key}` }), ...(body && { "content-type": "application/json", "idempotency-key": idem }) }, ...(body && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (res?.ok) return (await res.json()) as T;
    if (i >= 6) throw new Error(`TMS ${path}: ${res?.status ?? "no answer"}`);
    await new Promise((r) => setTimeout(r, res?.status === 429 ? 5000 : 400 * (i + 1)));
  }
}
async function hook(path: string, body: object): Promise<any> {
  const res = await realFetch(`${base}/api/eval/conversations${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`hook answered ${res.status}: ${await res.text()}`);
  return res.json();
}

let bad = 0, total = 0, slowest = 0;
async function play(c: Case, key: string): Promise<void> {
  total++;
  const lines: string[] = [];
  try {
    const { awb } = await tms<{ awb: string }>("/v1/sandbox/ndr", key, { reason_code: c.reason, language: c.lang, customer_name: "Asha Rao" });
    const chat = await hook("", { awb, tms_api_key: key });
    lines.push(...chat.messages.map((m: { text: string }) => `  agent: ${m.text}`));
    const replies: string[][] = [];
    for (const text of c.say) {
      const t0 = Date.now();
      const { messages } = await hook(`/${chat.conversation_id}/messages`, { text });
      slowest = Math.max(slowest, Date.now() - t0);
      replies.push(messages.map((m: { text: string }) => m.text));
      lines.push(`  customer: ${text}`, ...replies.at(-1)!.map((m) => `  agent: ${m}`));
    }
    const state = await tms<Tms>(`/v1/shipments/${awb}`, key);
    const bookings = state.timeline.filter((e) => /REATTEMPT/i.test(e.event)).length;
    const ok = c.ok(state, replies) && bookings === (state.next_attempt ? 1 : 0);
    console.log(`${ok ? "ok  " : "FAIL"} ${c.name}${!ok ? ` (${bookings} bookings in the TMS timeline)` : ""}`);
    if (!ok) {
      bad++;
      console.log(lines.join("\n"), "\n  tms:", JSON.stringify(state));
    }
  } catch (err) {
    bad++;
    console.log(`FAIL ${c.name}: ${err instanceof Error ? err.message : err}\n${lines.join("\n")}`);
  }
}
const relevant = groups.map((g) => g.filter((c) => {
  // "tomorrow" and "the day after" cannot be booked when they fall on a Sunday.
  const text = c.say.join(" ");
  return !(isSunday(day(1)) && /tomorrow|நாளை/.test(text)) && !(isSunday(day(2)) && /parso/.test(text));
}));
await Promise.all(relevant.map(async (g) => {
  const { api_key } = await tms<{ api_key: string }>("/v1/sandbox/tenants", null, { name: "hook-check" });
  for (const c of g) await play(c, api_key);
}));
console.log(`${total - bad} of ${total} right in the TMS. Slowest reply ${(slowest / 1000).toFixed(1)} s.${target ? "" : ` ${lost} write responses were lost on purpose.`}`);
await stop();
process.exit(bad ? 1 : 0);
