import { test } from "node:test";
import assert from "node:assert/strict";
import { ALL_TEMPLATES } from "../src/agent/replies.ts";
import { maskDeep, maskForLlm } from "../src/agent/mask.ts";
import { isOptOut } from "../src/agent/rules.ts";
import { Gemini, toUnderstanding } from "../src/agent/llm.ts";
import { HOUR, world } from "./helpers.ts";

const BOOKED = "REATTEMPT_SCHEDULED";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --- never double-book -------------------------------------------------------------------

test("a lost response, a dropped connection and 500s still give exactly one booking", async () => {
  for (const faults of [{ loseResponse: 1 }, { dropConnection: 2 }, { failBefore: 3 }, { loseResponse: 6 }]) {
    const w = await world();
    const chat = await w.open();
    await chat.say("tomorrow evening");
    w.tms.faults = { ...faults };
    const [reply] = await chat.say("yes");
    assert.match(reply!, /booked for tomorrow/, JSON.stringify(faults));
    assert.equal(w.tms.count(chat.awb, BOOKED), 1, JSON.stringify(faults));
  }
});

test("double tap and repeated yes book once", async () => {
  const w = await world();
  const chat = await w.open();
  await chat.say("tomorrow evening");
  await Promise.all([chat.say("yes"), chat.say("yes"), chat.say("yes")]);
  await chat.say("yes");
  assert.equal(w.tms.count(chat.awb, BOOKED), 1);
});

test("two chats for the same shipment cannot book it twice", async () => {
  const w = await world();
  const chat = await w.open();
  const second = await w.service.startForAwb(w.account, chat.awb, "eval");
  await chat.say("tomorrow evening");
  await w.service.customerSays(second.id, "tomorrow morning");
  await Promise.all([chat.say("yes"), w.service.customerSays(second.id, "yes")]);
  assert.equal(w.tms.count(chat.awb, BOOKED), 1);
});

test("a change after booking goes to the desk and does not book again", async () => {
  const w = await world();
  const chat = await w.open();
  await chat.say("tomorrow evening", "yes");
  const [reply] = await chat.say("actually make it day after tomorrow morning");
  assert.match(reply!, /already booked for tomorrow/);
  assert.equal(w.tms.count(chat.awb, BOOKED), 1);
  const { c } = await w.service.load(chat.id);
  assert.match(c.desk_reason, /2026-12-24 morning/);
});

test("a booking made by someone else is respected", async () => {
  const w = await world();
  const chat = await w.open();
  await chat.say("tomorrow evening");
  w.tms.handle("POST", `/v1/shipments/${chat.awb}/reattempt`, "desk-key", { date: "2026-12-24", slot: "morning" });
  const [reply] = await chat.say("yes");
  assert.match(reply!, /already booked for day after tomorrow .* morning/);
  assert.equal(w.tms.count(chat.awb, BOOKED), 1);
});

test("while the TMS is down we say so, then finish with the same key and tell the customer", async () => {
  const w = await world();
  const chat = await w.open();
  await chat.say("tomorrow evening");
  w.tms.faults.failBefore = 1000;
  const [reply] = await chat.say("yes");
  assert.match(reply!, /system is slow/);
  assert.doesNotMatch(reply!, /booked/);
  await chat.say("yes?");
  w.tms.faults.failBefore = 0;
  const { shipment } = await w.service.load(chat.id);
  await w.service.retryPending(shipment.id);
  assert.equal(w.tms.count(chat.awb, BOOKED), 1);
  const last = (await w.db.query("select body from messages where conversation_id=$1 order by id desc limit 1", [chat.id]))[0]!;
  assert.match(last.body, /booked for tomorrow/);
  w.service.stop();
});

