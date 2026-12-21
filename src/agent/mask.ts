import { normalise, word } from "./text.ts";
import { PLACE_WORD, parseAddress } from "./address.ts";

export interface Pii {
  name?: string;
  phone?: string;
  address?: { line1?: string | null; landmark?: string | null; pincode?: string | null };
  awb?: string;
}

const PATTERNS: [RegExp, string][] = [
  [/https?:\/\/\S+/gi, "[LINK]"],
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[EMAIL]"],
  [/[\w.-]{2,}@[a-z]{2,}/gi, "[UPI]"],
  [/\bDLV[A-Z0-9]{6,}\b/gi, "[AWB]"],
  [/\bNDR[A-Z0-9]{6,}\b/g, "[NDR]"],
  [/(?:\+?91[\s-]?|0)?[6-9](?:[\s-]?\d){9}(?!\d)/g, "[PHONE]"],
  [/(?<!\d)\d(?:[\s-]?\d){10,}(?!\d)/g, "[NUMBER]"],
  [/(?<![\d-])[1-9]\d{2}[ -]?\d{3}(?![\d-])/g, "[PINCODE]"],
];
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Masks what we know about this customer plus anything shaped like contact data. */
export function maskPii(raw: string, pii: Pii = {}): string {
  let text = normalise(raw);
  const known: [string | null | undefined, string][] = [
    [pii.awb, "[AWB]"], [pii.phone, "[PHONE]"], [pii.address?.line1, "[ADDRESS]"],
    [pii.address?.landmark, "[ADDRESS]"], [pii.name, "[NAME]"],
  ];
  for (const [value, tag] of known) {
    if (value && value.length > 2) text = text.replace(new RegExp(escape(normalise(value)), "giu"), tag);
  }
  for (const [re, tag] of PATTERNS) text = text.replace(re, tag);
  for (const part of pii.name?.split(/\s+/) ?? []) {
    if (part.length > 2) text = text.replace(word(escape(part), "giu"), "[NAME]");
  }
  return text;
}

/**
 * Text that may leave our server, or null when we cannot be sure it is clean.
 * Fails closed: anything still describing a place is held back and handled by local rules.
 */
export function maskForLlm(raw: string, pii: Pii = {}): string | null {
  const parts = parseAddress(raw);
  let text = normalise(raw);
  for (const v of [parts?.line1, parts?.landmark]) {
    if (v) text = text.replace(v, "[ADDRESS]");
  }
  if (parts?.badPincode) text = text.replaceAll(parts.badPincode, "[PINCODE]");
  text = maskPii(text, pii);
  const leftovers = text.replace(/\[[A-Z]+\]/g, " ");
  if (PLACE_WORD.test(leftovers) || /\d{5,}/.test(leftovers)) return null;
  return text;
}

/** For logs: masks strings anywhere inside a value. */
export function maskDeep(value: unknown): unknown {
  if (typeof value === "string") return maskPii(value);
  if (Array.isArray(value)) return value.map(maskDeep);
  if (value instanceof Error) return { name: value.name, message: maskPii(value.message) };
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) =>
      /^(name|customer_name|phone|line1|landmark|api_?key|tms_api_key|authorization|password|text)$/i.test(k) ? [k, "[MASKED]"] : [k, maskDeep(v)]));
  }
  return value;
}
