import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { DEMO_USERS } from "./config.ts";
import { safeEqual } from "./crypto.ts";
import { log } from "./log.ts";
import * as ops from "./ops.ts";
import { twiml } from "./phone.ts";
import { pushEndpoint } from "./push.ts";
import type { Poller } from "./poller.ts";
import { BadRequest, NotFound, type Rescue } from "./service.ts";
import { TmsRejected, TmsUnavailable } from "./tms/client.ts";
import { SLOTS, type ReasonCode, type Slot } from "./tms/types.ts";
import type { WriteIntent } from "./agent/policy.ts";
import { LANGS } from "./agent/text.ts";

interface Session {
  email: string;
  name: string;
  role: "lead" | "desk";
}
class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const REASONS: readonly ReasonCode[] = ["CUSTOMER_NOT_REACHABLE", "ADDRESS_ISSUE", "FUTURE_DELIVERY_REQUESTED", "CUSTOMER_REFUSED", "COD_NOT_READY"];
const TYPES: Record<string, string> = { html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", svg: "image/svg+xml" };
const FILES = ["index.html", "chat.html", "ops.html", "app.css", "common.js", "index.js", "chat.js", "call.js", "ops.js", "sw.js", "icon.svg"];
const WEEK = 7 * 86_400_000;

/** Small in-memory limiter for the public, unauthenticated routes. */
function throttle(max: number, perMs: number) {
  const hits = new Map<string, number[]>();
  return (key: string): void => {
    const now = Date.now();
    const recent = (hits.get(key) ?? []).filter((t) => now - t < perMs);
    if (recent.length >= max) throw new HttpError(429, "Too many requests, please wait a minute");
    recent.push(now);
    hits.set(key, recent);
    if (hits.size > 5000) for (const [k, v] of hits) if (now - v.at(-1)! > perMs) hits.delete(k);
  };
}

export async function buildServer(service: Rescue, poller: Poller | null): Promise<FastifyInstance> {
  const { config, db, secrets, bus } = service;
  const app = Fastify({ logger: false, trustProxy: true, bodyLimit: 64 * 1024 });
  const files = new Map<string, Buffer>();
  for (const f of FILES) files.set(f, await readFile(new URL(`../public/${f}`, import.meta.url)));

  app.addHook("onSend", async (_req, reply) => {
    reply.headers({
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      ...(config.production && { "strict-transport-security": "max-age=31536000" }),
    });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: "Not found" }));
  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const status = err instanceof HttpError ? err.status
      : err instanceof BadRequest ? 400
      : err instanceof NotFound ? 404
      : err instanceof TmsRejected ? (err.status === 404 ? 404 : err.status === 401 ? 401 : 422)
      : err instanceof TmsUnavailable ? 503
      : err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (status >= 500) log.error("request failed", { route: req.routeOptions.url, err });
    return reply.code(status).send({ error: status === 500 ? "Something went wrong" : status === 503 ? "The TMS is not answering. Please try again." : err.message });
  });

  const page = (name: string) => async (_req: FastifyRequest, reply: FastifyReply) =>
    reply.header("content-type", TYPES[name.split(".").pop()!]!).header("cache-control", "no-cache").send(files.get(name));
  app.get("/", page("index.html"));
  app.get("/ops", page("ops.html"));
  app.get("/c/:id", page("chat.html"));
  for (const f of FILES.filter((x) => !x.endsWith(".html"))) app.get(`/${f}`, page(f));

  // Does not touch the database, so uptime pings do not keep a free Postgres awake.
  app.get("/healthz", async () => ({ ok: true }));

  const str = (v: unknown, name: string): string => {
    if (typeof v !== "string" || !v.trim()) throw new BadRequest(`${name} is required`);
    return v.trim();
  };
  const body = (req: FastifyRequest): Record<string, unknown> => (req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {});
  const id = (req: FastifyRequest): string => (req.params as { id: string }).id;
  const texts = (m: string[]) => m.map((text) => ({ text }));

  // --- automated test hooks: paths and shapes are fixed by the brief ----------------------
  if (config.evalApi) {
    app.post("/api/eval/conversations", async (req) => {
      const b = body(req);
      const account = await service.ensureAccount(str(b.tms_api_key, "tms_api_key"), "eval");
      const r = await service.startForAwb(account, str(b.awb, "awb"), "eval");
      return { conversation_id: r.id, messages: texts(r.messages) };
    });
    app.post("/api/eval/conversations/:id/messages", async (req) => {
      return { messages: texts(await service.customerSays(id(req), str(body(req).text, "text"))) };
    });
  }

  // --- TMS webhook --------------------------------------------------------------------------
  const hookToken = secrets.hmac("webhook", "ndr.created").slice(0, 32);
  app.post("/api/tms/webhook/:token", async (req, reply) => {
    if (!safeEqual((req.params as { token: string }).token, hookToken)) throw new HttpError(404, "Not found");
    // Answer first: a slow reply makes senders time out and drop events.
    void poller?.hint(req.body).catch((err) => log.warn("webhook hint failed, polling will pick it up", { err }));
    return reply.code(202).send({ ok: true });
  });

  // --- the customer's chat window. The random id in the link is the only key to it. ----------
  const demoLimit = throttle(6, 60_000);
  const demoTotal = throttle(15, 60_000);
  const chatLimit = throttle(40, 60_000);
  const chatView = async (cid: string) => {
    const { c, shipment } = await service.load(cid);
    const messages = await db.query("select id, role, author, body, via, created_at from messages where conversation_id=$1 order by id", [cid]);
    return {
      brand: shipment.brand, awb: shipment.awb, lang: c.lang, reason: shipment.reason_code, controller: c.controller, phase: c.phase,
      cod: shipment.payment_mode === "COD",
      // A phone call is not something this page can answer.
      call: c.call_via === "phone" && ["ringing", "active"].includes(c.call_status) ? "phone" : c.call_status,
      // Until the address is saved, speech must stay on the device: most browsers turn it into text on someone else's server.
      addressOpen: shipment.reason_code === "ADDRESS_ISSUE" && !c.state.done.address,
      messages: messages.map((m) => ({ id: Number(m.id), role: m.role, author: m.role === "human" ? m.author : null, body: m.body, voice: m.via === "voice", at: m.created_at })),
      // Testers who started their own demo chat also see what changed in the TMS.
      ...(c.source === "simulator" && {
        tms: { status: shipment.tms_status, next_attempt: shipment.next_attempt, address: shipment.address, payment_mode: shipment.payment_mode, opted_out: shipment.opted_out },
      }),
    };
  };
  app.post("/api/demo/start", async (req) => {
    demoLimit(req.ip);
    demoTotal("all"); // each demo spends calls from our TMS allowance
    const account = service.liveAccount;
    if (!account) throw new HttpError(503, "No TMS key is configured on this server");
    const b = body(req);
    const reason = REASONS.find((r) => r === b.reason_code);
    if (!reason) throw new BadRequest("Pick a reason");
    const language = ["en", "hi", "ta"].includes(b.language as string) ? (b.language as string) : null;
    const name = typeof b.customer_name === "string" && b.customer_name.trim() ? b.customer_name.trim().slice(0, 40) : "Asha Rao";
    const { client } = await service.tms(account);
    const ndr = await client.createSandboxNdr({ reason_code: reason, language, customer_name: name }, randomUUID());
    // The sandbox gives every fresh NDR the same courier remark, so use one that fits the reason.
    const remark: Partial<Record<ReasonCode, string>> = {
      ADDRESS_ISSUE: "Address incomplete, house number missing", COD_NOT_READY: "Customer did not have cash",
      CUSTOMER_REFUSED: "Refused at door", FUTURE_DELIVERY_REQUESTED: "Customer asked to come later",
    };
    const { shipment } = await service.saveNdr(account, { ...ndr, courier_remark: remark[reason] ?? ndr.courier_remark });
    return { id: (await service.start(shipment, "simulator")).id, awb: ndr.awb };
  });
  app.get("/api/chat/:id", (req) => chatView(id(req)));
  app.post("/api/chat/:id/messages", async (req) => {
    chatLimit(req.ip);
    await service.customerSays(id(req), str(body(req).text, "text"));
    return chatView(id(req));
  });
  app.post("/api/chat/:id/call", async (req) => {
    chatLimit(req.ip);
    switch (body(req).action) {
      case "demo": await service.demoCall(id(req)); break;
      case "answer": await service.answerCall(id(req)); break;
      case "end": await service.endCall(id(req)); break;
      default: throw new BadRequest("Unknown action");
    }
    return chatView(id(req));
  });
  // Browser notifications, so a call can ring while the page is closed.
  app.get("/api/push-key", async () => ({ key: service.push.publicKey }));
  app.post("/api/chat/:id/push", async (req) => {
    chatLimit(req.ip);
    const endpoint = pushEndpoint(body(req).endpoint);
    if (!endpoint) throw new BadRequest("This browser's notification service is not supported");
    await service.savePush(id(req), endpoint);
    return { ok: true };
  });
  const speechLimit = throttle(40, 60_000);
  app.get("/api/chat/:id/speech/:message", async (req, reply) => {
    speechLimit(req.ip);
    const wav = await service.speak(id(req), Number((req.params as { message: string }).message) || 0);
    return reply.header("content-type", "audio/wav").header("cache-control", "private, max-age=3600").send(wav);
  });
  if (service.phone) await app.register(phoneRoutes);
  app.get("/api/chat/:id/stream", async (req, reply) => {
    const { c } = await service.load(id(req));
    stream(req, reply, (e) => (e.conversation === c.id ? {} : null));
    return reply;
  });

  // --- ops console --------------------------------------------------------------------------
  const cookie = (req: FastifyRequest) => /(?:^|;\s*)ops=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
  const session = (req: FastifyRequest): Session => {
    const s = secrets.verify<Session>(cookie(req));
    if (!s) throw new HttpError(401, "Please sign in");
    return s;
  };
  const lead = (req: FastifyRequest): Session => {
    const s = session(req);
    if (s.role !== "lead") throw new HttpError(403, "Only a lead can do this");
    return s;
  };
  const setCookie = (reply: FastifyReply, value: string, age: number) =>
    reply.header("set-cookie", `ops=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${config.production ? "; Secure" : ""}`);

  const loginLimit = throttle(10, 60_000);
  const accountLimit = throttle(30, 60_000);
  app.post("/api/login", async (req, reply) => {
    loginLimit(req.ip);
    const b = body(req);
    const email = String(b.email ?? "").trim().toLowerCase();
    accountLimit(email); // an address can be faked, the account under attack cannot
    const user = config.opsUsers.find((u) => u.email.toLowerCase() === email);
    if (!safeEqual(String(b.password ?? ""), user?.password ?? randomUUID()) || !user) throw new HttpError(401, "Email or password is wrong");
    const s: Session = { email: user.email, name: user.name, role: user.role };
    setCookie(reply, secrets.sign(s, WEEK), WEEK / 1000);
    return s;
  });
  app.post("/api/logout", async (_req, reply) => {
    setCookie(reply, "", 0);
    return { ok: true };
  });
  /** Empty unless DEMO_LOGINS is on. These logins are published in the README anyway. */
  app.get("/api/demo/logins", async () => config.opsUsers.filter((u) => DEMO_USERS.includes(u)).map(({ email, password, role }) => ({ email, password, role })));
  app.get("/api/me", async (req) => session(req));

  app.get("/api/ops/conversations", async (req) => {
    session(req);
    const q = req.query as Record<string, string>;
    return ops.listConversations(db, { ...q, page: Number(q.page) || 1 });
  });
  app.get("/api/ops/uncontacted", async (req) => {
    session(req);
    return ops.uncontacted(db, service.liveAccount, Number((req.query as { page?: string }).page) || 1);
  });
  app.post("/api/ops/shipments/:id/start", async (req) => {
    const who = session(req);
    const sid = Number(id(req));
    const s = Number.isInteger(sid) ? (await db.query("select awb, account_id from shipments where id=$1", [sid]))[0] : null;
    if (!s) throw new NotFound("No such shipment");
    const r = await service.startForAwb(s.account_id, s.awb, "live");
    await service.event(db, sid, r.id, who.name, "chat_started_by_desk");
    return { id: r.id };
  });
  app.get("/api/ops/conversations/:id", async (req) => {
    session(req);
    const { c, shipment } = await service.load(id(req));
    return ops.conversationDetail(db, c, shipment);
  });
  /** What the TMS itself says, fetched separately so a slow TMS never blocks the chat view. */
  app.get("/api/ops/conversations/:id/tms", async (req) => {
    session(req);
    const { shipment } = await service.load(id(req));
    return (await service.tms(shipment.account_id)).client.getShipment(shipment.awb);
  });
  app.post("/api/ops/conversations/:id/reveal-phone", async (req) => {
    const who = session(req);
    const { shipment } = await service.load(id(req));
    await service.event(db, shipment.id, id(req), who.name, "phone_viewed");
    return { phone: shipment.phone };
  });
  app.post("/api/ops/conversations/:id/takeover", async (req) => {
    await service.takeOver(id(req), session(req).name);
    return { ok: true };
  });
  app.post("/api/ops/conversations/:id/handback", async (req) => {
    await service.handBack(id(req), session(req).name);
    return { ok: true };
  });
  app.post("/api/ops/conversations/:id/messages", async (req) => {
    await service.humanSays(id(req), session(req).name, str(body(req).text, "text"));
    return { ok: true };
  });
  app.post("/api/ops/conversations/:id/actions", async (req) => {
    const b = body(req);
    const replace = b.replace === true;
    const who = replace ? lead(req) : session(req);
    return service.humanWrite(id(req), who.name, parseIntent(b), { replace });
  });

  app.get("/api/ops/metrics", async (req) => {
    session(req);
    return ops.metrics(db, config, (req.query as { source?: string }).source);
  });
  app.get("/api/ops/status", async (req) => {
    session(req);
    return {
      synced: poller?.synced ?? false, last_poll_at: poller?.lastPollAt ?? null, last_error: poller?.lastError ?? null,
      llm: config.gemini ? [config.gemini.model, config.gemini.fallback?.model].filter(Boolean).join(", then ") : null, reminder_minutes: config.reminderMinutes, handoff_minutes: config.handoffMinutes, contact_hours: config.contactHours,
    };
  });
  app.get("/api/ops/brands", async (req) => {
    session(req);
    const names = await db.query("select distinct brand from shipments order by 1");
    return Promise.all(names.map(async (n) => ({ brand: n.brand, ...(await service.brand(n.brand)) })));
  });
  app.put("/api/ops/brands/:id", async (req) => {
    const who = lead(req);
    const b = body(req);
    const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
    return service.saveBrand(id(req), { tone: b.tone === "warm" ? "warm" : "plain", allowed: list(b.allowed) as any, languages: list(b.languages).filter((l) => (LANGS as readonly string[]).includes(l)) as any }, who.name);
  });
  app.get("/api/ops/stream", async (req, reply) => {
    session(req);
    stream(req, reply, (e) => e);
    return reply;
  });

  /** Server-sent events: only says "something changed"; the page then fetches what it may see. */
  function stream(req: FastifyRequest, reply: FastifyReply, pick: (e: { conversation: string }) => object | null): void {
    reply.hijack();
    reply.raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
    reply.raw.write(": ok\n\n");
    const on = (e: { conversation: string }) => {
      const data = pick(e);
      if (data) reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
    };
    bus.on("change", on);
    const beat = setInterval(() => reply.raw.write(": beat\n\n"), 25_000).unref();
    req.raw.on("close", () => {
      bus.off("change", on);
      clearInterval(beat);
    });
  }

  return app;

  /** In a scope of its own, so no other route accepts form posts. */
  async function phoneRoutes(scope: FastifyInstance): Promise<void> {
    const phone = service.phone!;
    scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, text, done) => done(null, Object.fromEntries(new URLSearchParams(String(text)))));
    scope.addHook("preHandler", async (req) => {
      if (!phone.signed(`${config.publicUrl}${req.raw.url}`, body(req) as Record<string, string>, req.headers["x-twilio-signature"])) throw new HttpError(403, "Bad signature");
    });
    scope.post("/api/phone/:id/step", async (req, reply) => {
      const digit = body(req).Digits;
      const step = await service.phoneStep(id(req), typeof digit === "string" ? digit : null, Number((req.query as { seen?: string }).seen) || 0);
      return reply.type("text/xml; charset=utf-8").send(twiml(step.lang, step.words, step.menu, `${service.phoneUrl(id(req))}/step?seen=${step.seen}`));
    });
    scope.post("/api/phone/:id/status", async (req, reply) => {
      await service.phoneEnded(id(req));
      return reply.code(204).send();
    });
  }

  function parseIntent(b: Record<string, unknown>): WriteIntent {
    switch (b.kind) {
      case "reattempt": {
        const slot = SLOTS.find((s) => s === b.slot) as Slot | undefined;
        if (!slot || !/^\d{4}-\d{2}-\d{2}$/.test(String(b.date))) throw new BadRequest("Pick a date and a slot");
        return { kind: "reattempt", payload: { date: String(b.date), slot, note: "Booked by the NDR desk" } };
      }
      case "address":
        return { kind: "address", payload: { line1: str(b.line1, "Address"), landmark: String(b.landmark ?? "").trim(), city: str(b.city, "City"), pincode: str(b.pincode, "Pincode") } };
      case "prepaid":
        return { kind: "prepaid", payload: { mode: "prepaid" } };
      case "rto":
        return { kind: "rto", payload: { reason: `Marked by the NDR desk: ${String(b.reason ?? "").slice(0, 200) || "customer refused"}` } };
      default:
        throw new BadRequest("Unknown action");
    }
  }
}

export const webhookToken = (s: Rescue): string => s.secrets.hmac("webhook", "ndr.created").slice(0, 32);
