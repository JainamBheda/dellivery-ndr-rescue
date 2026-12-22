import { normalise, word } from "./text.ts";

export interface AddressParts {
  line1?: string;
  landmark?: string;
  city?: string;
  pincode?: string;
  /** The customer typed something meant as a pincode that is not six digits. */
  badPincode?: string;
}

const CITY_BY_PREFIX: Record<string, string> = {
  "110": "Delhi", "226": "Lucknow", "302": "Jaipur", "400": "Mumbai", "411": "Pune",
  "500": "Hyderabad", "560": "Bengaluru", "600": "Chennai", "641": "Coimbatore", "800": "Patna",
};
export const cityForPincode = (pin: string): string | undefined => CITY_BY_PREFIX[pin.slice(0, 3)];

const CITIES: [RegExp, string][] = [
  [word("(?:new )?delhi|दिल्ली|டெல்லி"), "Delhi"], [word("lucknow|लखनऊ"), "Lucknow"],
  [word("jaipur|जयपुर"), "Jaipur"], [word("mumbai|bombay|मुंबई|मुम्बई"), "Mumbai"],
  [word("pune|पुणे"), "Pune"], [word("hyderabad|हैदराबाद"), "Hyderabad"],
  [word("bengaluru|bangalore|बेंगलुरु|பெங்களூர்"), "Bengaluru"], [word("chennai|madras|சென்னை|चेन्नई"), "Chennai"],
  [word("coimbatore|kovai|கோயம்புத்தூர்|கோவை"), "Coimbatore"], [word("patna|पटना"), "Patna"],
];

/** Words that only turn up when someone is describing a place. */
export const PLACE_WORD = word(
  "flat|house|h\\.?\\s?no|plot|door|floor|block|tower|wing|room|villa|bungalow|building|bldg|apartments?|apt|society|soc|" +
  "sector|sec|phase|lane|gali|street|st|road|rd|marg|cross|main road|nagar|colony|layout|extension|extn|enclave|vihar|" +
  "puram|pur|mohalla|chowk|circle|bazaar|bazar|makaan|makan|मकान|फ्लैट|गली|सड़क|सडक|रोड|नगर|कॉलोनी|सेक्टर|मोहल्ला|" +
  "ब्लॉक|मंजिल|प्लॉट|வீடு|வீட்டு|தெரு|சாலை|நகர்|பிளாட்|மாடி|குறுக்கு",
);

const PIN_LABEL = "(?:pin\\s?code|pin|zip\\s?code|zip|postal code|पिन\\s?कोड|पिन|பின்\\s?கோடு|பின்)";
const PIN_LABELLED = new RegExp(`${PIN_LABEL}\\s*(?:is|no|number|hai|है|:|-|=)*\\s*((?:\\d[ -]?){3,9})(?!\\d)`, "iu");
const PIN_BARE = /(?<![\d-])([1-9]\d{2}[ -]?\d{3})(?![\d-])/;
const TAIL_DIGITS = /(?:^|[\s,])(\d{5}|\d{7})\s*(?:hai|है)?[.\s]*$/iu;

const LEAD_IN = new RegExp(
  "^(?:\\s*(?:" + [
    // English
    "(?:the |my |this |your )?(?:delivery )?address (?:is|was) (?:wrong|incorrect|incomplete|not correct|not right)", "wrong address", "(?:the )?(?:correct|right|full|new|complete|updated|proper) address(?: is)?",
    "(?:my |the )?address(?: is)?(?=\\s*[:,-]|\\s+\\d|\\s+(?:flat|house|plot|door))", "(?:the )?house (?:no|number)\\.? (?:is|was) missing", "it is", "it's", "its", "please (?:deliver|send|bring)(?: it)? to", "deliver(?: it)? to", "(?:please )?(?:update|change|correct)(?: it| the address| my address| address)?(?: to)?", "sorry", "actually", "yes", "no", "i (?:live|stay) (?:at|in)", "we (?:live|stay) (?:at|in)", "that's wrong",
    // Hinglish
    "(?:mera |ye |yeh )?(?:address|pata) (?:galat|wrong|adhura|incomplete)(?: hai| tha)?", "ghar ka (?:number|no) (?:missing|galat|nahi)(?: tha| hai)?", "sahi (?:address|pata)(?: hai| ye hai| yeh hai)?", "(?:mera )?(?:naya )?(?:address|pata) (?:hai|ye hai|yeh hai)", "haan", "nahi", "bhaiya", "maaf ki?jiye",
    // Hindi and Tamil
    "(?:मेरा |यह )?पता (?:गलत|अधूरा) है", "घर का नंबर (?:गायब|नहीं) (?:था|है)", "सही पता(?: है| यह है)?", "माफ कीजिए", "हाँ", "नहीं",
    "(?:என் |இந்த )?முகவரி (?:தவறு|சரியில்லை|தவறானது)", "சரியான முகவரி", "மன்னிக்கவும்",
  ].join("|") + ")[\\s.:,;!।-]*)+", "iu");

