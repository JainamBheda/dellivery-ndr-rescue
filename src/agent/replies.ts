import type { ReasonCode, Slot } from "../tms/types.ts";
import type { AddressParts } from "./address.ts";
import { daysBetween, istToday, weekdayOf } from "./dates.ts";
import type { Lang } from "./text.ts";

/**
 * Every sentence the agent can say. The LLM only labels what the customer meant; it never
 * writes to a customer. That is how "never promise a refund or discount" is guaranteed
 * rather than hoped for, and a test scans this whole table for promises.
 */
export interface Facts {
  brand: string;
  item: string;
  amount: number;
  cod: boolean;
  reason: ReasonCode;
  remark: string;
  firstName: string;
}

const SLOT: Record<Lang, Record<Slot, string>> = {
  en: { morning: "morning", afternoon: "afternoon", evening: "evening" },
  hinglish: { morning: "subah", afternoon: "dopahar", evening: "shaam" },
  hi: { morning: "सुबह", afternoon: "दोपहर", evening: "शाम" },
  ta: { morning: "காலை", afternoon: "மதியம்", evening: "மாலை" },
};
const REL: Record<Lang, [string, string, string]> = {
  en: ["today", "tomorrow", "day after tomorrow"],
  hinglish: ["aaj", "kal", "parso"],
  hi: ["आज", "कल", "परसों"],
  ta: ["இன்று", "நாளை", "நாளை மறுநாள்"],
};
const WEEKDAY: Record<Lang, string[]> = {
  en: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  hinglish: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  hi: ["रविवार", "सोमवार", "मंगलवार", "बुधवार", "गुरुवार", "शुक्रवार", "शनिवार"],
  ta: ["ஞாயிறு", "திங்கள்", "செவ்வாய்", "புதன்", "வியாழன்", "வெள்ளி", "சனி"],
};
const MONTH: Record<Lang, string[]> = {
  en: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
  hinglish: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
  hi: ["जनवरी", "फरवरी", "मार्च", "अप्रैल", "मई", "जून", "जुलाई", "अगस्त", "सितंबर", "अक्टूबर", "नवंबर", "दिसंबर"],
  ta: ["ஜனவரி", "பிப்ரவரி", "மார்ச்", "ஏப்ரல்", "மே", "ஜூன்", "ஜூலை", "ஆகஸ்ட்", "செப்டம்பர்", "அக்டோபர்", "நவம்பர்", "டிசம்பர்"],
};

/** "tomorrow (Tuesday, 22 Dec)": the relative word and the real date, so a mix-up is visible. */
export function dayName(lang: Lang, date: string, now: Date): string {
  const [, m, d] = date.split("-").map(Number) as [number, number, number];
  const full = `${WEEKDAY[lang][weekdayOf(date)]}, ${d} ${MONTH[lang][m - 1]}`;
  const rel = REL[lang][daysBetween(istToday(now), date)];
  return rel ? `${rel} (${full})` : full;
}
/** "22 Dec", with nothing else in it that could name a second day. */
export const dateName = (lang: Lang, date: string): string => `${Number(date.slice(8))} ${MONTH[lang][Number(date.slice(5, 7)) - 1]}`;
export const slotName = (lang: Lang, slot: Slot): string => SLOT[lang][slot];
export const when = (lang: Lang, date: string, slot: Slot, now: Date): string => `${dayName(lang, date, now)} ${SLOT[lang][slot]}`;

export function addressLine(a: AddressParts, lang: Lang): string {
  const mark = { en: "near", hinglish: "landmark", hi: "लैंडमार्क", ta: "அடையாளம்" }[lang];
  return [a.line1, a.landmark ? `${mark} ${a.landmark}` : "", a.city, a.pincode].filter(Boolean).join(", ");
}

type T = Record<Lang, string>;
const fill = (t: T, lang: Lang, v: Record<string, string | number> = {}): string =>
  t[lang].replace(/\{(\w+)\}/g, (_, k: string) => String(v[k] ?? ""));

