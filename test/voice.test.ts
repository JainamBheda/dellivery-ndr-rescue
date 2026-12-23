import assert from "node:assert/strict";
import { test } from "node:test";
import { buildServer } from "../src/server.ts";
import { RateLimiter } from "../src/tms/limiter.ts";
import { HOUR, world, type World } from "./helpers.ts";

const events = async (w: World, id: string) => (await w.db.query("select type from events where conversation_id=$1 order by at, id", [id])).map((e) => e.type);
const silent = async (w: World, hours: number) => {
  for (let i = 0; i < hours; i++) {
    w.clock.at += HOUR;
    await w.service.tick();
  }
};
const ringing = async (over = {}) => {
  const w = await world({ config: { reminderMinutes: 60, handoffMinutes: 60, voiceCalls: true } });
  const chat = await w.open(over);
  await silent(w, 2);
  assert.equal((await w.service.load(chat.id)).c.call_status, "ringing");
  return { w, chat };
};

test("no reply to the reminder: one voice call, then the desk, then nothing", async () => {
  const { w, chat } = await ringing();
  assert.equal((await w.service.load(chat.id)).c.desk_reason, null, "the desk waits for the call");
  w.clock.at += 60_000;
  await w.service.tick();
  const { c } = await w.service.load(chat.id);
  assert.equal(c.call_status, "missed");
  assert.match(c.desk_reason, /one reminder and one voice call/);
  await silent(w, 5);
  assert.equal((await events(w, chat.id)).filter((t) => t === "call_placed").length, 1);
});

test("an answered call books through the same guarded path as chat", async () => {
  const { w, chat } = await ringing();
  await w.service.answerCall(chat.id);
  await chat.say("tomorrow evening", "yes");
  assert.deepEqual(w.tms.state(chat.awb).next_attempt, { date: "2026-12-23", slot: "evening" });
  await w.service.endCall(chat.id);
  const { c } = await w.service.load(chat.id);
  assert.equal(c.outcome, "reattempt");
  assert.equal(c.desk_reason, null);
  const spoken = await w.db.query("select role from messages where conversation_id=$1 and via='voice'", [chat.id]);
  assert.equal(spoken.length, 5, "greeting, two customer lines and two replies are on the record as a call");
  await assert.rejects(w.service.answerCall(chat.id), /ended/);
});

test("STOP on a call opts the customer out, and an opted-out customer is never called", async () => {
  const { w, chat } = await ringing();
  await w.service.answerCall(chat.id);
  await chat.say("STOP");
  assert.equal(w.tms.state(chat.awb).opted_out, true);
  await silent(w, 5);
  assert.equal((await events(w, chat.id)).filter((t) => t === "call_placed").length, 1);

  const quiet = await world({ config: { voiceCalls: true } });
  const other = await quiet.open();
  await other.say("STOP");
  await silent(quiet, 5);
  assert.ok(!(await events(quiet, other.id)).includes("call_placed"));
});

test("typing while it rings stops the call; declining goes to the desk; the desk taking over ends it", async () => {
  const a = await ringing();
  await a.chat.say("tomorrow evening");
  assert.equal((await a.w.service.load(a.chat.id)).c.call_status, "ended");
  const b = await ringing();
  await b.w.service.endCall(b.chat.id);
  assert.match((await b.w.service.load(b.chat.id)).c.desk_reason, /Declined/);
  const c = await ringing();
  await c.w.service.takeOver(c.chat.id, "Fatima");
  assert.equal((await c.w.service.load(c.chat.id)).c.call_status, "ended");
  await assert.rejects(c.w.service.answerCall(c.chat.id), /ended/);
});

test("no calls outside contact hours, or when switched off", async () => {
  for (const config of [{ voiceCalls: true, contactHours: [8, 11] as [number, number] }, { voiceCalls: false }]) {
    const w = await world({ config: { reminderMinutes: 60, handoffMinutes: 60, ...config } });
    const chat = await w.open();
    await silent(w, 3);
    assert.ok(!(await events(w, chat.id)).includes("call_placed"));
    assert.match((await w.service.load(chat.id)).c.desk_reason, /No reply after one reminder$/);
  }
});

test("a mid-chat call repeats the open question instead of starting over", async () => {
  const w = await world({ config: { voiceCalls: true } });
  const chat = await w.open();
  const [question] = await chat.say("tomorrow evening");
  await silent(w, 2);
  await w.service.answerCall(chat.id);
  const last = (await w.db.query("select body from messages where conversation_id=$1 order by id desc limit 1", [chat.id]))[0]!.body;
  assert.ok(last.includes(question!), last);
});

test("only demo chats can be made to ring from the page, and an address is never asked for by voice", async () => {
  const w = await world({ config: { voiceCalls: true } });
  const app = await buildServer(w.service, null);
  const call = (id: string, action: string) => app.inject({ method: "POST", url: `/api/chat/${id}/call`, payload: { action } });
  const real = await w.open();
  assert.equal((await call(real.id, "demo")).statusCode, 404);
  assert.equal((await call(real.id, "answer")).statusCode, 400, "nobody called");

  const ndr = w.tms.add({ reason_code: "ADDRESS_ISSUE", courier_remark: "House number missing" });
  const demo = await w.service.startForAwb(w.account, ndr.awb, "simulator");
  assert.equal((await call(demo.id, "demo")).json().call, "ringing");
  const on = (await call(demo.id, "answer")).json();
  assert.equal(on.call, "active");
  assert.equal(on.addressOpen, true);
  assert.equal((await call(demo.id, "end")).json().call, "ended");
  assert.equal((await call(demo.id, "nonsense")).statusCode, 400);
  await app.close();
});

test("a background sync slows down while customers are chatting", async () => {
  let at = 0;
  const l = new RateLimiter(30, { now: () => at, sleep: async (ms) => void (at += ms) });
  await l.acquire("interactive");
  for (let i = 0; i < 5; i++) await l.acquire("background");
  assert.equal(at, 0);
  await l.acquire("background");
  assert.ok(at >= 60_000, "the sixth waits, so 24 requests stay free for customers");
});