const TRAILER = new RegExp("[\\s,.;:!।-]*(?:" + [
  "please(?: update)?", "thanks?(?: you)?", "hai", "है", "par bhej do", "pe bhej do", "bhej do", "par bhejo", "पर भेज दो", "पर भेज दीजिए", "இது", "is my address", "is the (?:correct|right) address", "update (?:kar do|karo|it)", "kar do",
].join("|") + ")[\\s,.;:!।-]*$", "iu");

const END = "(?=\\s*(?:[,.;।]|$))";
const NAME = "[^,.;।\\d]{2,40}?";
const LANDMARK: RegExp[] = [
  new RegExp(`(?:^|[\\s,;.])(?:near(?:est)? )?land\\s?mark(?: is| hai|:|-)*\\s+(?:near |opposite |behind |opp\\.? )?(${NAME})${END}`, "iu"),
  new RegExp(`(?:^|[\\s,;.])(?:very )?(?:near(?: to| by)?|next to|beside|besides|opposite(?: to)?|opp\\.?|behind|close to|in front of|adjacent to)\\s+(?:the )?(${NAME})${END}`, "iu"),
  new RegExp(`(?:^|[,;.।]\\s*)(${NAME})\\s+(?:ke|k)\\s+(?:paas|pass|samne|saamne|peeche|piche|bagal(?: me| mein)?|najdik|nazdeek)(?: hai| wala| wali)?${END}`, "iu"),
  new RegExp(`(?:^|[,;.।]\\s*)(${NAME})\\s+के\\s+(?:पास|सामने|पीछे|बगल(?: में)?|नजदीक)(?: है)?${END}`, "iu"),
  new RegExp(`(?:^|[,;.।]\\s*)(${NAME})\\s+(?:அருகில்|அருகே|எதிரில்|எதிரே|பின்னால்|பக்கத்தில்)(?: உள்ளது)?${END}`, "iu"),
];
const NO_LANDMARK = /(?:no|without(?: any)?) land\s?mark|land\s?mark (?:nahi|nahin|nai|नहीं|இல்லை)|कोई लैंडमार्क नहीं/iu;

const tidy = (s: string) => s.replace(/\s+/g, " ").replace(/\s+,/g, ",").replace(/(?:,\s*){2,}/g, ", ").replace(/^[\s,.;:।-]+|[\s,.;:।-]+$/g, "").trim();

export function findPincode(text: string): { pincode?: string; badPincode?: string; match?: string } {
  const labelled = text.match(PIN_LABELLED);
  if (labelled) {
    const digits = labelled[1]!.replace(/\D/g, "");
    return /^[1-9]\d{5}$/.test(digits) ? { pincode: digits, match: labelled[0] } : { badPincode: digits, match: labelled[0] };
  }
  const bare = text.match(PIN_BARE);
  if (bare) return { pincode: bare[1]!.replace(/\D/g, ""), match: bare[0] };
  const tail = text.match(TAIL_DIGITS);
  return tail ? { badPincode: tail[1]!, match: tail[0] } : {};
}

/**
 * Pulls address parts out of a message on our own server. Addresses never go to the LLM,
 * so this has to stand on its own. Everything it finds is read back to the customer.
 *
 * `expecting` is true when we have just asked for an address, which lets a bare
 * "Hanuman temple" or "B-17, Green Park" count.
 */