const OPENER: Record<ReasonCode, T> = {
  CUSTOMER_NOT_REACHABLE: {
    en: "We tried to deliver your {brand} order ({item}) but could not reach you. When should we come again? Tell us a day and morning, afternoon or evening.",
    hinglish: "Aapka {brand} order ({item}) deliver karne aaye the, lekin aapse baat nahi ho payi. Dobara kab aayein? Din aur time bata dijiye: subah, dopahar ya shaam.",
    hi: "हम आपका {brand} ऑर्डर ({item}) देने आए थे, लेकिन आपसे संपर्क नहीं हो पाया। दोबारा कब आएँ? दिन और समय बताइए: सुबह, दोपहर या शाम।",
    ta: "உங்கள் {brand} ஆர்டரை ({item}) கொடுக்க வந்தோம், ஆனால் உங்களைத் தொடர்பு கொள்ள முடியவில்லை. மீண்டும் எப்போது வரலாம்? நாளையும் நேரத்தையும் சொல்லுங்கள்: காலை, மதியம் அல்லது மாலை.",
  },
  FUTURE_DELIVERY_REQUESTED: {
    en: "You asked us to deliver your {brand} order ({item}) later. Which day suits you, and morning, afternoon or evening? We can come up to 3 days ahead, except Sunday.",
    hinglish: "Aapne apna {brand} order ({item}) baad mein deliver karne ko kaha tha. Kaunsa din theek rahega: subah, dopahar ya shaam? Hum agle 3 din tak aa sakte hain, Sunday chhodkar.",
    hi: "आपने अपना {brand} ऑर्डर ({item}) बाद में देने को कहा था। कौन सा दिन ठीक रहेगा: सुबह, दोपहर या शाम? हम अगले 3 दिन तक आ सकते हैं, रविवार छोड़कर।",
    ta: "உங்கள் {brand} ஆர்டரை ({item}) பிறகு கொண்டு வரச் சொன்னீர்கள். எந்த நாள் வசதி: காலை, மதியம் அல்லது மாலை? ஞாயிறு தவிர, அடுத்த 3 நாட்களுக்குள் வரலாம்.",
  },
  ADDRESS_ISSUE: {
    en: "We could not find the address for your {brand} order ({item}). {need}",
    hinglish: "Aapke {brand} order ({item}) ka address nahi mil paya. {need}",
    hi: "आपके {brand} ऑर्डर ({item}) का पता नहीं मिल पाया। {need}",
    ta: "உங்கள் {brand} ஆர்டருக்கான ({item}) முகவரியைக் கண்டுபிடிக்க முடியவில்லை. {need}",
  },
  COD_NOT_READY: {
    en: "We came with your {brand} order ({item}, ₹{amount}) but the cash was not ready. You can pay online with a link, or keep cash ready and pick a new day. Which do you prefer?",
    hinglish: "Aapka {brand} order ({item}, ₹{amount}) laaye the, lekin cash ready nahi tha. Aap link se online pay kar sakte hain, ya cash ready rakhkar naya din chun sakte hain. Kya theek rahega?",
    hi: "हम आपका {brand} ऑर्डर ({item}, ₹{amount}) लाए थे, लेकिन नकद तैयार नहीं था। आप लिंक से ऑनलाइन भुगतान कर सकते हैं, या नकद तैयार रखकर नया दिन चुन सकते हैं। क्या ठीक रहेगा?",
    ta: "உங்கள் {brand} ஆர்டரை ({item}, ₹{amount}) கொண்டு வந்தோம், ஆனால் பணம் தயாராக இல்லை. லிங்க் மூலம் ஆன்லைனில் செலுத்தலாம், அல்லது பணத்தைத் தயாராக வைத்து புதிய நாளைத் தேர்வு செய்யலாம். எது வசதி?",
  },
  CUSTOMER_REFUSED: {
    en: "Our courier noted that your {brand} order ({item}) was not accepted. Would you still like it? If yes, tell us a day and time. If not, we will send it back.",
    hinglish: "Courier ne bataya ki aapka {brand} order ({item}) liya nahi gaya. Kya aapko ab bhi chahiye? Haan to din aur time bata dijiye. Nahi to hum wapas bhej denge.",
    hi: "कूरियर ने बताया कि आपका {brand} ऑर्डर ({item}) नहीं लिया गया। क्या आपको अब भी चाहिए? हाँ, तो दिन और समय बताइए। नहीं, तो हम वापस भेज देंगे।",
    ta: "உங்கள் {brand} ஆர்டர் ({item}) ஏற்கப்படவில்லை என்று கூரியர் தெரிவித்தார். இன்னும் வேண்டுமா? வேண்டும் என்றால் நாளையும் நேரத்தையும் சொல்லுங்கள். வேண்டாம் என்றால் திருப்பி அனுப்புவோம்.",
  },
};
const HELLO: T = {
  en: "Hello {name}, this is Dellivery's automated assistant.",
  hinglish: "Namaste {name}, main Dellivery ka automated assistant hoon.",
  hi: "नमस्ते {name}, मैं Dellivery का ऑटोमेटेड असिस्टेंट हूँ।",
  ta: "வணக்கம் {name}, நான் Dellivery-யின் தானியங்கி உதவியாளர்.",
};
const STOP_HINT: T = {
  en: "Reply STOP to opt out.",
  hinglish: "Message band karne ke liye STOP likhein.",
  hi: "संदेश बंद करने के लिए STOP लिखें।",
  ta: "செய்திகளை நிறுத்த STOP என அனுப்பவும்.",
};
const NEED = {
  full: {
    en: "Please send the house number, area, a landmark and the 6-digit pincode.",
    hinglish: "House number, area, landmark aur 6-digit pincode bhej dijiye.",
    hi: "कृपया मकान नंबर, इलाका, लैंडमार्क और 6 अंकों का पिनकोड भेजिए।",
    ta: "வீட்டு எண், பகுதி, அருகிலுள்ள அடையாளம், 6 இலக்க பின்கோடு ஆகியவற்றை அனுப்புங்கள்.",
  },
  house: {
    en: "The house number is missing. Please send the full address with house number, a landmark and the 6-digit pincode.",
    hinglish: "House number missing hai. House number, landmark aur 6-digit pincode ke saath poora address bhej dijiye.",
    hi: "मकान नंबर नहीं है। कृपया मकान नंबर, लैंडमार्क और 6 अंकों के पिनकोड के साथ पूरा पता भेजिए।",
    ta: "வீட்டு எண் இல்லை. வீட்டு எண், அடையாளம், 6 இலக்க பின்கோடு உடன் முழு முகவரியை அனுப்புங்கள்.",
  },
  pincode: {
    en: "The pincode does not match. Please send the correct 6-digit pincode, and the full address if anything else is wrong.",
    hinglish: "Pincode match nahi ho raha. Sahi 6-digit pincode bhej dijiye, aur kuch aur galat ho to poora address bhi.",
    hi: "पिनकोड मेल नहीं खा रहा। कृपया सही 6 अंकों का पिनकोड भेजिए, और कुछ और गलत हो तो पूरा पता भी।",
    ta: "பின்கோடு பொருந்தவில்லை. சரியான 6 இலக்க பின்கோடை அனுப்புங்கள்; வேறு ஏதேனும் தவறு என்றால் முழு முகவரியையும் அனுப்புங்கள்.",
  },
  landmark: {
    en: "Please send a landmark near you, and correct the address or pincode if anything is wrong.",
    hinglish: "Aas-paas ka ek landmark bata dijiye. Address ya pincode galat ho to woh bhi sahi kar dijiye.",
    hi: "कृपया पास का कोई लैंडमार्क बताइए। पता या पिनकोड गलत हो तो वह भी ठीक कर दीजिए।",
    ta: "அருகிலுள்ள ஒரு அடையாளத்தைச் சொல்லுங்கள். முகவரி அல்லது பின்கோடு தவறு என்றால் அதையும் திருத்துங்கள்.",
  },
} satisfies Record<string, T>;
export type AddressNeed = keyof typeof NEED;

