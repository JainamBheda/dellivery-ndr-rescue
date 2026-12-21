export type Lang = "en" | "hinglish" | "hi" | "ta";
export const LANGS: readonly Lang[] = ["en", "hinglish", "hi", "ta"];

const DEVANAGARI = /\p{Script=Devanagari}/u;
const TAMIL = /\p{Script=Tamil}/u;

/** Folds Unicode forms, Indic digits and curly quotes so patterns only need one spelling. */
export function normalise(text: string): string {
  return text
    .normalize("NFC")
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .replace(/[०-९]/g, (c) => String(c.charCodeAt(0) - 0x0966))
    .replace(/[௦-௯]/g, (c) => String(c.charCodeAt(0) - 0x0be6))
    // Nukta letters are typed both with and without the dot.
    .normalize("NFD").replace(/\u093c/g, "").normalize("NFC")
    .replace(/[’‘]/g, "'").replace(/[“”]/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

/** Whole-word match that also works for Devanagari and Tamil, where \b does not. */
export function word(source: string, flags = "iu"): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${source})(?![\\p{L}\\p{M}\\p{N}])`, flags);
}

const HINGLISH = word(
  "hai|hain|haan|haa|nahi|nahin|nai|kal|parso|parson|aaj|mujhe|mera|meri|mere|main|mein|kya|kyu|kyun|" +
  "bhej|bhejo|bhejna|chahiye|karo|kar|karna|kardo|bhaiya|bhai|ghar|shaam|sham|subah|dopahar|dopeher|" +
  "sahi|galat|theek|thik|aao|aana|aa|jao|lunga|lungi|lena|wapas|paas|abhi|tum|aap|baje|baad|raat|" +
  "tha|thi|ho|raha|rahi|gaya|gayi|nahin|matlab|accha|acha|ji|se|ka|ki|ke|ko|pe|par|hoon|hun|paisa|paise|" +
  "koi|bas|do|dena|dedo|le|lo|mat|band|pata|bolo|batao|kaun|kitna|kab|kahan|wala|wali|aur|ya|phir|agar",
  "giu",
);
/** Words that are common in both languages; alone they prove nothing. */
const SHARED = new Set(["main", "do", "le", "lo", "par", "se", "ya", "ho", "kar", "aa", "pe", "bas", "the"]);

/**
 * Language of one message, or null when it carries no signal ("STOP", "ok", "560038").
 * Null means: keep talking in whatever language the chat is already in.
 */
export function detectLang(raw: string): Lang | null {
  const text = normalise(raw);
  if (TAMIL.test(text)) return "ta";
  if (DEVANAGARI.test(text)) return "hi";
  if (TANGLISH.test(text)) return "ta";
  const hits = [...text.matchAll(HINGLISH)].map((m) => m[0].toLowerCase());
  const strong = hits.filter((h) => !SHARED.has(h));
  const words = text.match(/[a-z]+/gi) ?? [];
  if (strong.length >= 1 && (strong.length >= 2 || words.length <= 6 || hits.length >= 3)) return "hinglish";
  const plain = words.filter((w) => !/^(ok|okay|stop|k|hi|hello|yes|no|upi|cod|sms)$/i.test(w));
  return plain.length >= 2 ? "en" : /^(yes|no|hello|hi)\b/i.test(text) ? "en" : null;
}

const TANGLISH = word(
  "naalaikku|nalaiku|naalaiku|nalaikku|naalai|nalai|vendum|venum|vendam|venam|kaalai|kaalaila|kalaila|maalai|" +
  "malai|maalaila|saayangalam|sayangalam|madhiyam|mathiyam|anuppunga|anupunga|vaanga|illai|illa|aama|aamaa|seri|sari|" +
  "enakku|ennaku|mugavari|innaiku|innikku|panunga|pannunga|pannu|kudunga|irukku|yaaru|enna",
);