test("after a crash mid-write, a new process finishes the same write once", async () => {
  const w = await world();
  const chat = await w.open();
  await chat.say("tomorrow evening");
  w.tms.faults.loseResponse = 1;
  await chat.say("yes");
  // Pretend we died after sending but before recording the answer.
  await w.db.query("update writebacks set status='pending', response=null where conversation_id=$1", [chat.id]);
  const { shipment } = await w.service.load(chat.id);
  await w.service.retryPending(shipment.id);
  assert.equal(w.tms.count(chat.awb, BOOKED), 1);
  assert.equal((await w.db.query("select status from writebacks where conversation_id=$1", [chat.id]))[0]!.status, "succeeded");
});

test("no courier is sent when the new address is refused", async () => {
  const w = await world();
  const chat = await w.open({ reason_code: "ADDRESS_ISSUE", courier_remark: "Pincode mismatch" });
  await chat.say("House 14, MG Road, near City Mall, 560038. come tomorrow evening");
  const real = w.tms.handle.bind(w.tms);
  w.tms.handle = (m, url, k, b) => (url.endsWith("/address") ? { status: 422, body: { error: { code: "NOT_SERVICEABLE", message: "" } } } : real(m, url, k, b));
  const [reply] = await chat.say("yes");
  assert.match(reply!, /do not deliver to pincode 560038/);
  assert.equal(w.tms.count(chat.awb, BOOKED), 0);
});

test("the desk is held to the same rule; only an explicit replace books again", async () => {
  const w = await world();
  const chat = await w.open();
  await chat.say("tomorrow evening", "yes");
  const intent = { kind: "reattempt" as const, payload: { date: "2026-12-24", slot: "morning" as const } };
  await assert.rejects(w.service.humanWrite(chat.id, "Desk", intent), /already booked/);
  assert.equal(w.tms.count(chat.awb, BOOKED), 1);
  assert.equal((await w.service.humanWrite(chat.id, "Lead", intent, { replace: true })).status, "succeeded");
  assert.deepEqual(w.tms.state(chat.awb).next_attempt, { date: "2026-12-24", slot: "morning" });
});

// --- STOP ----------------------------------------------------------------------------------

test("STOP in many forms, and things that only look like it", () => {
  for (const t of ["STOP", "stop", "Stop.", " STOP!! ", "please stop", "stop messaging me", "don't message me again", "unsubscribe",
    "stop bhejna band karo", "message mat karo", "msg band karo", "मैसेज मत भेजो", "संदेश बंद करो", "மெசேஜ் அனுப்ப வேண்டாம்", "do not contact me",
    "mujhe aage se koi message nahi chahiye", "आगे से मुझसे संपर्क मत करना", "இனிமேல் என்னை தொடர்பு கொள்ள வேண்டாம்"]) {
    assert.ok(isOptOut(t), t);
  }
  for (const t of ["stop wasting my time", "near bus stop, sector 12", "Pagal ho kya, baar baar message kyun", "the courier did not stop at my house",
    "परेशान मत करो", "don't come tomorrow", "call me before delivery", "call nahi chahiye, message pe baat karo", "mujhe parcel nahi chahiye"]) {
    assert.ok(!isOptOut(t), t);
  }
});

test("after STOP: one confirmation, then nothing from anyone, on any shipment", async () => {
  const w = await world();
  const phone = "9876501234";
  const customer = { name: "Asha Rao", phone, preferred_language: "en" };
  const chat = await w.open({ customer });
  assert.equal((await chat.say("STOP")).length, 1);
  assert.equal(w.tms.state(chat.awb).opted_out, true);
  assert.deepEqual(await chat.say("hello?", "STOP", "actually deliver tomorrow evening"), []);
  w.clock.at += 48 * HOUR;
  await w.service.tick();
  assert.equal((await w.db.query("select count(*)::int n from messages where conversation_id=$1 and role<>'customer'", [chat.id]))[0]!.n, 2);
  await w.service.takeOver(chat.id, "Desk");
  await assert.rejects(w.service.humanSays(chat.id, "Desk", "hi"), /opted out/);
  assert.deepEqual((await w.open({ customer })).first, [], "their next parcel does not message them either");
});