const SAY = {
  askSlot: {
    en: "{day}: would morning, afternoon or evening suit you?",
    hinglish: "{day}: subah, dopahar ya shaam, kaunsa time theek rahega?",
    hi: "{day}: सुबह, दोपहर या शाम, कौन सा समय ठीक रहेगा?",
    ta: "{day}: காலை, மதியம் அல்லது மாலை, எந்த நேரம் வசதி?",
  },
  askDay: {
    en: "Which day should we come, and morning, afternoon or evening? We can book: {days}.",
    hinglish: "Kis din aayein, aur subah, dopahar ya shaam? Yeh din mil sakte hain: {days}.",
    hi: "किस दिन आएँ, और सुबह, दोपहर या शाम? ये दिन मिल सकते हैं: {days}।",
    ta: "எந்த நாள் வரலாம், காலை, மதியம் அல்லது மாலை? கிடைக்கும் நாட்கள்: {days}.",
  },
  sunday: {
    en: "We do not deliver on Sundays.", hinglish: "Sunday ko delivery nahi hoti.",
    hi: "रविवार को डिलीवरी नहीं होती।", ta: "ஞாயிற்றுக்கிழமை டெலிவரி இல்லை.",
  },
  too_far: {
    en: "We can only book up to 3 days ahead.", hinglish: "Hum sirf agle 3 din tak book kar sakte hain.",
    hi: "हम केवल अगले 3 दिन तक बुक कर सकते हैं।", ta: "அடுத்த 3 நாட்களுக்குள் மட்டுமே பதிவு செய்ய முடியும்.",
  },
  past: {
    en: "That date has passed.", hinglish: "Woh din nikal chuka hai.",
    hi: "वह दिन निकल चुका है।", ta: "அந்த நாள் கடந்துவிட்டது.",
  },
  slot_gone: {
    en: "It is too late for that time today.", hinglish: "Aaj us time ke liye der ho chuki hai.",
    hi: "आज उस समय के लिए देर हो चुकी है।", ta: "இன்று அந்த நேரத்திற்கு தாமதமாகிவிட்டது.",
  },
  offerInstead: {
    en: "Would {when} work instead? Reply YES, or tell us another time.",
    hinglish: "Uski jagah {when} chalega? HAAN likhein, ya doosra time bata dijiye.",
    hi: "उसकी जगह {when} चलेगा? हाँ लिखें, या दूसरा समय बताइए।",
    ta: "அதற்குப் பதிலாக {when} சரியா? ஆம் என அனுப்புங்கள், அல்லது வேறு நேரம் சொல்லுங்கள்.",
  },
  confirmHead: { en: "Let me check I have this right:", hinglish: "Ek baar check kar lete hain:", hi: "एक बार जाँच लेते हैं:", ta: "ஒருமுறை சரிபார்க்கிறேன்:" },
  lineWhen: { en: "Delivery: {when}", hinglish: "Delivery: {when}", hi: "डिलीवरी: {when}", ta: "டெலிவரி: {when}" },
  lineAddress: { en: "Address: {address}", hinglish: "Address: {address}", hi: "पता: {address}", ta: "முகவரி: {address}" },
  linePrepaid: {
    en: "Payment: switch from cash to online, ₹{amount}", hinglish: "Payment: cash ki jagah online, ₹{amount}",
    hi: "भुगतान: नकद की जगह ऑनलाइन, ₹{amount}", ta: "கட்டணம்: ரொக்கத்திற்குப் பதில் ஆன்லைன், ₹{amount}",
  },
  confirmTail: { en: "Is this correct? Reply YES or tell me what to change.", hinglish: "Kya yeh sahi hai? HAAN likhein, ya kya badalna hai bata dijiye.", hi: "क्या यह सही है? हाँ लिखें, या बताइए क्या बदलना है।", ta: "இது சரியா? ஆம் என அனுப்புங்கள், அல்லது என்ன மாற்ற வேண்டும் எனச் சொல்லுங்கள்." },
  addLandmark: { en: "A landmark helps the courier, so add one if you can.", hinglish: "Landmark se courier ko madad milti hai, ho sake to bata dijiye.", hi: "लैंडमार्क से कूरियर को मदद मिलती है, हो सके तो बताइए।", ta: "அடையாளம் கூரியருக்கு உதவும், முடிந்தால் சொல்லுங்கள்." },
  confirmRto: {
    en: "Understood. I will send this {brand} order ({item}) back to the seller and we will not try again. Should I go ahead? Reply YES. If someone at home ordered it and you want it, tell us a day instead.",
    hinglish: "Theek hai. Main yeh {brand} order ({item}) seller ko wapas bhej dunga aur hum dobara nahi aayenge. Kar doon? HAAN likhein. Agar ghar mein kisi ne mangwaya ho aur chahiye, to din bata dijiye.",
    hi: "ठीक है। मैं यह {brand} ऑर्डर ({item}) विक्रेता को वापस भेज दूँगा और हम दोबारा नहीं आएँगे। कर दूँ? हाँ लिखें। अगर घर में किसी ने मंगवाया हो और चाहिए, तो दिन बताइए।",
    ta: "சரி. இந்த {brand} ஆர்டரை ({item}) விற்பனையாளருக்குத் திருப்பி அனுப்புவேன், மீண்டும் வர மாட்டோம். செய்யலாமா? ஆம் என அனுப்புங்கள். வீட்டில் யாராவது ஆர்டர் செய்து, வேண்டும் என்றால், நாளைச் சொல்லுங்கள்.",
  },
  booked: {
    en: "Done. Your delivery is booked for {when}.", hinglish: "Ho gaya. Aapki delivery {when} ke liye book hai.",
    hi: "हो गया। आपकी डिलीवरी {when} के लिए बुक है।", ta: "முடிந்தது. உங்கள் டெலிவரி {when} பதிவு செய்யப்பட்டது.",
  },
  cashReady: { en: "Please keep ₹{amount} in cash ready.", hinglish: "Kripya ₹{amount} cash ready rakhein.", hi: "कृपया ₹{amount} नकद तैयार रखें।", ta: "₹{amount} ரொக்கத்தைத் தயாராக வைத்திருங்கள்." },
  addressSaved: { en: "Your address is updated: {address}.", hinglish: "Aapka address update ho gaya: {address}.", hi: "आपका पता अपडेट हो गया: {address}।", ta: "உங்கள் முகவரி புதுப்பிக்கப்பட்டது: {address}." },
  prepaidDone: {
    en: "Your order is switched to online payment. Pay ₹{amount} here: {link}", hinglish: "Aapka order online payment par ho gaya. ₹{amount} yahan pay karein: {link}",
    hi: "आपका ऑर्डर ऑनलाइन भुगतान पर हो गया। ₹{amount} यहाँ भुगतान करें: {link}", ta: "உங்கள் ஆர்டர் ஆன்லைன் கட்டணத்திற்கு மாற்றப்பட்டது. ₹{amount} இங்கே செலுத்துங்கள்: {link}",
  },
  prepaidDoneNoLink: {
    en: "Your order is switched to online payment of ₹{amount}. You will get the payment link shortly.", hinglish: "Aapka order ₹{amount} ke online payment par ho gaya. Payment link jaldi mil jayega.",
    hi: "आपका ऑर्डर ₹{amount} के ऑनलाइन भुगतान पर हो गया। भुगतान लिंक जल्दी मिल जाएगा।", ta: "உங்கள் ஆர்டர் ₹{amount} ஆன்லைன் கட்டணத்திற்கு மாற்றப்பட்டது. கட்டண லிங்க் விரைவில் வரும்.",
  },
  rtoDone: {
    en: "Done. The order is going back to the seller and we will not attempt delivery again.", hinglish: "Ho gaya. Order seller ko wapas ja raha hai, ab delivery ki koshish nahi hogi.",
    hi: "हो गया। ऑर्डर विक्रेता को वापस जा रहा है, अब डिलीवरी की कोशिश नहीं होगी।", ta: "முடிந்தது. ஆர்டர் விற்பனையாளருக்குத் திரும்பிச் செல்கிறது, இனி டெலிவரி முயற்சி இருக்காது.",
  },
  alreadyBooked: {
    en: "Your delivery is already booked for {when}.", hinglish: "Aapki delivery pehle se {when} ke liye book hai.",
    hi: "आपकी डिलीवरी पहले से {when} के लिए बुक है।", ta: "உங்கள் டெலிவரி ஏற்கனவே {when} பதிவு செய்யப்பட்டுள்ளது.",
  },
  alreadyRto: {
    en: "This order is already marked to go back to the seller.", hinglish: "Yeh order pehle hi seller ko wapas bhejne ke liye mark ho chuka hai.",
    hi: "यह ऑर्डर पहले ही विक्रेता को वापस भेजने के लिए दर्ज है।", ta: "இந்த ஆர்டர் ஏற்கனவே விற்பனையாளருக்குத் திருப்பி அனுப்பப் பதிவு செய்யப்பட்டுள்ளது.",
  },
  changeToDesk: {
    en: "I cannot change a booking myself, so I have passed your request to our team. They will reply here.", hinglish: "Booking main khud nahi badal sakta, isliye aapki request hamari team ko de di hai. Woh yahin reply karenge.",
    hi: "बुकिंग मैं खुद नहीं बदल सकता, इसलिए आपका अनुरोध हमारी टीम को दे दिया है। वे यहीं जवाब देंगे।", ta: "பதிவை நானே மாற்ற முடியாது, எனவே உங்கள் கோரிக்கையை எங்கள் குழுவிடம் கொடுத்துள்ளேன். அவர்கள் இங்கேயே பதிலளிப்பார்கள்.",
  },
  toDesk: {
    en: "I have passed this to our support team. A person will reply to you here.", hinglish: "Maine yeh hamari support team ko de diya hai. Team ka koi vyakti aapko yahin reply karega.",
    hi: "मैंने यह हमारी सपोर्ट टीम को दे दिया है। टीम का कोई व्यक्ति आपको यहीं जवाब देगा।", ta: "இதை எங்கள் ஆதரவு குழுவிடம் கொடுத்துள்ளேன். ஒருவர் இங்கேயே பதிலளிப்பார்.",
  },
  slowSystem: {
    en: "I have noted this, but our system is slow right now. I will confirm here as soon as it is done. You do not need to send it again.", hinglish: "Maine note kar liya hai, lekin abhi system slow hai. Hote hi yahin confirm karunga. Dobara bhejne ki zaroorat nahi.",
    hi: "मैंने नोट कर लिया है, लेकिन अभी सिस्टम धीमा है। होते ही यहीं पुष्टि करूँगा। दोबारा भेजने की ज़रूरत नहीं।", ta: "குறித்துக் கொண்டேன், ஆனால் எங்கள் சிஸ்டம் இப்போது மெதுவாக உள்ளது. முடிந்தவுடன் இங்கே உறுதி செய்கிறேன். மீண்டும் அனுப்பத் தேவையில்லை.",
  },
  badPincode: {
    en: "{pin} is not a valid pincode. Please send the 6-digit pincode.", hinglish: "{pin} sahi pincode nahi hai. 6-digit pincode bhej dijiye.",
    hi: "{pin} सही पिनकोड नहीं है। कृपया 6 अंकों का पिनकोड भेजिए।", ta: "{pin} சரியான பின்கோடு அல்ல. 6 இலக்க பின்கோடை அனுப்புங்கள்.",
  },
  askPincode: {
    en: "Please also send the 6-digit pincode.", hinglish: "6-digit pincode bhi bhej dijiye.",
    hi: "कृपया 6 अंकों का पिनकोड भी भेजिए।", ta: "6 இலக்க பின்கோடையும் அனுப்புங்கள்.",
  },
  askHouse: {
    en: "Please also send the house number and area.", hinglish: "House number aur area bhi bhej dijiye.",
    hi: "कृपया मकान नंबर और इलाका भी भेजिए।", ta: "வீட்டு எண்ணையும் பகுதியையும் அனுப்புங்கள்.",
  },
  notServiceable: {
    en: "We do not deliver to pincode {pin}. Please check it, or send another address where we can deliver.", hinglish: "Pincode {pin} par hum deliver nahi karte. Ek baar check kar lijiye, ya koi doosra address bhej dijiye.",
    hi: "पिनकोड {pin} पर हम डिलीवरी नहीं करते। कृपया जाँच लें, या कोई दूसरा पता भेजिए।", ta: "பின்கோடு {pin} க்கு நாங்கள் டெலிவரி செய்வதில்லை. சரிபார்க்கவும், அல்லது வேறு முகவரியை அனுப்புங்கள்.",
  },
  noPromise: {
    en: "I cannot offer a discount or a refund. I can book a new delivery, or send the order back.", hinglish: "Main discount ya refund nahi de sakta. Main nayi delivery book kar sakta hoon, ya order wapas bhej sakta hoon.",
    hi: "मैं छूट या रिफंड नहीं दे सकता। मैं नई डिलीवरी बुक कर सकता हूँ, या ऑर्डर वापस भेज सकता हूँ।", ta: "என்னால் தள்ளுபடி அல்லது ரீஃபண்ட் தர முடியாது. புதிய டெலிவரி பதிவு செய்யலாம், அல்லது ஆர்டரைத் திருப்பி அனுப்பலாம்.",
  },
  whichOne: { en: "Which would you like?", hinglish: "Aap kya chahenge?", hi: "आप क्या चाहेंगे?", ta: "எது வேண்டும்?" },
  sorryBye: {
    en: "I am sorry for the trouble. I will not take more of your time. If you need help with this order, reply HELP and our support team will assist you.", hinglish: "Pareshani ke liye maaf kijiye. Main aapka aur time nahi lunga. Is order mein madad chahiye ho to HELP likhein, hamari support team madad karegi.",
    hi: "परेशानी के लिए माफ़ कीजिए। मैं आपका और समय नहीं लूँगा। इस ऑर्डर में मदद चाहिए हो तो HELP लिखें, हमारी सपोर्ट टीम मदद करेगी।", ta: "சிரமத்திற்கு மன்னிக்கவும். உங்கள் நேரத்தை மேலும் எடுக்க மாட்டேன். இந்த ஆர்டருக்கு உதவி வேண்டுமென்றால் HELP என அனுப்புங்கள், எங்கள் ஆதரவு குழு உதவும்.",
  },
  optedOut: {
    en: "You are opted out. We will not message you again.", hinglish: "Aapko opt out kar diya gaya hai. Hum aapko dobara message nahi karenge.",
    hi: "आपके लिए संदेश बंद कर दिए गए हैं। हम आपको दोबारा संदेश नहीं भेजेंगे।", ta: "உங்களுக்கான செய்திகள் நிறுத்தப்பட்டன. இனி உங்களுக்கு செய்தி அனுப்ப மாட்டோம்.",
  },
  offTopic: { en: "I can only help with your delivery.", hinglish: "Main sirf aapki delivery mein madad kar sakta hoon.", hi: "मैं केवल आपकी डिलीवरी में मदद कर सकता हूँ।", ta: "உங்கள் டெலிவரி பற்றி மட்டுமே என்னால் உதவ முடியும்." },
  unclear: { en: "Sorry, I did not understand that.", hinglish: "Maaf kijiye, main samajh nahi paya.", hi: "माफ़ कीजिए, मैं समझ नहीं पाया।", ta: "மன்னிக்கவும், எனக்குப் புரியவில்லை." },
  whatToChange: { en: "No problem. What should I change?", hinglish: "Koi baat nahi. Kya badalna hai?", hi: "कोई बात नहीं। क्या बदलना है?", ta: "பரவாயில்லை. என்ன மாற்ற வேண்டும்?" },
  wantOrReturn: { en: "Would you like us to deliver it again, or send it back?", hinglish: "Dobara deliver karein, ya wapas bhej dein?", hi: "दोबारा डिलीवर करें, या वापस भेज दें?", ta: "மீண்டும் டெலிவரி செய்யலாமா, அல்லது திருப்பி அனுப்பலாமா?" },
  welcome: { en: "You are welcome.", hinglish: "Aapka swagat hai.", hi: "आपका स्वागत है।", ta: "நன்றி, மகிழ்ச்சி." },
  payChoice: {
    en: "Would you like to pay online with a link, or keep cash ready and pick a new day?", hinglish: "Link se online pay karenge, ya cash ready rakhkar naya din chunenge?",
    hi: "लिंक से ऑनलाइन भुगतान करेंगे, या नकद तैयार रखकर नया दिन चुनेंगे?", ta: "லிங்க் மூலம் ஆன்லைனில் செலுத்துவீர்களா, அல்லது பணத்தைத் தயாராக வைத்து புதிய நாளைத் தேர்வு செய்வீர்களா?",
  },
  infoOrder: { en: "It is your {brand} order: {item}, {pay}.", hinglish: "Yeh aapka {brand} order hai: {item}, {pay}.", hi: "यह आपका {brand} ऑर्डर है: {item}, {pay}।", ta: "இது உங்கள் {brand} ஆர்டர்: {item}, {pay}." },
  payCod: { en: "₹{amount} cash on delivery", hinglish: "₹{amount} cash on delivery", hi: "₹{amount} कैश ऑन डिलीवरी", ta: "₹{amount} டெலிவரியின் போது ரொக்கம்" },
  payOnline: { en: "₹{amount} to be paid online", hinglish: "₹{amount} online pay karna hai", hi: "₹{amount} ऑनलाइन भुगतान", ta: "₹{amount} ஆன்லைன் கட்டணம்" },
  infoWho: {
    en: "I am an automated assistant from Dellivery, the courier delivering your {brand} order. Reply HELP to reach a person.", hinglish: "Main Dellivery ka automated assistant hoon. Hum aapka {brand} order deliver kar rahe hain. Kisi vyakti se baat karne ke liye HELP likhein.",
    hi: "मैं Dellivery का ऑटोमेटेड असिस्टेंट हूँ। हम आपका {brand} ऑर्डर डिलीवर कर रहे हैं। किसी व्यक्ति से बात करने के लिए HELP लिखें।", ta: "நான் Dellivery-யின் தானியங்கி உதவியாளர். உங்கள் {brand} ஆர்டரை நாங்கள் டெலிவரி செய்கிறோம். ஒரு நபரிடம் பேச HELP என அனுப்புங்கள்.",
  },
  reminder: {
    en: "A quick reminder about your {brand} order ({item}). Reply here if you still want it. If we do not hear from you, our team will follow up.", hinglish: "Aapke {brand} order ({item}) ke baare mein ek reminder. Chahiye ho to yahin reply kijiye. Jawab na mila to hamari team sampark karegi.",
    hi: "आपके {brand} ऑर्डर ({item}) के बारे में एक रिमाइंडर। चाहिए हो तो यहीं जवाब दीजिए। जवाब न मिला तो हमारी टीम संपर्क करेगी।", ta: "உங்கள் {brand} ஆர்டர் ({item}) பற்றிய ஒரு நினைவூட்டல். வேண்டும் என்றால் இங்கே பதிலளியுங்கள். பதில் இல்லை என்றால் எங்கள் குழு தொடர்பு கொள்ளும்.",
  },
  callHint: {
    en: "Say STOP if you do not want any more messages.", hinglish: "Message nahi chahiye to STOP boliye.",
    hi: "संदेश नहीं चाहिए तो STOP बोलिए।", ta: "செய்திகள் வேண்டாம் என்றால் STOP எனச் சொல்லுங்கள்.",
  },
} satisfies Record<string, T>;
export type Line = keyof typeof SAY;

