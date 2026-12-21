import { test } from "node:test";
import assert from "node:assert/strict";
import { TmsClient, TmsRejected, TmsUnavailable } from "../src/tms/client.ts";
import { RateLimiter } from "../src/tms/limiter.ts";
import { FakeTms } from "./fake-tms.ts";

const client = (tms: FakeTms, sleeps: number[] = []) =>
  new TmsClient({
    baseUrl: "http://tms.test", apiKey: "k", fetch: tms.fetch,
    limiter: new RateLimiter(10_000), sleep: async (ms) => void sleeps.push(ms),
  });
const tomorrow = (tms: FakeTms) => {
  const d = new Date(Date.parse(tms.today()) + 86_400_000);
  return (d.getUTCDay() === 0 ? new Date(d.getTime() + 86_400_000) : d).toISOString().slice(0, 10);
};

test("retries 5xx with growing, jittered waits", async () => {
  const tms = new FakeTms();
  const { awb } = tms.add();
  tms.faults.failBefore = 3;
  const sleeps: number[] = [];
  assert.equal((await client(tms, sleeps).getShipment(awb)).awb, awb);
  assert.equal(sleeps.length, 3);
  assert.ok(sleeps[2]! > sleeps[0]!);
});

test("a write whose response was lost is retried with the same key and applied once", async () => {
  for (const fault of ["loseResponse", "dropConnection"] as const) {
    const tms = new FakeTms();
    const { awb } = tms.add();
    tms.faults[fault] = 1;
    const r = await client(tms).write("reattempt", awb, { date: tomorrow(tms), slot: "evening" }, "key-1");
    assert.equal(r.status, "REATTEMPT_SCHEDULED");
    assert.equal(tms.count(awb, "REATTEMPT_SCHEDULED"), 1);
    assert.deepEqual(new Set(tms.calls.map((c) => c.key)), new Set(["key-1"]));
  }
});

test("never retries a rejection", async () => {
  const tms = new FakeTms();
  const { awb } = tms.add();
  await assert.rejects(client(tms).write("reattempt", awb, { date: "2020-01-01", slot: "evening" }, "k"),
    (e: unknown) => e instanceof TmsRejected && e.code === "BAD_DATE");
  assert.equal(tms.calls.length, 1);
});

test("gives up with TmsUnavailable, which does not claim the write failed", async () => {
  const tms = new FakeTms();
  const { awb } = tms.add();
  tms.faults.failBefore = 99;
  await assert.rejects(client(tms).getShipment(awb), TmsUnavailable);
  assert.equal(tms.calls.length, 6);
});

test("waits for Retry-After on 429 and pauses the whole key", async () => {
  const tms = new FakeTms();
  const { awb } = tms.add();
  tms.rateLimit = 0;
  tms.retryAfter = 7;
  let clock = 0;
  const limiter = new RateLimiter(1000, { now: () => clock, sleep: async (ms) => void (clock += ms) });
  const c = new TmsClient({ baseUrl: "http://t", apiKey: "k", fetch: tms.fetch, limiter, sleep: async () => {} });
  await c.getShipment(awb);
  assert.ok(clock >= 7000, `waited ${clock}ms`);
});

test("walks every page once", async () => {
  const tms = new FakeTms();
  for (let i = 0; i < 120; i++) tms.add();
  const seen = new Set<string>();
  for await (const page of client(tms).allNdrs()) for (const e of page) seen.add(e.ndr_id);
  assert.equal(seen.size, 120);
  assert.equal(tms.calls.length, 3);
});

test("limiter stays under the cap and keeps room for customers during a sync", async () => {
  let clock = 0;
  const l = new RateLimiter(30, { now: () => clock, sleep: async (ms) => void (clock += ms) });
  for (let i = 0; i < 18; i++) await l.acquire("background");
  assert.equal(clock, 0);
  await l.acquire("interactive");
  assert.equal(clock, 0, "a customer call goes straight through");
  await l.acquire("background");
  assert.ok(clock >= 60_000, "the sync has to wait for the window");
});

test("malformed pincodes are refused without spending a request", async () => {
  const tms = new FakeTms();
  assert.deepEqual(await client(tms).checkPincode("40002"), { valid: false, serviceable: false });
  assert.equal(tms.calls.length, 0);
});