test("STOP in one chat also silences that person's other open chats", async () => {
  const w = await world();
  const customer = { name: "Asha Rao", phone: "9876505678", preferred_language: "en" };
  const a = await w.open({ customer }), b = await w.open({ customer }), other = await w.open();
  await b.say("maybe");
  const sent = async (id: string) => (await w.db.query("select count(*)::int n from messages where conversation_id=$1 and role<>'customer'", [id]))[0]!.n;
  const before = await sent(b.id);
  await a.say("STOP");
  w.clock.at += 3 * HOUR;
  await w.service.tick();
  w.clock.at += 3 * HOUR;
  await w.service.tick();
  assert.deepEqual(await b.say("tomorrow evening"), []);
  assert.equal(await sent(b.id), before, "no reminder and no reply in the second chat");
  await w.service.takeOver(b.id, "Desk");
  await assert.rejects(w.service.humanSays(b.id, "Desk", "hi"), /opted out/);
  assert.equal(await sent(other.id), 2, "other customers still get their reminder");
});

test("STOP is honoured by us even while the TMS is down", async () => {
  const w = await world();
  const chat = await w.open();
  w.tms.faults.failBefore = 1000;
  assert.match((await chat.say("STOP"))[0]!, /opted out/);
  assert.deepEqual(await chat.say("are you there"), []);
  w.tms.faults.failBefore = 0;
  const { shipment } = await w.service.load(chat.id);
  await w.service.retryPending(shipment.id);
  assert.equal(w.tms.state(chat.awb).opted_out, true);
  w.service.stop();
});

test("sandbox test NDRs share a phone, so one STOP must not silence the next one", async () => {
  const w = await world();
  const customer = { name: "Test", phone: "9000012345", preferred_language: "en" };
  const a = await w.open({ ndr_id: "NDRSAAAA0001", awb: "DLVSAAAA0001", customer });
  await a.say("STOP");
  assert.equal((await w.open({ ndr_id: "NDRSBBBB0002", awb: "DLVSBBBB0002", customer })).first.length, 1);
});

// --- no false promises -----------------------------------------------------------------------

test("no template can be read as promising money", () => {
  const money = /discount|refund|cashback|free|छूट|रिफंड|தள்ளுபடி|ரீஃபண்ட்/i;
  const refusing = /cannot|nahi de sakta|नहीं दे सकता|தர முடியாது/i;
  const hits = ALL_TEMPLATES.filter((t) => money.test(t));
  assert.ok(hits.length >= 4);
  for (const t of hits) assert.match(t, refusing);
});

// --- privacy ---------------------------------------------------------------------------------

const PII = { name: "Nandini Testwala", phone: "9000012345", awb: "DLVA722100000", address: { line1: "27, Rose Garden", landmark: null, pincode: "400013" } };

test("nothing personal survives masking", () => {
  const masked = maskForLlm("Hi I am Nandini, call 90000 12345 or nandini@okaxis about DLVA722100000, pin 400013", PII)!;
  for (const leak of ["Nandini", "90000", "12345", "okaxis", "DLVA", "400013"]) assert.ok(!masked.includes(leak), `${leak} in ${masked}`);
  assert.doesNotMatch(maskForLlm("मेरा नंबर ९००००१२३४५ है", PII)!, /9000|९०००/);
});

test("text that still describes a place is never sent", () => {
  for (const t of ["yellow house behind the temple in gali number 4", "third floor above the medical shop near the school", "मकान गली के आखिर में है"]) {
    const out = maskForLlm(t, PII);
    assert.ok(out === null || !/house|gali|floor|मकान|गली/i.test(out), String(out));
  }
});