export const say = (line: Line, lang: Lang, v?: Record<string, string | number>): string => fill(SAY[line], lang, v);
export const sayNeed = (need: AddressNeed, lang: Lang): string => NEED[need][lang];

export function opener(f: Facts, lang: Lang, need: AddressNeed, opts: { warm?: boolean } = {}): string {
  const v = { name: f.firstName, brand: f.brand, item: f.item, amount: f.amount, need: NEED[need][lang] };
  const hello = fill(HELLO, lang, v) + (opts.warm ? " 👋" : "");
  return `${hello} ${fill(OPENER[f.reason], lang, v)}\n${STOP_HINT[lang]}`;
}

export const hello = (lang: Lang, name: string): string => fill(HELLO, lang, { name });

/** The first thing said on a voice call. If the customer had already replied, it picks up where the chat stopped. */
export function callOpener(f: Facts, lang: Lang, need: AddressNeed, lastQuestion: string | null): string {
  const v = { name: f.firstName, brand: f.brand, item: f.item, amount: f.amount, need: NEED[need][lang] };
  return `${fill(HELLO, lang, v)} ${lastQuestion ?? fill(OPENER[f.reason], lang, v)}\n${say("callHint", lang)}`;
}

/** For the promise test: every template in every language. */
export const ALL_TEMPLATES: string[] = [OPENER, NEED, SAY, { HELLO, STOP_HINT }]
  .flatMap((g) => Object.values(g as Record<string, T>)).flatMap((t) => Object.values(t));
