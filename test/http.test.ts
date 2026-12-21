import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { Poller, findAwb } from "../src/poller.ts";
import { buildServer, webhookToken } from "../src/server.ts";
import { TUESDAY, world, type World } from "./helpers.ts";

let w: World;
let app: FastifyInstance;
let poller: Poller;
before(async () => {
  w = await world({ config: { evalApi: true, opsUsers: [
    { email: "lead@x.test", password: "lead-pass", name: "Lead", role: "lead" },
    { email: "desk@x.test", password: "desk-pass", name: "Desk", role: "desk" },
  ] } });
  poller = new Poller(w.service);
  app = await buildServer(w.service, poller);
});
after(() => app.close());

const post = (url: string, payload: object = {}, cookie = "") => app.inject({ method: "POST", url, payload, headers: { cookie } });
const get = (url: string, cookie = "") => app.inject({ url, headers: { cookie } });
const signIn = async (who: "lead" | "desk") => {
  const r = await post("/api/login", { email: `${who}@x.test`, password: `${who}-pass` });
  assert.equal(r.statusCode, 200);
  return String(r.headers["set-cookie"]).split(";")[0]!;
};

test("test hooks: exact paths, exact shapes, and the TMS is updated before the reply", async () => {
  const ndr = w.tms.add();
  const start = await post("/api/eval/conversations", { awb: ndr.awb, tms_api_key: "their-key" });
  assert.equal(start.statusCode, 200);
  const s = start.json();
  assert.deepEqual(Object.keys(s).sort(), ["conversation_id", "messages"]);
  assert.deepEqual(Object.keys(s.messages[0]), ["text"]);
  const url = `/api/eval/conversations/${s.conversation_id}/messages`;
  const ask = await post(url, { text: "tomorrow evening" });
  assert.deepEqual(Object.keys(ask.json()), ["messages"]);
  assert.equal(w.tms.state(ndr.awb).next_attempt, null);
  assert.equal((await post(url, { text: "yes" })).statusCode, 200);
  assert.deepEqual(w.tms.state(ndr.awb).next_attempt, { date: "2026-12-23", slot: "evening" });
});

test("test hooks: bad input is a clear 4xx, never a 500", async () => {
  assert.equal((await post("/api/eval/conversations", {})).statusCode, 400);
  assert.equal((await post("/api/eval/conversations", { awb: "NOPE1234", tms_api_key: "k" })).statusCode, 404);
  assert.equal((await post("/api/eval/conversations/nope/messages", { text: "hi" })).statusCode, 404);
  assert.equal((await post("/api/eval/conversations/00000000-0000-4000-8000-000000000000/messages", { text: "hi" })).statusCode, 404);
  assert.equal((await app.inject({ method: "POST", url: "/api/eval/conversations", payload: "{bad", headers: { "content-type": "application/json" } })).statusCode, 400);
});

test("test hooks disappear when the flag is off", async () => {
  const off = await world({ config: { evalApi: false } });
  const a = await buildServer(off.service, null);
  assert.equal((await a.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb: "X", tms_api_key: "k" } })).statusCode, 404);
  await a.close();
});

test("every console route needs a session, and a forged cookie is not one", async () => {
  const routes = [["GET", "/api/me"], ["GET", "/api/ops/conversations"], ["GET", "/api/ops/uncontacted"], ["GET", "/api/ops/metrics"], ["GET", "/api/ops/status"],
    ["GET", "/api/ops/brands"], ["GET", "/api/ops/stream"], ["GET", "/api/ops/conversations/x"], ["GET", "/api/ops/conversations/x/tms"], ["POST", "/api/ops/shipments/1/start"],
    ["POST", "/api/ops/conversations/x/reveal-phone"], ["POST", "/api/ops/conversations/x/takeover"], ["POST", "/api/ops/conversations/x/handback"],
    ["POST", "/api/ops/conversations/x/messages"], ["POST", "/api/ops/conversations/x/actions"], ["PUT", "/api/ops/brands/x"]] as const;
  const forged = `ops=${Buffer.from(JSON.stringify({ role: "lead", exp: 9e12 })).toString("base64url")}.AAAA`;
  for (const [method, url] of routes) for (const cookie of ["", forged]) {
    const r = await app.inject({ method, url, headers: { cookie }, ...(method !== "GET" && { payload: { text: "x", kind: "rto" } }) });
    assert.equal(r.statusCode, 401, `${method} ${url}`);
  }
  assert.equal((await post("/api/login", { email: "lead@x.test", password: "wrong" })).statusCode, 401);
  assert.equal((await post("/api/login", { email: "nobody@x.test", password: "" })).statusCode, 401);
});