test("the LLM request holds only masked text, and its cost is recorded", async () => {
  const bodies: string[] = [];
  const llm = new Gemini({
    apiKey: "k", model: "m", usdPerMInput: 0.3, usdPerMOutput: 2.5, inrPerUsd: 90,
    fetch: async (_url, init) => {
      bodies.push(String(init!.body));
      return Response.json({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ intents: ["schedule"], day: "tomorrow", slot: "evening", hour: null, language: "en" }) }] } }],
        usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 100 },
      });
    },
  });
  const w = await world({ llm });
  const chat = await w.open({ customer: { name: "Nandini Testwala", phone: "9000012345", preferred_language: "en" } });
  const [reply] = await chat.say("My cousin Nandini Testwala on 9000012345 reckons sundown tomorrow would be grand");
  assert.match(reply!, /tomorrow .* evening/);
  assert.equal(bodies.length, 1);
  for (const leak of ["Nandini", "Testwala", "9000012345", "Rose Garden", "400013", chat.awb]) assert.ok(!bodies[0]!.includes(leak), leak);
  const { c } = await w.service.load(chat.id);
  assert.ok(Math.abs(Number(c.llm_cost_inr) - 0.0495) < 1e-6);
});

test("if the LLM is down or talks nonsense, rules carry on", async () => {
  for (const fetch of [async () => new Response("no", { status: 503 }), async () => Response.json({ candidates: [{ content: { parts: [{ text: "not json" }] } }] })]) {
    const w = await world({ llm: new Gemini({ apiKey: "k", model: "m", usdPerMInput: 0, usdPerMOutput: 0, inrPerUsd: 90, fetch: fetch as typeof globalThis.fetch }) });
    const chat = await w.open();
    await chat.say("gonna be around tomorrow evening innit", "yes");
    assert.equal(w.tms.count(chat.awb, BOOKED), 1);
  }
});

test("a busy or slow Gemini gets one more try within the time budget, a bad request does not", async () => {
  const ok = () => Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ intents: ["schedule"], day: "tomorrow", slot: null, hour: null, language: "en" }) }] } }] });
  const hang = (_url: unknown, init?: RequestInit) => new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));
  const run = async (answers: ((url: unknown, init?: RequestInit) => Promise<Response> | Response)[], o: { timeoutMs?: number; budgetMs?: number } = {}) => {
    let calls = 0;
    const llm = new Gemini({
      apiKey: "k", model: "m", usdPerMInput: 0, usdPerMOutput: 0, inrPerUsd: 90, ...o,
      fetch: (async (url: unknown, init?: RequestInit) => answers[Math.min(calls++, answers.length - 1)]!(url, init)) as typeof fetch,
    });
    const { u, usage } = await llm.label([{ from: "customer", text: "x" }], "");
    return { calls, wants: u?.wants ?? null, ok: usage!.ok, error: usage!.error };
  };
  const busy = () => new Response("high demand", { status: 503 });
  assert.deepEqual(await run([busy, ok]), { calls: 2, wants: true, ok: true, error: "answered on try 2, after HTTP 503" });
  assert.deepEqual(await run([busy]), { calls: 2, wants: null, ok: false, error: "HTTP 503, then HTTP 503" });
  assert.deepEqual(await run([() => new Response("bad", { status: 400 })]), { calls: 1, wants: null, ok: false, error: "HTTP 400" });
  assert.deepEqual(await run([() => new Response("slow down", { status: 429 })]), { calls: 1, wants: null, ok: false, error: "HTTP 429" });
  assert.deepEqual(await run([hang, ok], { timeoutMs: 30, budgetMs: 3_000 }), { calls: 2, wants: true, ok: true, error: "answered on try 2, after TimeoutError" });
  // Not enough time left for a second try: the rules answer instead of keeping the customer waiting.
  assert.deepEqual(await run([hang, ok], { timeoutMs: 30, budgetMs: 1_000 }), { calls: 1, wants: null, ok: false, error: "TimeoutError" });

  // With a fallback, the second try goes to the other model and is priced as that model.
  const urls: string[] = [];
  const llm = new Gemini({
    apiKey: "k", model: "main", usdPerMInput: 1, usdPerMOutput: 1, inrPerUsd: 100, fallback: { model: "spare", usdPerMInput: 2, usdPerMOutput: 2 },
    fetch: (async (url: unknown) => {
      urls.push(String(url));
      if (urls.length === 1) return busy();
      const r = (await ok().json()) as object;
      return Response.json({ ...r, usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 0 } });
    }) as typeof fetch,
  });
  const { u, usage } = await llm.label([{ from: "customer", text: "x" }], "");
  assert.deepEqual(urls.map((x) => x.match(/models\/(\w+):/)?.[1]), ["main", "spare"]);
  assert.equal(u?.wants, true);
  assert.deepEqual([usage!.model, usage!.error, usage!.costInr], ["spare", "answered on try 2, after main HTTP 503", 0.2]);
});