export function parseAddress(raw: string, expecting = false): AddressParts | null {
  const original = normalise(raw);
  let text = original;
  const out: AddressParts = {};

  const pin = findPincode(text);
  if (pin.pincode) out.pincode = pin.pincode;
  if (pin.badPincode) out.badPincode = pin.badPincode;
  if (pin.match) text = text.replace(pin.match, " , ");

  text = keepPlaceParts(text).replace(LEAD_IN, "");
  if (NO_LANDMARK.test(text)) {
    out.landmark = "";
    text = text.replace(NO_LANDMARK, " ");
  }
  for (const re of LANDMARK) {
    const m = text.match(re);
    if (!m) continue;
    out.landmark = tidy(m[1]!);
    text = text.replace(m[0], " , ");
    break;
  }
  for (const [re, city] of CITIES) {
    if (!re.test(text)) continue;
    out.city = city;
    // Drop a trailing ", Pune" but keep "Pune Road" intact.
    text = text.replace(new RegExp(`,\\s*(?:${re.source})\\s*(?=,|\\.|$)`, "iu"), ",");
    break;
  }

  const rest = tidy(tidy(text).replace(TRAILER, ""));
  const hasPlace = PLACE_WORD.test(rest);
  const hasDigit = /\d/.test(rest);
  const looksLikeLine = (hasDigit && (hasPlace || (/[,/]|[a-z]-?\d/i.test(rest) && (expecting || !!out.pincode || out.landmark !== undefined)))) || (hasPlace && (rest.includes(",") || !!out.pincode || expecting) && rest.length >= 8);
  if (rest.length >= 4 && rest.length <= 200 && looksLikeLine) out.line1 = rest;

  if (!out.line1 && out.city && !out.pincode && out.landmark === undefined && !out.badPincode) return null;
  return Object.keys(out).length ? out : null;
}

/** Words that make a part of the message a request rather than part of an address. */
const REQUEST = word(
  "today|tomorrow|tmrw|day after|morning|afternoon|evening|night|noon|come|deliver|send|thanks?|please|cash|upi|online|" +
  "aaj|kal|parso|subah|dopahar|shaam|sham|raat|baje|bhej\\p{L}*|aana|aao|aa jao|chahiye|" +
  "आज|कल|परसों|सुबह|दोपहर|शाम|रात|बजे|भेज\\S*|आना|आइए|चाहिए|" +
  "இன்று|நாளை\\S*|காலை\\S*|மதிய\\S*|மாலை\\S*|வாருங்கள்|அனுப்பு\\S*",
);
const ABBREVIATION = /(?<![\p{L}])(h|no|st|dr|rd|nr|opp|apt|bldg|sec|ph|mr|mrs|smt|shri|sri)\.\s*/giu;

/** "The flat number got missed", "ghar ka number reh gaya tha": a remark about the address, not a part of it. */
const ABOUT_NOUN = word("number|no|address|pata|पता|नंबर|नम्बर|एड्रेस|முகவரி[\\p{L}\\p{M}]*|எண்[\\p{L}\\p{M}]*");
const ABOUT_PROBLEM = word(
  "missing|missed|left out|forgot|forgotten|wrong|incorrect|incomplete|galat|adhura|adhoora|(?:reh|rah|chhut|chhoot|chut) gaya|nahi (?:tha|likha)|" +
  "गायब|छूट[\\p{L}\\p{M}]*|रह गया|गलत|अधूरा|விடுபட்ட[\\p{L}\\p{M}]*|தவறு|தவறான|இல்லை",
);
const aboutAddress = (x: string) => !/\d/.test(x) && ABOUT_NOUN.test(x) && ABOUT_PROBLEM.test(x);

/** Drops the sentences and clauses that are not about the place: "I have shifted", "come tomorrow evening". */
function keepPlaceParts(text: string): string {
  const sentences = text.replace(ABBREVIATION, "$1 ").split(/[.।!?\n;]+(?:\s+|$)/u).map((x) => x.trim()).filter(Boolean);
  const placeLike = sentences.filter((x) => !aboutAddress(x) && (PLACE_WORD.test(x) || /\d/.test(x) || LANDMARK.some((re) => re.test(x))));
  return (placeLike.length ? placeLike : sentences)
    .map((x) => x.replace(LEAD_IN, "").split(",").filter((c) => !(REQUEST.test(c) && !PLACE_WORD.test(c)) && !aboutAddress(c)).join(","))
    .filter((x) => x.trim())
    .join(", ");
}

export const hasHouseNumber = (line1: string): boolean => /\d/.test(line1);
