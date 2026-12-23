import assert from "node:assert/strict";
import { createHmac, createPublicKey, verify } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { understandByRules } from "../src/agent/rules.ts";
import type { Config, PhoneConfig } from "../src/config.ts";
import { Phone } from "../src/phone.ts";
import { pushEndpoint } from "../src/push.ts";
import { buildServer } from "../src/server.ts";
import { HOUR, TUESDAY, world } from "./helpers.ts";

const BASE = "https://rescue.test";
const PHONE: PhoneConfig = { sid: "ACtest", token: "test-token", from: "+15005550006", allow: "all", testNumber: null, dailyMax: 1e6 };

/** A world whose outside requests (phone provider, push services) are caught here. */
async function setup(o: { phone?: Partial<PhoneConfig> | null; status?: number; config?: Partial<Config>; at?: number } = {}) {
  const sent: { url: string; init: RequestInit }[] = [];
  const net = (async (url: unknown, init: RequestInit) => {
    sent.push({ url: String(url), init });
    return new Response("{}", { status: o.status ?? 201 });
  }) as typeof fetch;
  const w = await world({ fetch: net, ...(o.at && { at: o.at }), config: { publicUrl: BASE, voiceCalls: true, reminderMinutes: 60, handoffMinutes: 60, phone: o.phone === null ? null : { ...PHONE, ...o.phone }, ...o.config } });
  const app = await buildServer(w.service, null);
  const hook = (path: string, form: Record<string, string> = {}, token = PHONE.token) => app.inject({
    method: "POST", url: path, payload: new URLSearchParams(form).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": createHmac("sha1", token).update(BASE + path + Object.keys(form).sort().map((k) => k + form[k]).join("")).digest("base64") },
  });
  const next = (xml: string) => /action="([^"]+)"/.exec(xml)?.[1]!.replace(BASE, "").replaceAll("&#38;", "&");
  /** Two hours of silence on a real customer's chat. */
  const silent = async ({ ...over }: Record<string, any> = {}, language = "en") => {
    const ndr = w.tms.add({ ...over, customer: { name: "Nandini Testwala", phone: over.phone ?? "9100000777", preferred_language: language } } as any);
    const { id } = await w.service.startForAwb(w.account, ndr.awb, "live");
    for (let i = 0; i < 2; i++) { w.clock.at += HOUR; await w.service.tick(); }
    return { id, awb: ndr.awb, step: `/api/phone/${id}/step`, status: `/api/phone/${id}/status`, row: async () => (await w.service.load(id)).c };
  };
  /** Calls for one chat. Test files can share a database, so other chats may fall due too. */
  const dialled = (id: string) => sent.filter((x) => x.url.includes("api.twilio.com") && decodeURIComponent(String(x.init.body)).includes(id));
  return { w, app, hook, next, silent, sent, dialled };
}

for (const lang of ["en", "hinglish", "hi", "ta"]) {
  test(`a phone call books a visit with the keypad alone: ${lang}`, async () => {
    const s = await setup();
    const c = await s.silent({}, lang);
    assert.equal(s.dialled(c.id).length, 1);
    assert.equal(new URLSearchParams(String(s.dialled(c.id)[0]!.init.body)).get("To"), "+919100000777");
    let xml = (await s.hook(c.step)).body;
    assert.match(xml, /Nandini/);
    assert.equal((await c.row()).call_status, "ringing", "a voicemail box presses nothing");
    for (const Digits of ["2", "3"]) xml = (await s.hook(s.next(xml)!, { Digits })).body; // second open day, evening
    assert.equal(s.w.tms.state(c.awb).next_attempt, null, "nothing is booked before the customer confirms");
    xml = (await s.hook(s.next(xml)!, { Digits: "1" })).body;
    assert.deepEqual(s.w.tms.state(c.awb).next_attempt, { date: "2026-12-23", slot: "evening" });
    assert.ok(!s.next(xml), "the call ends once it is booked");
    await s.hook(c.status, { CallStatus: "completed" });
    const row = await c.row();
    assert.equal(row.call_status, "ended");
    assert.equal(row.outcome, "reattempt");
    assert.equal(row.lang, lang === "hinglish" ? row.lang : lang);
    await s.app.close();
  });
}

