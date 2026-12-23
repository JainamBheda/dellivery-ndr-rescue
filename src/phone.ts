import { createHmac } from "node:crypto";
import type { ChatState } from "./agent/policy.ts";
import { checkDay } from "./agent/dates.ts";
import { addressLine, dateName, dayName, slotName, type Facts } from "./agent/replies.ts";
import type { Lang } from "./agent/text.ts";
import type { PhoneConfig } from "./config.ts";
import { safeEqual } from "./crypto.ts";
import { log } from "./log.ts";
import { spoken } from "./voice.ts";

/**
 * A real phone call, answered with the keypad. Each key becomes the sentence a customer would have typed and
 * takes the same path as chat. Nothing is recorded or turned into text, and no address is ever spoken.
 */
type T = Record<Lang, string>;
// The phone voice reads Hindi script better than Hindi in English letters.
const both = (en: string, hi: string, ta: string): T => ({ en, hinglish: hi, hi, ta });
const LINE = {
  intro: both("This call is about your {brand} order, which we could not deliver.", "यह कॉल आपके {brand} ऑर्डर के बारे में है, जो हम डिलीवर नहीं कर पाए।", "உங்கள் {brand} ஆர்டரை டெலிவரி செய்ய முடியவில்லை. அதைப் பற்றிய அழைப்பு இது."),
  address: both("We need your correct address. Please type it in the chat we sent you.", "हमें आपका सही पता चाहिए। कृपया उसे हमारी भेजी हुई चैट में लिखें।", "உங்கள் சரியான முகவரி தேவை. நாங்கள் அனுப்பிய சாட்டில் அதை எழுதுங்கள்."),
  key: both("For {what}, press {n}.", "{what} के लिए {n} दबाएँ।", "{what}: எண் {n} ஐ அழுத்துங்கள்."),
  yes: both("yes", "हाँ", "ஆம்"),
  no: both("no", "नहीं", "இல்லை"),
  pay: both("paying online", "ऑनलाइन भुगतान", "ஆன்லைனில் செலுத்த"),
  refuse: both("sending the order back", "ऑर्डर वापस भेजने", "ஆர்டரைத் திருப்பி அனுப்ப"),
  person: both("our team", "हमारी टीम से बात करने", "எங்கள் குழுவிடம் பேச"),
  stop: both("no more messages", "संदेश बंद करने", "செய்திகளை நிறுத்த"),
  wrong: both("That key is not on the list.", "यह बटन सूची में नहीं है।", "அந்த எண் பட்டியலில் இல்லை."),
  bye: both("Thank you. Goodbye.", "धन्यवाद। नमस्ते।", "நன்றி. வணக்கம்."),
} satisfies Record<string, T>;
const line = (k: keyof typeof LINE, lang: Lang, v: Record<string, string> = {}) => LINE[k][lang].replace(/\{(\w+)\}/g, (_, x: string) => v[x] ?? "");

const SAID = {
  yes: { en: "yes", hinglish: "haan", hi: "हाँ", ta: "ஆம்" },
  no: { en: "no", hinglish: "nahi", hi: "नहीं", ta: "இல்லை" },
  pay: { en: "I will pay online", hinglish: "Online pay karna hai", hi: "ऑनलाइन भुगतान", ta: "ஆன்லைனில் செலுத்துகிறேன்" },
  refuse: { en: "I don't want it", hinglish: "Nahi chahiye", hi: "नहीं चाहिए", ta: "வேண்டாம்" },
} satisfies Record<string, T>;

export interface Key { digit: string; label: string; text: string }

/** What each key means right now. Days come from the TMS booking rules, so a caller cannot pick a day we would refuse. */
export function keys(s: ChatState, facts: Facts, days: string[], now: Date): Key[] {
  const { lang } = s;
  const heard: Lang = lang === "hinglish" ? "hi" : lang;
  const word = (digit: string, k: keyof typeof SAID): Key => ({ digit, label: line(k, lang), text: SAID[k][lang] });
  const always: Key[] = [{ digit: "0", label: line("person", lang), text: "HELP" }, { digit: "9", label: line("stop", lang), text: "STOP" }];
  if (s.phase === "confirming") return [word("1", "yes"), word("2", "no"), ...always];
  if (facts.reason === "ADDRESS_ISSUE" && !s.done.address) return [word("8", "refuse"), ...always];
  if (s.draft.date && !s.draft.slot) {
    return [...(["morning", "afternoon", "evening"] as const).map((x, i) => ({ digit: String(i + 1), label: slotName(heard, x), text: slotName(lang, x), x }))
      .filter(({ x }) => !checkDay(s.draft.date!, x, now)).map(({ x: _, ...k }) => k), ...always];
  }
  return [
    ...days.slice(0, 4).map((d, i) => ({ digit: String(i + 1), label: dayName(heard, d, now), text: dateName(lang, d) })),
    ...(facts.cod && facts.reason === "COD_NOT_READY" && !s.draft.prepaid ? [word("7", "pay")] : []),
    word("8", "refuse"), ...always,
  ];
}