test("model output is treated as untrusted", () => {
  const u = toUnderstanding({ intents: ["schedule", "DROP TABLE"], day: "someday", slot: "midnight", hour: 99, language: "fr" });
  assert.deepEqual([u.wants, u.day, u.slot, u.lang], [true, null, null, null]);
  assert.equal(toUnderstanding("rubbish").wants, false);
});

test("logs are masked, including inside errors", () => {
  const out = JSON.stringify(maskDeep({ phone: "9000012345", note: "call 9000012345", err: new Error("bad pin 400013 for a@b.com"), tms_api_key: "secret-value" }));
  for (const leak of ["9000012345", "400013", "a@b.com", "secret-value"]) assert.ok(!out.includes(leak), out);
});

// --- reminder and handover -------------------------------------------------------------------

test("silence gets one reminder, then the desk, then nothing", async () => {
  const w = await world({ config: { reminderMinutes: 60, handoffMinutes: 60 } });
  const chat = await w.open();
  const agentMessages = async () => (await w.db.query("select count(*)::int n from messages where conversation_id=$1 and role='agent'", [chat.id]))[0]!.n;
  w.clock.at += 0.9 * HOUR;
  await w.service.tick();
  assert.equal(await agentMessages(), 1);
  for (let i = 0; i < 6; i++) {
    w.clock.at += HOUR;
    await w.service.tick();
  }
  assert.equal(await agentMessages(), 2);
  assert.match((await w.service.load(chat.id)).c.desk_reason, /No reply/);
});

test("while a person has the chat, the agent stays quiet, but STOP still works", async () => {
  const w = await world();
  const chat = await w.open();
  await w.service.takeOver(chat.id, "Fatima");
  assert.deepEqual(await chat.say("tomorrow evening", "yes"), []);
  assert.equal(w.tms.count(chat.awb, BOOKED), 0);
  await w.service.humanSays(chat.id, "Fatima", "Hello, this is Fatima");
  assert.equal((await chat.say("STOP")).length, 1);
  assert.equal(w.tms.state(chat.awb).opted_out, true);
});

test("brand rules: a brand can switch actions and languages off", async () => {
  const w = await world();
  const brand = `Brand ${Math.random()}`;
  await w.service.saveBrand(brand, { tone: "warm", allowed: ["reattempt", "address"], languages: ["en"] }, "lead");
  const chat = await w.open({ brand, reason_code: "COD_NOT_READY" });
  assert.match(chat.first[0]!, /👋/);
  assert.match((await chat.say("UPI link bhej do"))[0]!, /passed this to our support team/);
  assert.equal(w.tms.state(chat.awb).payment_mode, "COD");
});

test("outreach respects contact hours and age, and never opens a second chat", async () => {
  const w = await world({ config: { autoOutreach: true, contactHours: [8, 21], outreachMaxAgeHours: 24 } });
  const at = (h: number) => new Date(w.clock.at - h * HOUR).toISOString();
  const fresh = await w.service.saveNdr(w.account, w.tms.add({ attempted_at: at(1) }));
  const old = await w.service.saveNdr(w.account, w.tms.add({ attempted_at: at(30) }));
  assert.equal(await w.service.outreach(old.shipment), false);
  assert.deepEqual((await Promise.all([w.service.outreach(fresh.shipment), w.service.outreach(fresh.shipment)])).sort(), [false, true]);
  const night = await world({ at: w.clock.at + 13 * HOUR, config: { autoOutreach: true, contactHours: [8, 21] } });
  const late = await night.service.saveNdr(night.account, night.tms.add());
  assert.equal(await night.service.outreach(late.shipment), false);
  await sleep(0);
});
