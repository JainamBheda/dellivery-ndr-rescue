import type { Address, ShipmentState, Slot, WriteKind, WritePayloads } from "../tms/types.ts";
import { cityForPincode, hasHouseNumber, type AddressParts } from "./address.ts";
import { checkDay, firstOpen, openDays, resolveDay, type DayProblem } from "./dates.ts";
import { addressLine, dayName, say, sayNeed, when, type AddressNeed, type Facts } from "./replies.ts";
import type { Lang } from "./text.ts";
import type { Understanding } from "./understand.ts";

/**
 * What the agent does. Pure code, no model: the model (or the rules) only says what the
 * customer meant, and nothing is written to the TMS until the customer confirms it.
 */
export type Phase = "open" | "confirming" | "done" | "closed" | "opted_out";
export type Action = "reattempt" | "address" | "prepaid" | "rto";
export const ACTIONS: readonly Action[] = ["reattempt", "address", "prepaid", "rto"];

export interface Draft {
  date?: string;
  slot?: Slot;
  address?: AddressParts;
  prepaid?: boolean;
  rto?: { notOrdered: boolean };
}
export interface ChatState {
  phase: Phase;
  lang: Lang;
  draft: Draft;
  done: { reattempt?: { date: string; slot: Slot }; address?: boolean; prepaid?: boolean; rto?: boolean };
  /** Messages in a row that got us nowhere. */
  lost: number;
  badPins: number;
}
export const newState = (lang: Lang): ChatState => ({ phase: "open", lang, draft: {}, done: {}, lost: 0, badPins: 0 });

export interface Env {
  facts: Facts;
  fileAddress: Address;
  need: AddressNeed;
  allowed: readonly Action[];
  languages: readonly Lang[];
  paymentLink: string | null;
  now: Date;
  /** null when the TMS cannot answer right now; the write itself will still validate it. */
  checkPincode(pin: string): Promise<{ valid: boolean; serviceable: boolean } | null>;
}
export type WriteIntent = { [K in WriteKind]: { kind: K; payload: WritePayloads[K] } }[WriteKind];
export interface Decision {
  say: string[];
  state: ChatState;
  writes: WriteIntent[];
  /** Set when a person should look at this chat. */
  desk?: string;
}

/** What the courier's remark tells us is missing. */
export function addressNeed(remark: string): AddressNeed {
  if (/house number/i.test(remark)) return "house";
  if (/pincode/i.test(remark)) return "pincode";
  if (/landmark/i.test(remark)) return "landmark";
  return "full";
}