test("desk flow: list, open, take over, write, act, hand back; a second booking needs a lead", async () => {
  const desk = await signIn("desk"), lead = await signIn("lead");
  const chat = await w.open({ customer: { name: "Zed Q", phone: "9876543210", preferred_language: "en" } });
  const list = (await get("/api/ops/conversations?source=eval&q=zed", desk)).json();
  assert.equal(list.total, 1);
  assert.equal(list.rows[0].awb, chat.awb);
  assert.equal(list.counts.waiting, 1);
  const url = `/api/ops/conversations/${chat.id}`;
  const detail = await get(url, desk);
  assert.ok(!detail.body.includes("9876543210"), "phone is masked until asked for");
  assert.ok(!detail.body.includes("person_hash"));
  assert.equal((await post(`${url}/reveal-phone`, {}, desk)).json().phone, "9876543210");

  assert.equal((await post(`${url}/takeover`, {}, desk)).statusCode, 200);
  assert.deepEqual(await chat.say("hello?"), [], "the agent stays quiet while a person has the chat");
  assert.equal((await post(`${url}/messages`, { text: "Hi, this is the desk" }, desk)).statusCode, 200);
  assert.equal((await post(`${url}/actions`, { kind: "reattempt", date: "2026-12-24", slot: "morning" }, desk)).json().status, "succeeded");
  const again = { kind: "reattempt", date: "2026-12-25", slot: "evening" };
  const refused = await post(`${url}/actions`, again, desk);
  assert.ok(refused.statusCode === 400 || refused.json().status !== "succeeded", refused.body);
  assert.equal((await post(`${url}/actions`, { ...again, replace: true }, desk)).statusCode, 403);
  assert.deepEqual(w.tms.state(chat.awb).next_attempt, { date: "2026-12-24", slot: "morning" });
  assert.equal((await post(`${url}/actions`, { ...again, replace: true }, lead)).json().status, "succeeded");
  assert.deepEqual(w.tms.state(chat.awb).next_attempt, { date: "2026-12-25", slot: "evening" });
  assert.equal((await post(`${url}/handback`, {}, desk)).statusCode, 200);

  const types = (await get(url, desk)).json().events.map((e: { type: string }) => e.type);
  for (const t of ["phone_viewed", "human_took_over", "reattempt_scheduled", "handed_back_to_agent"]) assert.ok(types.includes(t), t);
  assert.equal((await post(`${url}/actions`, { kind: "drop tables" }, desk)).statusCode, 400);
});

test("metrics count each failed delivery once and never mix in test chats", async () => {
  const lead = await signIn("lead");
  const before = (await get("/api/ops/metrics?source=eval", lead)).json();
  const live = (await get("/api/ops/metrics", lead)).json();
  const a = await w.open();
  await a.say("tomorrow morning", "yes");
  // The same customer opens a second, empty chat an hour later. The rescue must still count.
  w.clock.at += 3_600_000;
  await w.service.startForAwb(w.account, a.awb, "eval");
  const now = (await get("/api/ops/metrics?source=eval", lead)).json();
  assert.equal(now.contacted, before.contacted + 1);
  assert.equal(now.rescued, before.rescued + 1);
  assert.equal((await get("/api/ops/metrics", lead)).json().contacted, live.contacted, "test chats stay out of the live numbers");
});

test("only a lead can change brand rules, and they take effect", async () => {
  const [desk, lead] = [await signIn("desk"), await signIn("lead")];
  const put = (cookie: string, payload: object) => app.inject({ method: "PUT", url: "/api/ops/brands/RuleBrand", payload, headers: { cookie } });
  const rules = { tone: "warm", allowed: ["reattempt", "discount"], languages: ["en", "klingon"] };
  assert.equal((await put(desk, rules)).statusCode, 403);
  const saved = await put(lead, rules);
  assert.equal(saved.statusCode, 200);
  assert.ok(!saved.body.includes("discount") && !saved.body.includes("klingon"));
  const chat = await w.open({ brand: "RuleBrand" });
  await chat.say("cancel it, I don't want it", "yes");
  assert.equal(w.tms.state(chat.awb).status, "NDR", "returns are switched off for this brand");
});

test("new NDRs arrive by polling, and the webhook only accepts our own address", async () => {
  const live = await world();
  const p = new Poller(live.service);
  for (let i = 0; i < 120; i++) live.tms.add({ attempted_at: new Date(TUESDAY - 40 * 3_600_000).toISOString() });
  await p.poll();
  assert.equal(p.lastError, null);
  const count = async () => (await live.db.query("select count(*)::int as n from shipments where account_id=$1", [live.account]))[0]!.n;
  assert.equal(await count(), 120);
  live.tms.add({ attempted_at: new Date(TUESDAY - 40 * 3_600_000).toISOString() });
  await p.poll();
  assert.equal(await count(), 121, "the late arrival on the last page is found");

  assert.equal((await post("/api/tms/webhook/guess", { awb: "ABC12345" })).statusCode, 404);
  assert.equal((await post(`/api/tms/webhook/${webhookToken(w.service)}`, { awb: "ABC12345" })).statusCode, 202);
  assert.equal(findAwb({ event: "ndr.created", data: { shipment: { awb: "DLV12345" } } }), "DLV12345");
  assert.equal(findAwb({ awb: "'; drop table" }), null);
});

test("the customer page shows no phone, and no TMS data unless it is a demo chat", async () => {
  const chat = await w.open({ customer: { name: "Asha Rao", phone: "9876500000", preferred_language: "en" } });
  const view = await get(`/api/chat/${chat.id}`);
  assert.ok(!view.body.includes("9876500000"));
  assert.equal(view.json().tms, undefined);
  const page = await get("/");
  assert.match(String(page.headers["content-security-policy"]), /default-src 'self'/);
  assert.equal((await get("/healthz")).json().ok, true);
});