test("STOP, a person and a return all work from the keypad", async () => {
  const s = await setup();
  const press = async (c: { step: string }, ...digits: string[]) => {
    let xml = (await s.hook(c.step)).body;
    for (const Digits of digits) xml = (await s.hook(s.next(xml)!, { Digits })).body;
    return xml;
  };
  const a = await s.silent();
  assert.ok(!s.next(await press(a, "9")));
  assert.equal(s.w.tms.state(a.awb).opted_out, true);
  const b = await s.silent({ phone: "9100000771" });
  assert.ok(!s.next(await press(b, "0")));
  assert.match((await b.row()).desk_reason, /person/);
  const d = await s.silent({ reason_code: "CUSTOMER_REFUSED", phone: "9100000772" });
  await press(d, "8", "1");
  assert.equal(s.w.tms.state(d.awb).status, "RTO_CONFIRMED");
  await s.app.close();
});

test("an old or repeated key press never acts twice, and a wrong key only repeats the menu", async () => {
  const s = await setup();
  const c = await s.silent();
  const first = s.next((await s.hook(c.step)).body)!;
  const said = async () => (await s.w.db.query("select 1 from messages where conversation_id=$1 and role='customer'", [c.id])).length;
  assert.match((await s.hook(first, { Digits: "6" })).body, /not on the list/);
  assert.equal(await said(), 0);
  await s.hook(first, { Digits: "1" });
  await s.hook(first, { Digits: "1" });
  assert.equal(await said(), 1);
  await s.app.close();
});

test("an address is never spoken on the phone", async () => {
  const s = await setup();
  const c = await s.silent({ reason_code: "ADDRESS_ISSUE", courier_remark: "House number missing" });
  const xml = (await s.hook(c.step)).body;
  assert.match(xml, /type it in the chat/);
  assert.doesNotMatch(xml, /press 1\b/);
  // An address typed earlier is read back in the chat, so it must be left out here.
  const d = await s.silent();
  await s.hook((await s.next((await s.hook(d.step)).body))!, { Digits: "2" });
  const { shipment } = await s.w.service.load(d.id);
  await s.w.service.customerSays(d.id, "House 14, Lake View Road, near City Mall, Pune 411001");
  const menu = (await s.hook(d.step)).body;
  const after = (await s.hook(s.next(menu)!, { Digits: "3" })).body;
  for (const x of ["Lake View", "411001", shipment.address.line1]) assert.ok(!after.includes(x) && !menu.includes(x), x);
  await s.app.close();
});

test("nobody pressing a key is a missed call: the desk gets it and there is no second call", async () => {
  const s = await setup();
  const c = await s.silent();
  await s.hook(c.step);
  await s.hook(c.status, { CallStatus: "completed" });
  const row = await c.row();
  assert.equal(row.call_status, "missed");
  assert.match(row.desk_reason, /phone call/);
  for (let i = 0; i < 4; i++) { s.w.clock.at += HOUR; await s.w.service.tick(); }
  assert.equal(s.dialled(c.id).length, 1);
  await s.app.close();
});

test("only the provider can drive a call", async () => {
  const s = await setup();
  const c = await s.silent();
  assert.equal((await s.hook(c.step, { Digits: "9" }, "wrong-token")).statusCode, 403);
  assert.equal((await s.app.inject({ method: "POST", url: c.status })).statusCode, 403);
  assert.equal((await s.app.inject({ method: "POST", url: "/api/login", payload: "a=b", headers: { "content-type": "application/x-www-form-urlencoded" } })).statusCode, 415);
  assert.equal((await c.row()).call_status, "ringing");
  await assert.rejects(s.w.service.answerCall(c.id), /ended/, "nor can the web page answer a phone");
  await s.app.close();
});