export async function decide(prev: ChatState, u: Understanding, env: Env): Promise<Decision> {
  const s = structuredClone(prev);
  if (u.lang && env.languages.includes(u.lang)) s.lang = u.lang;
  const before = JSON.stringify(s.draft);
  const f = env.facts;
  const out = (lines: string[], extra: Partial<Decision> = {}): Decision => ({ say: lines, state: s, writes: [], ...extra });
  const t: typeof say = (line, lang, v) => say(line, lang, { ...vars(f), ...v });

  if (s.phase === "opted_out") return out([]);
  if (u.optOut) {
    s.phase = "opted_out";
    s.draft = {};
    return out([t("optedOut", s.lang)], { writes: [{ kind: "opt_out", payload: {} }] });
  }

  const hasData = !!(u.day || u.slot || u.address || u.prepaid || u.refuses || u.addressWrong);
  if (u.human || (u.complaint && !u.day && !u.slot && !u.address)) {
    return out([t("toDesk", s.lang)], { desk: u.human ? "Customer asked for a person" : "Customer raised a complaint" });
  }
  if (u.abusive && !hasData && !u.wants && !u.bargain) {
    // One polite goodbye, then silence. No arguing.
    if (s.phase === "closed") return out([]);
    if (!s.done.reattempt && !s.done.rto) s.phase = "closed";
    return out([t("sorryBye", s.lang)]);
  }
  if (s.phase === "closed") s.phase = "open";
  if (hasData || u.affirm || u.wants || u.question) s.lost = 0;

  const lead = u.bargain ? [t("noPromise", s.lang)] : [];

  // --- the shipment is already settled: never act on it twice ---
  if (s.done.rto) {
    if (u.wants || (hasData && !u.refuses)) {
      return out([t("alreadyRto", s.lang), t("changeToDesk", s.lang)], { desk: "Customer wants the order after confirming return" });
    }
    return out([...lead, t(u.thanks && !u.affirm ? "welcome" : "alreadyRto", s.lang)]);
  }
  if (s.done.reattempt && (u.day || u.slot)) {
    const b = s.done.reattempt;
    const date = u.day ? resolveDay(u.day, env.now) : b.date;
    const same = date === b.date && (!u.slot || u.slot === b.slot);
    const booked = t("alreadyBooked", s.lang, { when: when(s.lang, b.date, b.slot, env.now) });
    if (same) return out([...lead, booked]);
    return out([booked, t("changeToDesk", s.lang)], {
      desk: `Customer asks to move the booking to ${date} ${u.slot ?? b.slot}`,
    });
  }

  // --- does not want it ---
  if (u.refuses && !u.day && !u.address) {
    if (!env.allowed.includes("rto")) return out([t("toDesk", s.lang)], { desk: "Customer refuses; this brand does not allow automatic returns" });
    const insisting = s.phase === "confirming" && !!s.draft.rto;
    s.draft = { rto: { notOrdered: u.notOrdered || !!s.draft.rto?.notOrdered } };
    if (insisting) return commit(s);
    s.phase = "confirming";
    return out([...lead, t("confirmRto", s.lang)]);
  }

  // --- collect whatever details this message carries ---
  if (s.draft.rto && (hasData || (u.wants && !u.affirm))) delete s.draft.rto;
  if (u.cash) delete s.draft.prepaid;

  if (u.prepaid && !u.bargain) {
    if (s.done.prepaid) {
      return out([env.paymentLink ? t("prepaidDone", s.lang, { link: env.paymentLink }) : t("prepaidDoneNoLink", s.lang)]);
    }
    if (!env.allowed.includes("prepaid")) return out([t("toDesk", s.lang)], { desk: "Customer wants to pay online; not enabled for this brand" });
    if (f.cod) s.draft.prepaid = true;
  }

  if (u.address || (u.addressWrong && !s.draft.address)) {
    if (!env.allowed.includes("address")) return out([t("toDesk", s.lang)], { desk: "Customer wants an address change; not enabled for this brand" });
    const blocked = await mergeAddress(s, u, env, t);
    if (blocked) {
      mergeDay(s, u, env);
      s.phase = "open";
      return out([...lead, ...blocked.say], blocked.desk ? { desk: blocked.desk } : {});
    }
  }

  let problem: DayProblem | null = null;
  if (u.day || u.slot) {
    if (!env.allowed.includes("reattempt")) return out([t("toDesk", s.lang)], { desk: "Customer wants a new slot; not enabled for this brand" });
    problem = mergeDay(s, u, env);
  }

  // --- yes / no to what we last asked ---
  const changed = JSON.stringify(s.draft) !== before;
  if (prev.phase === "confirming" && !changed && !u.bargain) {
    const agrees = u.affirm || (u.wants && !u.deny && !prev.draft.rto);
    if (agrees && !(u.deny && !u.affirm)) return commit(s);
    if (u.deny) {
      s.phase = "open";
      if (s.draft.rto) {
        s.draft = {};
        return out([t("askDay", s.lang, { days: dayList(s.lang, env.now) })]);
      }
      return out([t("whatToChange", s.lang)]);
    }
  }

  if (changed || u.day || u.slot) {
    if (problem) lead.push(t(problem, s.lang));
    return out([...lead, ...nextStep(s, env, t, problem !== null)]);
  }

  if (u.bargain) {
    return out(prev.phase === "confirming" ? [...lead, ...nextStep(s, env, t)] : [...lead, t("whichOne", s.lang)]);
  }
  if (u.question) return out([...answer(u, s, env, t), ...(s.done.reattempt ? [] : nextStep(s, env, t))]);

  if (u.deny && !u.affirm && !s.done.reattempt) {
    // "No" to "would you still like it?" is a refusal; to any other question it is not.
    if (f.reason === "CUSTOMER_REFUSED" && !Object.keys(s.draft).length && env.allowed.includes("rto")) {
      s.draft = { rto: { notOrdered: false } };
      s.phase = "confirming";
      return out([t("confirmRto", s.lang)]);
    }
    return out([t("wantOrReturn", s.lang)]);
  }
  if (u.offTopic || !(u.affirm || u.wants || u.thanks || u.greeting)) {
    if (++s.lost >= 3) {
      s.lost = 0;
      return out([t("toDesk", s.lang)], { desk: "Agent could not understand the customer" });
    }
    return out([t(u.offTopic ? "offTopic" : "unclear", s.lang), ...nextStep(s, env, t)]);
  }
  if (u.thanks && !u.affirm && (s.phase === "done" || Object.values(s.done).some(Boolean))) return out([t("welcome", s.lang)]);
  return out(nextStep(s, env, t));
}