export const introLines = (hello: string, facts: Facts, s: ChatState): string[] =>
  [hello, line("intro", s.lang, { brand: facts.brand }), ...(facts.reason === "ADDRESS_ISSUE" && !s.done.address ? [line("address", s.lang)] : [])];
export const wrongKey = (lang: Lang): string => line("wrong", lang);

/** The agent's replies may repeat an address the customer typed. That line stays in the chat. */
export function withoutAddress(replies: string[], s: ChatState, onFile: string): string[] {
  const secret = [onFile, s.draft.address?.line1, s.draft.address ? addressLine(s.draft.address, s.lang) : ""].filter((x): x is string => !!x && x.length > 3);
  return replies.flatMap((r) => r.split("\n")).filter((l) => l.trim() && !secret.some((x) => l.includes(x)));
}

// --- the provider's call instructions (TwiML) ---------------------------------------------
const VOICE: Record<Lang, [string, string]> = {
  en: ["en-IN", "Google.en-IN-Standard-A"], hinglish: ["hi-IN", "Google.hi-IN-Standard-A"],
  hi: ["hi-IN", "Google.hi-IN-Standard-A"], ta: ["ta-IN", "Google.ta-IN-Standard-C"],
};
const esc = (s: string) => s.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`).replace(/[\u0000-\u001f]/g, " ");

/** With no keys, it says the words and hangs up. Otherwise it reads the menu twice, then hangs up. */
export function twiml(lang: Lang, words: string[], menu: Key[], next: string): string {
  const [code, voice] = VOICE[lang];
  const sayIt = (t: string) => `<Say language="${code}" voice="${voice}">${esc(spoken(t))}</Say>`;
  const list = menu.map((k) => line("key", lang, { what: k.label, n: k.digit })).join(" ");
  const ask = (pre: string[]) => `<Gather input="dtmf" numDigits="1" timeout="6" action="${esc(next)}" method="POST">${[...pre, list].map(sayIt).join("")}</Gather>`;
  const body = menu.length ? ask(words) + ask([]) : words.map(sayIt).join("");
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${body}${sayIt(line("bye", lang))}<Hangup/></Response>`;
}

export class Phone {
  readonly config: PhoneConfig;
  readonly #fetch: typeof fetch;
  constructor(config: PhoneConfig, fetcher: typeof fetch = fetch) {
    this.config = config;
    this.#fetch = fetcher;
  }

  /** Only numbers the operator has listed can ever be dialled. Sandbox data may hold strangers' numbers. */
  allowed(raw: string): string | null {
    const to = e164(raw);
    return to && (this.config.allow === "all" || this.config.allow.includes(to)) ? to : null;
  }

  /** Never retried: a second request could ring the customer twice. "unknown" means it may be ringing. */
  async dial(to: string, base: string): Promise<"dialling" | "refused" | "unknown"> {
    const { sid, token, from } = this.config;
    try {
      const res = await this.#fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls.json`, {
        method: "POST", signal: AbortSignal.timeout(10_000),
        headers: { authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ To: to, From: from, Url: `${base}/step`, StatusCallback: `${base}/status`, Timeout: "30" }).toString(),
      });
      if (res.ok) return "dialling";
      log.warn("phone provider refused the call", { status: res.status });
      return res.status < 500 ? "refused" : "unknown";
    } catch (err) {
      log.warn("phone provider did not answer", { err });
      return "unknown";
    }
  }

  /** Proves a request came from the provider: https://www.twilio.com/docs/usage/webhooks/webhooks-security */
  signed(url: string, form: Record<string, string>, signature: unknown): boolean {
    const text = url + Object.keys(form).sort().map((k) => k + form[k]).join("");
    return typeof signature === "string" && safeEqual(signature, createHmac("sha1", this.config.token).update(text).digest("base64"));
  }
}

export function e164(raw: string): string | null {
  const d = raw.replace(/[\s()-]/g, "");
  if (/^\+[1-9]\d{7,14}$/.test(d)) return d;
  return /^[6-9]\d{9}$/.test(d) ? `+91${d}` : null;
}