test("numbers that are not listed are never dialled; the chat page rings instead", async () => {
  for (const o of [{ phone: { allow: [] } }, { phone: { dailyMax: 0 } }, { phone: null }, { status: 400 }]) {
    const s = await setup(o);
    const c = await s.silent();
    const row = await c.row();
    assert.equal(s.dialled(c.id).length, "status" in o ? 1 : 0);
    assert.deepEqual([row.call_status, row.call_via], ["ringing", null]);
    await s.app.close();
  }
  const p = new Phone({ ...PHONE, allow: ["+919100000777"] });
  assert.equal(p.allowed("91000 00777"), "+919100000777");
  assert.equal(p.allowed("9100000778"), null);
  assert.equal(p.allowed("not a number"), null);
});

test("if the provider's answer is lost, the phone may be ringing, so nothing else rings", async () => {
  const s = await setup({ status: 500 });
  const c = await s.silent();
  assert.equal((await c.row()).call_via, "phone");
  s.w.clock.at += 6 * 60_000;
  await s.w.service.tick();
  const row = await c.row();
  assert.deepEqual([row.call_status, row.call_via], ["missed", null]);
  assert.equal(s.dialled(c.id).length, 1);
  await s.app.close();
});

test("test-hook chats never dial, demo chats dial only the tester's number, and only in contact hours", async () => {
  const s = await setup({ phone: { allow: ["+919100000001"], testNumber: "+919100000001" } });
  const chat = await s.w.open();
  for (let i = 0; i < 2; i++) { s.w.clock.at += HOUR; await s.w.service.tick(); }
  assert.equal((await s.w.service.load(chat.id)).c.call_status, "ringing");
  assert.equal(s.dialled(chat.id).length, 0);
  const demo = await s.w.service.startForAwb(s.w.account, s.w.tms.add().awb, "simulator");
  await s.w.service.demoCall(demo.id);
  assert.equal(new URLSearchParams(String(s.dialled(demo.id)[0]!.init.body)).get("To"), "+919100000001");
  assert.equal((await s.app.inject(`/api/chat/${demo.id}`)).json().call, "phone");
  await s.app.close();

  const night = await setup({ phone: { testNumber: "+919100000001" }, at: TUESDAY + 13 * HOUR });
  const late = await night.w.service.startForAwb(night.w.account, night.w.tms.add().awb, "simulator");
  await night.w.service.demoCall(late.id);
  assert.equal(night.dialled(late.id).length, 0);
  await night.app.close();
});

test("a closed chat page rings through an empty, signed push", async () => {
  const s = await setup({ phone: null });
  const demo = await s.w.service.startForAwb(s.w.account, s.w.tms.add().awb, "simulator");
  const endpoint = "https://fcm.googleapis.com/fcm/send/abc";
  const save = (e: string) => s.app.inject({ method: "POST", url: `/api/chat/${demo.id}/push`, payload: { endpoint: e } });
  for (const bad of ["http://fcm.googleapis.com/x", "https://localhost/x", "https://fcm.googleapis.com.evil.test/x", "https://u@fcm.googleapis.com/x", "https://fcm.googleapis.com:8443/x"]) {
    assert.equal(pushEndpoint(bad), null, bad);
    assert.equal((await save(bad)).statusCode, 400);
  }
  assert.equal((await save(endpoint)).statusCode, 200);
  await s.w.service.demoCall(demo.id);
  const pushes = s.sent.filter((x) => x.url === endpoint);
  assert.equal(pushes.length, 1);
  const { url, init } = pushes[0]!;
  assert.equal(url, endpoint);
  assert.equal(init.body, undefined);
  const { key } = (await s.app.inject("/api/push-key")).json();
  const [, jwt, k] = /^vapid t=(\S+), k=(\S+)$/.exec((init.headers as Record<string, string>).authorization!)!;
  assert.equal(k, key);
  const [head, claims, mac] = jwt!.split(".");
  const pub = Buffer.from(key, "base64url");
  const publicKey = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: pub.subarray(1, 33).toString("base64url"), y: pub.subarray(33).toString("base64url") } });
  assert.ok(verify("sha256", Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(mac!, "base64url")));
  assert.equal(JSON.parse(Buffer.from(claims!, "base64url").toString()).aud, "https://fcm.googleapis.com");
  await s.app.close();
});