type Say = typeof say;
const vars = (f: Facts) => ({ brand: f.brand, item: f.item, amount: f.amount });

/** Merges address details and returns what to say if we cannot continue yet. */
async function mergeAddress(s: ChatState, u: Understanding, env: Env, t: Say): Promise<{ say: string[]; desk?: string } | null> {
  const a: AddressParts = { ...s.draft.address };
  const given = u.address ?? {};
  if (given.line1) a.line1 = given.line1;
  if (given.landmark !== undefined) a.landmark = given.landmark;
  if (given.pincode) a.pincode = given.pincode;
  if (given.city) a.city = given.city;
  if (given.badPincode) delete a.pincode;
  s.draft.address = a;

  const tooMany = () => (++s.badPins >= 3 ? { say: [t("toDesk", s.lang)], desk: "Customer cannot give a pincode we serve" } : null);
  if (given.badPincode) return tooMany() ?? { say: [t("badPincode", s.lang, { pin: given.badPincode })] };
  if (given.pincode) {
    const r = await env.checkPincode(given.pincode);
    if (r && !r.serviceable) {
      delete a.pincode;
      return tooMany() ?? { say: [t(r.valid ? "notServiceable" : "badPincode", s.lang, { pin: given.pincode })] };
    }
  }

  // The address on file is only good enough when the courier's complaint was about
  // something else and the customer has not told us they moved.
  const fileOk = env.facts.reason === "ADDRESS_ISSUE" && !u.addressWrong;
  if (!a.line1 && fileOk && (env.need === "pincode" || env.need === "landmark") && hasHouseNumber(env.fileAddress.line1)) {
    if (a.pincode || a.landmark) a.line1 = env.fileAddress.line1;
  }
  if (!a.pincode && fileOk && env.need === "landmark" && a.landmark) {
    const r = await env.checkPincode(env.fileAddress.pincode);
    if (!r || r.serviceable) a.pincode = env.fileAddress.pincode;
  }

  if (!a.line1 || !hasHouseNumber(a.line1)) {
    return { say: [a.pincode || a.landmark ? t("askHouse", s.lang) : sayNeed(a.line1 ? "house" : "full", s.lang)] };
  }
  if (!a.pincode) return { say: [t("askPincode", s.lang)] };
  // The pincode decides which hub gets the parcel, so it decides the city too.
  a.city = cityForPincode(a.pincode) ?? a.city ?? env.fileAddress.city;
  return null;
}

/** Merges a day or slot. Returns the problem when the customer asked for something we cannot book. */
function mergeDay(s: ChatState, u: Understanding, env: Env): DayProblem | null {
  const d = s.draft;
  if (u.slot) d.slot = u.slot;
  if (u.day) {
    d.date = resolveDay(u.day, env.now);
    if (u.day.kind === "asap") {
      const first = firstOpen(env.now, d.slot);
      d.date = first.date;
      d.slot = first.slot;
    }
  } else if (u.slot && !d.date) {
    // "Evening" with no day: suggest the soonest one and let the customer confirm the date.
    d.date = firstOpen(env.now, u.slot).date;
  }
  if (!d.date) return null;

  const problem = checkDay(d.date, d.slot ?? null, env.now);
  if (!problem) return null;
  if (d.slot) {
    const days = openDays(env.now);
    const from = problem === "too_far" ? days.at(-1) : problem === "sunday" ? d.date : undefined;
    const alt = firstOpen(env.now, d.slot, from);
    d.date = alt.date;
    d.slot = alt.slot;
  } else {
    delete d.date;
  }
  return problem;
}

const addressReady = (a?: AddressParts): boolean => !!(a?.line1 && a.pincode && hasHouseNumber(a.line1));

/** Either reads everything back and asks for a yes, or asks for the next missing detail. */
function nextStep(s: ChatState, env: Env, t: Say, offering = false): string[] {
  const d = s.draft;
  const lang = s.lang;
  const f = env.facts;
  if (d.rto) {
    s.phase = "confirming";
    return [t("confirmRto", lang)];
  }
  if (d.date && !d.slot) {
    s.phase = "open";
    return [t("askSlot", lang, { day: capital(dayName(lang, d.date, env.now)) })];
  }
  const ready = [d.date && d.slot, addressReady(d.address), d.prepaid].filter(Boolean).length;
  if (ready) {
    s.phase = "confirming";
    if (offering && ready === 1 && d.date && d.slot) return [t("offerInstead", lang, { when: when(lang, d.date, d.slot, env.now) })];
    const lines = [t("confirmHead", lang)];
    if (addressReady(d.address)) lines.push(t("lineAddress", lang, { address: addressLine(d.address!, lang) }));
    if (d.date && d.slot) lines.push(t("lineWhen", lang, { when: when(lang, d.date, d.slot, env.now) }));
    if (d.prepaid) lines.push(t("linePrepaid", lang));
    lines.push(t("confirmTail", lang));
    if (d.address && d.address.landmark === undefined) lines.push(t("addLandmark", lang));
    return [lines.join("\n")];
  }
  if (s.done.reattempt) return [t("alreadyBooked", lang, { when: when(lang, s.done.reattempt.date, s.done.reattempt.slot, env.now) })];
  s.phase = "open";
  if (f.reason === "ADDRESS_ISSUE" && !s.done.address) return [sayNeed(env.need, lang)];
  if (f.reason === "COD_NOT_READY" && !s.done.prepaid && f.cod) return [t("payChoice", lang)];
  return [t("askDay", lang, { days: dayList(lang, env.now) })];
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const dayList = (lang: Lang, now: Date) => openDays(now).map((d) => dayName(lang, d, now)).join(", ");

function answer(u: Understanding, s: ChatState, env: Env, t: Say): string[] {
  const pay = t(env.facts.cod && !s.done.prepaid ? "payCod" : "payOnline", s.lang);
  if (u.question === "who") return [t("infoWho", s.lang)];
  if (u.question === "when" && s.done.reattempt) {
    return [t("alreadyBooked", s.lang, { when: when(s.lang, s.done.reattempt.date, s.done.reattempt.slot, env.now) })];
  }
  return u.question === "when" ? [] : [t("infoOrder", s.lang, { pay })];
}

/** The customer said yes: turn the draft into writes. Address first, so the courier goes to the right place. */
function commit(s: ChatState): Decision {
  const d = s.draft;
  const writes: WriteIntent[] = [];
  if (d.rto) {
    writes.push({ kind: "rto", payload: { reason: d.rto.notOrdered ? "Customer says they did not order this" : "Customer refused, confirmed on chat" } });
  } else {
    if (addressReady(d.address)) {
      const a = d.address!;
      writes.push({ kind: "address", payload: { line1: a.line1!, landmark: a.landmark ?? "", city: a.city!, pincode: a.pincode! } });
    }
    if (d.prepaid) writes.push({ kind: "prepaid", payload: { mode: "prepaid" } });
    if (d.date && d.slot) writes.push({ kind: "reattempt", payload: { date: d.date, slot: d.slot, note: "Confirmed by customer on chat" } });
  }
  return { say: [], state: s, writes };
}

export type WriteResult =
  | { kind: WriteKind; status: "succeeded"; tms: ShipmentState | null }
  | { kind: WriteKind; status: "pending" }
  | { kind: WriteKind; status: "cancelled" }
  /** Someone else already settled this shipment differently. We leave their booking alone. */
  | { kind: WriteKind; status: "conflict"; tms: ShipmentState }
  | { kind: WriteKind; status: "rejected"; code: string };

/** Turns what actually happened in the TMS into what we tell the customer. */
export function report(prev: ChatState, results: WriteResult[], env: Env): Decision {
  const s = structuredClone(prev);
  const f = env.facts;
  const lang = s.lang;
  const t: Say = (line, l, v) => say(line, l, { ...vars(f), ...v });
  const lines: string[] = [];
  let desk: string | undefined;
  let link = env.paymentLink;

  for (const r of results) {
    if (r.kind === "opt_out") return { say: [], state: s, writes: [] };
    if (r.status === "cancelled") continue;
    if (r.status === "pending") {
      lines.push(t("slowSystem", lang));
      break;
    }
    if (r.status === "conflict") {
      const b = r.tms.next_attempt;
      if (b) s.done.reattempt = b;
      if (r.tms.status === "RTO_CONFIRMED") s.done.rto = true;
      s.draft = {};
      s.phase = "done";
      lines.push(b ? t("alreadyBooked", lang, { when: when(lang, b.date, b.slot, env.now) }) : t("alreadyRto", lang), t("changeToDesk", lang));
      desk = "The TMS already had a different outcome for this shipment";
      break;
    }
    if (r.status === "rejected") {
      if (r.code === "OPTED_OUT") {
        s.phase = "opted_out";
        return { say: [], state: s, writes: [] };
      }
      s.phase = "open";
      if (r.code === "NOT_SERVICEABLE") {
        const pin = s.draft.address?.pincode ?? "";
        delete s.draft.address?.pincode;
        lines.push(t("notServiceable", lang, { pin }));
      } else if (r.code === "BAD_DATE" || r.code === "BAD_SLOT") {
        delete s.draft.date;
        delete s.draft.slot;
        lines.push(t("askDay", lang, { days: dayList(lang, env.now) }));
      } else {
        lines.push(t("toDesk", lang));
        desk = `The TMS refused the update (${r.code})`;
      }
      break;
    }
    switch (r.kind) {
      case "address":
        lines.push(t("addressSaved", lang, { address: addressLine(s.draft.address ?? {}, lang) }));
        s.done.address = true;
        delete s.draft.address;
        break;
      case "prepaid":
        link = r.tms?.payment_link ?? link;
        lines.push(link ? t("prepaidDone", lang, { link }) : t("prepaidDoneNoLink", lang));
        s.done.prepaid = true;
        delete s.draft.prepaid;
        break;
      case "reattempt": {
        const b = r.tms?.next_attempt ?? { date: s.draft.date!, slot: s.draft.slot! };
        s.done.reattempt = b;
        delete s.draft.date;
        delete s.draft.slot;
        lines.push(t("booked", lang, { when: when(lang, b.date, b.slot, env.now) }));
        if (f.cod && !s.done.prepaid) lines.push(t("cashReady", lang));
        break;
      }
      case "rto":
        s.done.rto = true;
        s.draft = {};
        lines.push(t("rtoDone", lang));
        break;
    }
  }

  const settled = s.done.reattempt || s.done.rto;
  const allOk = results.every((r) => r.status === "succeeded");
  if (settled && allOk) s.phase = "done";
  else if (allOk) {
    // Address or payment is fixed but no visit is booked yet, so ask for one.
    s.phase = "open";
    lines.push(t("askDay", lang, { days: dayList(lang, env.now) }));
  }
  const text = lines.length ? [lines.join("\n")] : [];
  return { say: text, state: s, writes: [], ...(desk && { desk }) };
}