test("the server can speak every line in every language, and only the agent's lines of that chat", async () => {
  const s = await setup({ phone: null });
  for (const lang of ["en", "hi", "ta"]) {
    const ndr = s.w.tms.add({ customer: { name: "Nandini Testwala", phone: "9100000777", preferred_language: lang } } as any);
    const { id } = await s.w.service.startForAwb(s.w.account, ndr.awb, "simulator");
    await s.w.service.customerSays(id, "yes");
    const m = (await s.app.inject(`/api/chat/${id}`)).json().messages;
    const wav = await s.app.inject(`/api/chat/${id}/speech/${m[0].id}`);
    assert.equal(wav.headers["content-type"], "audio/wav");
    assert.equal(wav.rawPayload.subarray(0, 4).toString(), "RIFF");
    assert.ok(wav.rawPayload.length > 200_000, `${lang}: ${wav.rawPayload.length} bytes is too short for a greeting`);
    assert.equal((await s.app.inject(`/api/chat/${id}/speech/${m[1].id}`)).statusCode, 404, "the customer's own words");
    assert.equal((await s.app.inject(`/api/chat/${id}/speech/1`)).statusCode, 404, "another chat's message");
  }
  assert.ok(!process.exitCode);
  await s.app.close();
});

test("dates with Hindi and Tamil month names are read without AI", () => {
  for (const t of ["23 दिसंबर", "२३ दिसम्बर", "23 டிசம்பர்"]) assert.deepEqual(understandByRules(t).u.day, { kind: "date", dom: 23, month: 12 }, t);
  assert.equal(understandByRules("23 மேல்").u.day, null, "a longer word is not a month");
});

test("the closed-page worker shows the call, or a missed one, and opens the right chat", async () => {
  const code = await readFile(new URL("../public/sw.js", import.meta.url), "utf8");
  const run = async (call: string | null, open: string[] = []) => {
    const on: Record<string, (e: any) => void> = {}, shown: any[] = [], did: string[] = [];
    const self = {
      addEventListener: (k: string, f: (e: any) => void) => (on[k] = f), skipWaiting() {},
      registration: { scope: "https://x.test/c/abc", showNotification: async (title: string, o: object) => void shown.push({ title, ...o }) },
      clients: { matchAll: async () => open.map((url) => ({ url, focus: async () => void did.push(`focus ${url}`) })), openWindow: async (u: string) => void did.push(`open ${u}`) },
    };
    const fetcher = async (u: string) => { assert.equal(u, "/api/chat/abc"); if (!call) throw new Error("offline"); return { json: async () => ({ call }) }; };
    new Function("self", "fetch", code)(self, fetcher);
    const fire = async (k: string, extra = {}) => { let p; on[k]!({ waitUntil: (x: Promise<void>) => (p = x), ...extra }); await p; };
    await fire("push");
    await fire("notificationclick", { notification: { close() {} } });
    return [shown.map((x) => x.title).join(), did.join()];
  };
  assert.deepEqual(await run("ringing"), ["Dellivery is calling", "open /c/abc"]);
  assert.deepEqual(await run("missed", ["https://x.test/c/other", "https://x.test/c/abc"]), ["You missed a call from Dellivery", "focus https://x.test/c/abc"]);
  assert.deepEqual(await run(null), ["You missed a call from Dellivery", "open /c/abc"]);
});
