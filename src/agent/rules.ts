import { parseAddress } from "./address.ts";
import { slotForHour, type DayRef } from "./dates.ts";
import { detectLang, normalise, word } from "./text.ts";
import { NOTHING, type Understanding } from "./understand.ts";

/**
 * STOP is a legal instruction, so it is decided here and never by a model.
 * "Stop wasting my time" is anger, not an opt-out, and "near the bus stop" is an address.
 */
const OPT_OUT = [
  /^[\s"'*.!]*(?:please |pls |plz )?(?:stop|unsubscribe|opt[ -]?out|स्टॉप|ஸ்டாப்)(?: (?:please|pls|plz|it|this|now|all|karo|kar do|करो|करें))?[\s"'*.!]*$/iu,
  word("stop (?:sending|messaging|texting|contacting|calling|spamming|disturbing|bothering|bhejna|bhejo|message|messages|msg|msgs|sms|whatsapp|these|the messages|all messages)"),
  word("(?:do not|don't|dont|never) (?:message|msg|text|contact|call|whatsapp|sms|ping|write to)(?: me| us)?(?: again| anymore| any more)?"),
  word("(?:no more|stop all) (?:messages|msgs|texts|calls|sms)"),
  word("(?:remove|delete) (?:me|my number)(?: from (?:the |your |this )?(?:list|database))?"),
  word("unsubscribe|opt me out"),
  word("(?:message|msg|messages|sms|call|phone|contact|whatsapp)(?: karna| bhejna| krna)? (?:mat (?:karo|karna|kro|bhejo|bhejna|kijiye)|band (?:karo|kar do|kro|kijiye))"),
  word("(?:mat|na) (?:bhejo|bhejna) (?:message|msg|sms)"),
  // "Koi message nahi chahiye" is about the messages. Not calls: "call nahi chahiye, message pe baat karo".
  word("(?:koi |aur |ek bhi )?(?:message|messages|msg|msgs|sms)(?: bhi)? (?:nahi|nahin|nhi) (?:chahiye|chaiye|chahie|bhejna|bhejo)"),
  word("(?:मैसेज|संदेश|सन्देश|मेसेज|एसएमएस|कॉल|फोन|संपर्क)(?: भेजना| करना)? (?:मत (?:भेजो|भेजिए|भेजना|करो|करिए|कीजिए|करना)|बंद (?:करो|करें|कर दो|कीजिए|कर दीजिए))"),
  word("(?:मेसेज|मैसेज|संदेश) (?:नहीं चाहिए|न भेजें|ना भेजें)"),
  /(?:மெசேஜ்|செய்தி|குறுஞ்செய்தி|அழைப்பு|மேசேஜ்|தொடர்பு(?:\s*கொள்ள)?)[\p{L}\p{M}]*\s+(?:அனுப்ப\s*வேண்டாம்|அனுப்பாதீர்கள்|அனுப்பாதே|வேண்டாம்|நிறுத்து[\p{L}\p{M}]*)/iu,
  word("(?:message|msg) (?:anuppa ?venda?m|anupadhinga|anuppadhinga|panna ?venda?m|panadhinga)"),
];
export const isOptOut = (raw: string): boolean => {
  const t = normalise(raw);
  return OPT_OUT.some((re) => re.test(t));
};

type Hit = Partial<Understanding>;
type Rule = [RegExp, Hit | ((m: RegExpMatchArray, u: Understanding) => Hit)];

const EN_DAYS = ["sun(?:day)?", "mon(?:day)?", "tue(?:s|sday)?", "wed(?:nesday)?", "thu(?:rs?|rsday)?", "fri(?:day)?", "sat(?:urday)?"];
const HI_DAYS = ["ravivaar|raviwar|ravivar|itwaar|itwar|रविवार|इतवार", "somvaar|somwar|somvar|सोमवार", "mangalvaar|mangalwar|mangalvar|मंगलवार|मंगल", "budhvaar|budhwar|budhvar|बुधवार|बुध", "guruvaar|guruwar|guruvar|veervaar|गुरुवार|गुरूवार", "shukravaar|shukrawar|shukravar|शुक्रवार", "shanivaar|shaniwar|shanivar|शनिवार"];
const TA_DAYS = ["ஞாயிற|ஞாயிறு|nyayiru|gnayiru", "திங்கள்|திங்கட்|thingal", "செவ்வாய்|sevvai", "புதன்|budhan|pudhan", "வியாழன்|வியாழக்|viyazhan", "வெள்ளி|velli", "சனி|sani"];
const weekday = (i: number): Rule => [
  new RegExp(`(?<![\\p{L}\\p{M}])(?:(?:this|coming|next|on|is) )?(?:${EN_DAYS[i]}|${HI_DAYS[i]})(?![\\p{L}\\p{M}])(?: ko| को)?|(?<![\\p{L}\\p{M}])(?:${TA_DAYS[i]})[\\p{L}\\p{M}]*(?:\\s?கிழமை[\\p{L}\\p{M}]*)?`, "iu"),
  { day: { kind: "weekday", weekday: i } },
];
const offset = (days: number): Hit => ({ day: { kind: "offset", days } });

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/** Only read right after a number: "मई" and "மே" are too short to trust alone. */
const SCRIPT_MONTHS: [RegExp, string][] = [
  [/जनवरी|ஜனவரி/u, "jan"], [/फ[़]?रवरी|பிப்ரவரி/u, "feb"], [/मार्च|மார்ச்/u, "mar"], [/अप्रैल|ஏப்ரல்/u, "apr"], [/मई|மே/u, "may"], [/जून|ஜூன்/u, "jun"],
  [/जुलाई|ஜூலை/u, "jul"], [/अगस्त|ஆகஸ்ட்/u, "aug"], [/सितंबर|सितम्बर|செப்டம்பர்/u, "sep"], [/अक्टूबर|अक्तूबर|அக்டோபர்/u, "oct"], [/नवंबर|नवम्बर|நவம்பர்/u, "nov"], [/दिसंबर|दिसम्बर|டிசம்பர்/u, "dec"],
];
const latinMonths = (t: string): string =>
  SCRIPT_MONTHS.reduce((x, [name, en]) => x.replace(new RegExp(`(\\d{1,2})\\s*(?:${name.source})(?![\\p{L}\\p{M}])`, "gu"), `$1 ${en}`), t);
const MONTH = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const monthNo = (s: string) => MONTHS.indexOf(s.slice(0, 3).toLowerCase()) + 1;
const HOUR = "(?:(?:around|after|before|by|at|post|till|until) )?(\\d{1,2})(?:[:.]\\d{2})?";
const HALF = "(a\\.?m\\.?|p\\.?m\\.?)";
const TA_SUFFIX = "[\\p{L}\\p{M}]*";
const half = (s?: string) => (s ? (s.toLowerCase().startsWith("a") ? ("am" as const) : ("pm" as const)) : undefined);

/**
 * Applied in order. Each match is cut out of the message, so whatever is left at the end is
 * text we did not understand. Specific phrases come before the words they contain.
 */
const RULES: Rule[] = [
  // --- bargaining: checked first so "10% discount do toh kal le lunga" is not a booking ---
  [word("(?:give|offer|get|want|need|apply)?(?: me)?(?: a| an| some| any)?\\s*(?:\\d+\\s*(?:%|percent|rs|rupees|/-)?\\s*)?(?:discount|disc|cashback|cash back|coupon|voucher|compensation|rebate|refund|free delivery|money back|less price)(?: do| de do| dedo| milega| chahiye| kar do| please)*"), { bargain: true }],
  [word("(?:छूट(?! (?:गया|गई|गयी|गए))|डिस्काउंट|रिफंड|कैशबैक|मुआवजा|पैसे वापस)(?: दो| दीजिए| चाहिए| मिलेगी| मिलेगा| दे दो)*"), { bargain: true }],
  [/(?<![\p{L}\p{M}])(?:தள்ளுபடி|ரீஃபண்ட்|டிஸ்கவுண்ட்|பணத்தை திருப்பி|பணம் திரும்ப|இழப்பீடு)[\p{L}\p{M}]*/iu, { bargain: true }],
  [word("(?:paise|price|rate|amount) (?:kam|thoda kam|less|reduce)(?: karo| kar do| kardo)?|(?:reduce|lower|cut) (?:the )?(?:price|amount|rate)|sasta (?:karo|kar do|do)"), { bargain: true }],

  // --- never ordered / does not want it ---
  [word("(?:i |we )?(?:have |had |'ve )?(?:never|did not|didn't|didnt|haven't|have not|not) (?:order(?:ed)?|place(?:d)?|book(?:ed)?|bought|buy)(?: (?:this|it|any|anything|that|such|the|an|a|order|item|product|parcel))*|not (?:my|mine) (?:order|parcel)|(?:this is )?not my order|wrong person|wrong number"), { refuses: true, notOrdered: true }],
  [word("(?:maine|mene|main ne|humne|hamne)?\\s*(?:ye |yeh |koi |kuch |aisa |is |to |toh )*(?:order|book|mangwaya|mangaya)(?: hi| to| toh)? (?:nahi|nahin|nai|nhi)(?: kiya| kia| ki| tha| kiya tha| mangwaya)*|(?:nahi|nahin|nhi) (?:mangwaya|mangaya|order kiya)|mera order nahi(?: hai)?"), { refuses: true, notOrdered: true }],
  [word("(?:मैंने|मैने|हमने)?\\s*(?:यह |ये |कोई |ऐसा )*(?:ऑर्डर|आर्डर|बुक)(?: ही)? (?:नहीं|नही)(?: किया| की| दिया| था| है)*|(?:नहीं|नही) मंगवाया|मेरा ऑर्डर (?:नहीं|नही)(?: है)?"), { refuses: true, notOrdered: true }],
  [/(?:நான்\s+)?(?:இதை\s+|இந்த\s+|எதையும்\s+)*(?:ஆர்டர்|ஆர்டரை)\s+(?:செய்யவில்லை|செய்யல|பண்ணல|பண்ணவில்லை|கொடுக்கவில்லை|போடவில்லை)|என்\s+ஆர்டர்\s+இல்லை/iu, { refuses: true, notOrdered: true }],
  [word("(?:naan )?(?:idha |indha )?order (?:pannala|pannalai|panala|seyyavillai|podala)"), { refuses: true, notOrdered: true }],

  [word("(?:i |we )?(?:do not|don't|dont|no longer|not) (?:want|need|require)(?: (?:it|this|that|the|order|parcel|product|item|any|anymore|any more|now|delivery))*|not interested(?: anymore| any more)?|(?:please )?(?:(?<!(?:will|'ll|shall|i|we|once|when|till|until|after|before) )return|cancel|reject)(?: (?:it|this|the|my|order|parcel|product|item|please|now|back|to seller))*|(?:take|send) (?:it |this |the parcel |the order )?back|changed my mind"), { refuses: true }],
  [word("(?:ab |mujhe |hume |humko |ye |yeh |abhi )*(?:nahi|nahin|nai|nhi) (?:chahiye|chaiye|chahie|lena|lunga|lungi|mangta|leni)(?: hai| ab| mujhe| ye| yeh)*|(?:order |parcel |ise |isko )?(?:cancel|(?<!(?:will|'ll|shall|i|we|once|when|till|until|after|before) )return|(?:wapas|vapas|vapis|wapis)(?= (?:kar|karo|karna|kardo|do|le|jao|jaiye|bhej|bhejo|dijiye|kijiye|chahiye|karwa|please)(?![\\p{L}])))(?: (?:kar|karo|karna|kardo|do|le|jao|jaiye|bhej|bhejo|dijiye|kijiye|hai|chahiye|karwa|please))*"), { refuses: true }],
  [word("(?:अब |मुझे |हमें |यह |ये )*(?:नहीं|नही) (?:चाहिए|लेना|लूंगा|लूँगा|लूंगी|लूँगी)(?: है| अब)?|(?:ऑर्डर |आर्डर |इसे |पार्सल )?(?:रद्द|कैंसल|कैंसिल|वापस(?= (?:कर|करो|करें|कीजिए|दो|दीजिए|ले|जाइए|जाओ|जाएं|भेज|करना|करिए)(?![\\p{L}\\p{M}]))|रिटर्न)(?: (?:कर|करो|करें|कीजिए|दो|दीजिए|ले|जाइए|जाओ|जाएं|भेज|करना|है|करिए))*"), { refuses: true }],
  [/(?:இனி\s+|எனக்கு\s+|இது\s+|இப்போது\s+)*(?:வேண்டாம்|வேணாம்|தேவையில்லை)|(?:ஆர்டரை\s+|பார்சலை\s+)?(?:ரத்து|கேன்சல்)(?:\s+(?:செய்[\p{L}\p{M}]*|பண்ணு[\p{L}\p{M}]*))?|திருப்பி\s*(?:அனுப்[\p{L}\p{M}]*|எடு[\p{L}\p{M}]*)|திரும்ப\s+அனுப்[\p{L}\p{M}]*/iu, { refuses: true }],
  [word("(?:enakku |idhu |ini )*(?:vendaam|vendam|venam|venaam|vena|thevai ?illai)"), { refuses: true }],

  // --- how much? Read before payment, so "how much do I have to pay" is not a request to pay online ---
  [word("(?:how much|what(?: is|'s)? the (?:amount|price|cost|total)|what amount)(?: (?:is it|do i|should i|to pay|have to|need to|pay|is|the|for|this|it|cash|online))*|(?:kitna|kitne|kitni)(?: (?:paisa|paise|rupay|rupaye|amount|dena|hai|ka|pay|karna|hoga|total))*|(?:कितना|कितने|कितनी)(?: (?:पैसा|पैसे|रुपये|देना|है|देने|हैं|का|होगा|भुगतान))*"), { question: "amount" }],
  [/எவ்வளவு[\p{L}\p{M}]*(?:\s+(?:பணம்|ரூபாய்|கட்ட|வேண்டும்|தர))*/iu, { question: "amount" }],

  // --- payment ---
  [word("(?:can|could|may|shall|will) (?:i|we) (?:pay|do|make)(?: the| a| an)? ?(?:payment |it )?(?:online|by upi|via upi|with upi|by card|through upi|upi|gpay|phonepe|paytm)(?: instead| now| please)*"), { prepaid: true }],
  [word("(?:(?:please |pls |just )?(?:send|share|give|bhej|bhejo|de|dedo)(?: me| the| a| an| your)* )?(?:upi|payment|pay|online|gpay|g pay|google pay|phonepe|phone pe|paytm|qr|qr code|prepaid)(?: (?:link|payment|pay|id|qr|code|se|karna|karta|karti|karunga|karungi|kar|sakta|sakti|sakte|hoon|hun|hu|hai|kya|bhej|bhejo|bhejiye|do|de|dunga|dungi|dena|ka|ki|instead|now|please|option|karo|chahiye|only))*"), { prepaid: true }],
  [word("(?:i will|i'll|will|want to|like to|prefer to|wanna|can|let me) pay(?: it| now| online| by card| by upi| right now)*|(?:switch|change|convert)(?: it| this| me| order)? to (?:prepaid|online)|pay (?:online|now)|by card|debit card|credit card|net ?banking"), { prepaid: true }],
  [word("(?:क्या )?(?:मैं |हम )?(?:ऑनलाइन|यूपीआई|यू पी आई|UPI|गूगल पे|फोनपे|फोन पे|पेटीएम|प्रीपेड)(?: (?:भुगतान|पेमेंट|पे|कर|करना|सकता|सकती|सकते|हूँ|हूं|है|हैं|लिंक|का|की|से|भेज|भेजो|भेजिए|दो|दीजिए|दूंगा|दूँगा|दूंगी|चाहता|चाहती|करूंगा|करूँगा|करूंगी|करूँगी))*|(?:पेमेंट|भुगतान) लिंक(?: भेज| दो| दीजिए| भेजिए| भेजो)*"), { prepaid: true }],
  [/(?:ஆன்லைன|யுபிஐ|ஜிபே|கூகுள் பே|போன்பே|UPI|gpay)[\p{L}\p{M}]*(?:\s+(?:செலுத்[\p{L}\p{M}]*|கட்ட[\p{L}\p{M}]*|பணம்|பே|லிங்க்[\p{L}\p{M}]*|பேமெண்ட்[\p{L}\p{M}]*|அனுப்[\p{L}\p{M}]*|மூலம்|முடியுமா|பண்ண[\p{L}\p{M}]*))*|(?:பேமெண்ட்|கட்டண)\s*(?:லிங்க்|இணைப்பு)[\p{L}\p{M}]*(?:\s+அனுப்[\p{L}\p{M}]*)?/iu, { prepaid: true }],
  // Having had no cash is a reason, not a request.
  [word("(?:i |we )?(?:did not|didn't|didnt|do not|don't|dont|had|have) (?:have |had )?(?:no |any |enough )*(?:cash|money|change)(?: (?:ready|with me|then|that time|at home|on me))*|(?:no|without) cash|cash (?:was |is )?not (?:ready|available|there)|(?:cash|paise|paisa|nakad) (?:nahi|nahin|nhi)(?: (?:tha|thi|the|hai|hain|tab|us|time))*|(?:नकद|कैश|पैसे|पैसा|नगद) (?:नहीं|नही)(?: (?:था|थे|है|हैं))?"), {}],
  [/(?:பணம்|காசு|கேஷ்|ரொக்கம்)\s+(?:இல்லை|இல்ல|இல்லாமல்)/iu, {}],
  [word("(?:i will |i'll |will )?(?:keep|arrange|have|give|pay)(?: the)? (?:cash|in cash)(?: ready)?|cash (?:ready )?(?:rakhunga|rakhungi|rakh lunga|de dunga|de dungi|dunga|dungi|ready)(?: hai| rakhunga| rakhungi)?|cash on delivery|cod"), { wants: true, cash: true }],

  // --- clauses about the past, so "kal" and "ghar" in them are not read as a request ---
  [word("(?:kal|yesterday|कल)\\s[^,.!।?]*?(?:tha|thi|the|था|थी|थे|was|were|wasn't)"), {}],
  [word("(?:sorry |sory )?(?:i |we )?(?:was|were|had been)(?: not)? (?:at home|home|travelling|traveling|out|outside|away|busy|in (?:a )?(?:meeting|office)|at (?:work|office)|sleeping|driving|available|there|out of (?:town|station))(?: (?:that time|then|yesterday|today|that day))?|(?:i )?(?:wasn't|was not|weren't) (?:at home|home|there|available|in)|(?:i )?(?:missed|did not (?:get|see|receive)|didn't (?:get|see|receive|pick)) (?:the |your |a |any |his |up )*(?:call|calls|phone|delivery|message|courier|parcel)|(?:my |the )?phone was (?:off|switched off|on silent|silent|dead)|(?:no one|nobody) was (?:at )?home"), {}],
  [word("(?:main |mai |mein |me |hum )?(?:ghar|bahar|office|out of station|busy|travel|safar|meeting)(?: (?:pe|par|mein|me|se|kar|main|bahar|raha|rahi|rahe))* ?(?:nahi |nahin |nhi )?(?:tha|thi|the)|(?:mera )?(?:phone|fone|mobile|call) (?:band|off|switch off|silent|silent pe|miss|pick|uthaya|utha|nahi)(?: (?:nahi|ho|gaya|gya|kiya|paya|paaya|utha|uthaya|kar))* ?(?:tha|thi|gaya|gya|ho gaya|paya|kiya)?|koi ghar (?:pe |par )?nahi tha"), {}],
  [word("(?:मैं |हम )?(?:घर|बाहर|ऑफिस|यात्रा|व्यस्त|सफर)(?: (?:पर|में|से))?(?: (?:नहीं|नही))? (?:था|थी|थे)|(?:मेरा )?(?:फोन|मोबाइल) (?:बंद|साइलेंट|स्विच ऑफ|नहीं उठा|नहीं लगा)(?: (?:था|पर था|पाया|पाई))?|(?:कॉल|फोन) (?:मिस|नहीं उठा)(?: (?:हो गया|हो गई|पाया|पाई|सका|सकी))*"), {}],
  [/(?:நான்\s+)?(?:போன்|ஃபோன்|கால்|அழைப்பை?)\s+(?:எடுக்கவில்லை|எடுக்கல|எடுக்க முடியவில்லை|ஆஃப்|அணைந்[\p{L}\p{M}]*|பார்க்கவில்லை)(?:\s+(?:இருந்தது|ஆகியிருந்தது))?|(?:நான்\s+)?(?:வீட்டில்|ஊரில்)\s+(?:இல்லை|இல்ல|இருக்கவில்லை)|(?:நான்\s+)?(?:வெளியே|வெளியூரில்|பயணத்தில்)\s+(?:இருந்தேன்|இருந்தோம்)/iu, {}],

  // --- address is wrong, whether or not the new one is given ---
  [word("(?:the |my |this |your )?(?:delivery )?address (?:is |was )?(?:wrong|incorrect|incomplete|not correct|not right|old|changed)|wrong address|(?:change|update|correct|edit)(?: the| my| delivery)* address|(?:i have |i've )?(?:shifted|moved)(?: (?:house|home|to a new (?:house|place|address)))?|(?:mera |ye |yeh )?(?:address|pata) (?:galat|wrong|change|badal|badalna|purana|adhura)(?: (?:hai|tha|karna|karo|karwana|gaya|do|chahiye|kar))*|(?:मेरा |यह )?पता (?:गलत|बदल|बदलना|अधूरा|पुराना)(?: (?:है|था|गया|दो|दीजिए|करना))*|ghar ka (?:number|no) (?:missing|galat|nahi)(?: tha| hai)?"), { addressWrong: true }],
  [/(?:என்\s+|இந்த\s+)?முகவரி[\p{L}\p{M}]*\s+(?:தவறு|தவறானது|சரியில்லை|மாற்ற[\p{L}\p{M}]*|மாறிவிட்டது|முழுமையாக இல்லை)/iu, { addressWrong: true }],

  // --- wants a person ---
  [word("(?:i )?(?:want|need|like)?(?: to)? ?(?:can i |let me |please |connect me (?:to|with) |mujhe )*(?:(?:talk|speak|chat|connect)(?: (?:to|with))? )?(?:a |an |the |some |real |koi )*(?:human(?: being| agent)?|agent|executive|representative|customer care|customer support|support team|manager|supervisor|insaan|real person)(?: (?:se|baat|karni|karna|karao|karwao|karo|chahiye|hai|please))*|(?:talk|speak) (?:to|with) (?:someone|a person|somebody)|(?:kisi|kissi) se baat(?: (?:karni|karna|karao|karwao|karwa|hai|do))*|^help(?: me)?$|call me(?: back)?|mujhe call karo"), { human: true }],
  [word("(?:किसी|इंसान|एजेंट|आदमी|कस्टमर केयर|मैनेजर|अधिकारी)(?: (?:इंसान|व्यक्ति|आदमी|एजेंट))? से बात(?: (?:है|करनी|करना|करवाओ|कराइए|कराओ|चाहता|चाहती|हूँ|हूं))*|कस्टमर केयर|मुझे कॉल (?:करो|करें|कीजिए)"), { human: true }],
  [/(?:மனிதர்|ஏஜென்ட்|அதிகாரி|மேலாளர்|வாடிக்கையாளர் சேவை|யாரிடமாவது)[\p{L}\p{M}]*(?:\s+(?:பேச[\p{L}\p{M}]*|வேண்டும்|முடியுமா))*/iu, { human: true }],

  // --- needs a person even if they do not ask for one ---
  [word("(?:i )?(?:have |'ve )?already (?:received|got|been delivered|delivered|paid)(?: (?:it|this|the|my|parcel|order|for|product))*|i(?:'ve| have) (?:received|got|paid)(?: (?:it|this|the|my|parcel|order|for|already))*|(?:mil gaya|mil chuka|mil gya|deliver ho gaya|deliver ho chuka)(?: hai)?|मिल (?:गया|चुका)(?: है)?|(?:it is |it's |was |is )?(?:damaged|broken|defective|fake product|duplicate product|torn)|(?:courier|delivery)(?: boy| guy| man| wala| person)? (?:lied|is lying|jhooth|jhoot|never came|did not come|didn't come|aaya hi nahi|aaya nahi|was rude|misbehaved|asked for money)(?: (?:bol raha|bola|hai))*|(?:scam|fraud|cheating|police|consumer (?:court|forum)|legal action|complaint)"), { complaint: true }],

  // --- abuse ---
  [word("(?:you (?:people |guys |all )?(?:are |r )?)?(?:useless|idiots?|stupid|fools?|morons?|dumb|pathetic|rubbish|nonsense|bloody|bastards?|shit(?:ty)?|bullshit|crap|fuck(?:ing|ed)?(?: off| you)?|asshole|bitch|go to hell|shut up|get lost|worst(?: (?:company|service|people|courier))?|third class|hate you)(?: (?:people|company|service|idiots?|fellows?))*|stop wasting (?:my|our) time|(?:wast(?:e|ing) (?:of |my ))time|leave me alone"), { abusive: true }],
  [word("(?:tum log |tum |aap log |sab |saale |sale )*(?:bekaar|bekar|pagal|paagal|gadhe|gadha|ullu|bewakoof|bevkoof|chutiya|chutiye|harami|haramkhor|kutte|kutta|kamine|kamina|bhosdike|madarchod|behenchod|bc|mc|nikamme|ghatiya|bakwas|bakwaas|faltu|chor)(?: (?:ho|log|hai|hain|company|service|kya|kahin|ke))*|(?:dimaag|dimag|sar|sir) (?:mat|na)(?: khao| kharab karo| kha)?|(?:pareshan|tang|disturb) (?:mat|na) (?:karo|kar|kro|kariye)|baar baar (?:message|msg|call|phone)(?: (?:kyun|kyu|kyon|mat|karte|kar|rahe|ho|karo|aata|hai))*|bhaad (?:me|mein) jao"), { abusive: true }],
  [word("(?:तुम लोग |तुम |आप लोग |सब )*(?:बेकार|पागल|गधे|उल्लू|बेवकूफ|निकम्मे|घटिया|बकवास|हरामी|कुत्ते|कमीने|चोर|फालतू)(?: (?:हो|लोग|है|हैं|कंपनी|सर्विस|सेवा))*|(?:परेशान|तंग) मत (?:करो|कीजिए|करिए)|दिमाग (?:मत|न) (?:खाओ|खराब करो)|बार बार (?:मैसेज|कॉल|फोन)(?: (?:क्यों|मत|करते|कर|रहे|हो|करो))*"), { abusive: true }],
  [/(?:நீங்கள்\s+|நீங்க\s+)?(?:பயனற்ற|முட்டாள்|வீணா|மோசமான|கேவலமான|பைத்திய|திருட|அயோக்கிய|நாய்)[\p{L}\p{M}]*|தொல்லை\s+(?:செய்யா|பண்ணா|கொடுக்கா|தரா)[\p{L}\p{M}]*/iu, { abusive: true }],

  // --- off-topic ---
  [word("(?:what is |what's |who won |kaun |aaj |today's |the |tell me |a |play |sing )*(?:cricket|match|ipl|world cup|score|football|weather|mausam|news|joke|movie|film|song|gaana|gana|recipe|election|share market|stock price|bitcoin|horoscope|rashifal)(?: (?:kaun|jeeta|jita|jeetega|won|win|score|today|aaj|kya|hai|kaisa|sunao|batao|yesterday|kal|ka|the))*|(?:can you |please |ek |koi )*(?:recommend|suggest|accha|acha|good|best)(?: (?:me|a|an|the|some|good|best|nice|accha|acha))* (?:phone|mobile|laptop|restaurant|hotel|movie|book|tv)(?: (?:batao|bataiye|to buy|for me|please|konsa|hai))*|who (?:is|will be) the (?:pm|prime minister|president|cm)"), { offTopic: true }],
  [word("(?:आज |कल )?(?:का |की )?(?:मैच|क्रिकेट|मौसम|स्कोर|आईपीएल|फिल्म|गाना|चुटकुला|खबर)(?: (?:कौन|किसने|जीता|जीती|कैसा|है|क्या|का|सुनाओ|बताओ|बताइए))*|(?:कोई |एक )?अच्छा (?:फोन|मोबाइल)(?: (?:बताओ|बताइए))?"), { offTopic: true }],
  [/(?:இன்று\s+|இன்றைய\s+|நேற்று\s+)?(?:மேட்ச்|கிரிக்கெட்|வானிலை|ஸ்கோர்|படம்|பாட்டு|ஜோக்)[\p{L}\p{M}]*(?:\s+(?:யார்|ஜெயித்தார்[\p{L}\p{M}]*|வென்றார்[\p{L}\p{M}]*|என்ன|எப்படி|சொல்[\p{L}\p{M}]*))*|நல்ல\s+(?:போன்|மொபைல்)[\p{L}\p{M}]*(?:\s+சொல்[\p{L}\p{M}]*)?/iu, { offTopic: true }],

  // --- questions we can answer from the shipment ---
  [word("(?:what|which)(?: is| was|'s)?(?: (?:this|the|my|in|it))* ?(?:order|parcel|product|item|package)(?: (?:is this|about|is it|for|was it|exactly))*|what (?:did i order|is in (?:it|the parcel))|(?:kaun ?sa|kya|konsa|kis cheez ka) (?:order|parcel|saman|samaan|product)(?: (?:hai|tha|he|ka))*|(?:order|parcel) (?:me|mein) kya(?: hai)?|(?:कौन सा|क्या|किस चीज का) (?:ऑर्डर|पार्सल|सामान)(?: (?:है|था))?|(?:ऑर्डर|पार्सल) में क्या(?: है)?"), { question: "order" }],
  [/(?:என்ன|எந்த)\s+(?:ஆர்டர்|பார்சல்|பொருள்)[\p{L}\p{M}]*/iu, { question: "order" }],
  [word("who (?:is this|are you|r u|is it)|which company|where are you (?:calling|messaging) from|are you (?:a )?(?:bot|robot|human|real|ai)|(?:kaun|kon)(?: (?:ho|hai|bol|raha|rahe|hain|aap|tum))+|(?:aap|tum) (?:kaun|kon)(?: ho| hain| hai)?|(?:आप |तुम )?कौन (?:हो|हैं|है|बोल रहे हैं|बोल रहा है)"), { question: "who" }],
  [/(?:நீங்கள்\s+|நீங்க\s+)?யார்(?:\s+(?:நீங்கள்|நீங்க|பேசுவது|இது))?/iu, { question: "who" }],
  [word("when (?:will|is|are|can)(?: (?:it|my|the|you|parcel|order|be|delivery|come|deliver|delivered|arrive|coming|reach|i|get))*|where is(?: (?:my|the|it|parcel|order|package|delivery))*|kab(?: (?:aayega|aaega|ayega|tak|milega|aaoge|aa|raha|hai|deliver|hoga|aayegi))*|kahan (?:hai|h)(?: (?:mera|parcel|order))*|कब(?: (?:आएगा|आयेगा|तक|मिलेगा|आओगे|आएंगे|होगी))*"), { question: "when" }],
  [/எப்போது[\p{L}\p{M}]*(?:\s+(?:வரும்|வருவீர்கள்|கிடைக்கும்))+|எங்கே(?:\s+(?:என்|பார்சல்|ஆர்டர்))*/iu, { question: "when" }],

  // --- days. "Day after tomorrow" before "tomorrow"; negated days are thrown away ---
  [word("not (?:possible |available )?(?:today|tomorrow)|(?:today|tomorrow|kal|aaj|parso|कल|आज|परसों) (?:is |mein |ko |को )?(?:not possible|not available|not good|won't work|will not work|possible nahi|nahi|nahin|nhi|mat|नहीं|नही|मत)(?: (?:possible|hoga|ho|payega|paayega|aana|chalega|hai|होगा|आना|हो|पाएगा))*|(?:do not|don't|dont) (?:come|deliver) (?:today|tomorrow)"), {}],
  [word("(?:the )?day after tomorrow|day after|overmorrow|pars[ou]n?|परसों|परसो|naalaikku marunaal|nalaiku marunal|naalai marunaal|naalanniki|naalannaikku"), offset(2)],
  [/(?:நாளை[\p{L}\p{M}]*\s*மறு(?:நாள்|தினம்)[\p{L}\p{M}]*|மறுநாள்[\p{L}\p{M}]*|நாளன்னைக்கு|நாளான்னிக்கு)/iu, offset(2)],
  [word("(?:in|after) (?:3|three) days|(?:3|teen|tin) din(?: ke)?(?: baad| bad| mein| me)|(?:तीन|3) दिन (?:बाद|में|के बाद)|tarson|narson|नरसों|மூன்று நாட்கள்"), offset(3)],
  [word("(?:in|after) (?:2|two|a couple of) days|(?:2|do) din(?: ke)?(?: baad| bad| mein| me)|(?:दो|2) दिन (?:बाद|में|के बाद)"), offset(2)],
  [word("(?:in|after) (\\d+) days|(\\d+) din(?: ke)?(?: baad| bad)|(\\d+) दिन (?:बाद|के बाद)"), (m) => offset(Number(m[1] ?? m[2] ?? m[3]))],
  [word("(?:next|agle|agla) (?:week|month|hafte|hafta|mahine|mahina)|after (?:a|one) (?:week|month)|(?:ek|1) (?:week|hafte|hafta|mahine) (?:baad|bad)|अगले (?:हफ्ते|सप्ताह|महीने)|(?:एक )?हफ्ते बाद|அடுத்த (?:வாரம்|மாதம்)"), offset(7)],
  [word("tomorrow|tmrw|tmr|tomm?orr?ow|tommorow|kal|कल|naalaikku|nalaiku|naalaiku|nalaikku|naalai|nalai"), offset(1)],
  [/(?<![\p{L}\p{M}])நாளை[\p{L}\p{M}]*/iu, offset(1)],
  [word("(?:today|tonight|aaj|आज|innaiku|innikku|indru)(?: (?:hi|itself|only|ही|he))?"), offset(0)],
  [/(?<![\p{L}\p{M}])(?:இன்று|இன்னைக்கு|இன்றே|இன்றைக்கு)/iu, offset(0)],
  [word("asap|as soon as possible|immediately|right now|right away|urgent(?:ly)?|(?:jaldi|abhi|turant)(?: (?:se|jaldi|hi))*|जल्दी(?: से जल्दी)?|अभी|तुरंत|soon|earliest|உடனே|சீக்கிரம்"), { day: { kind: "asap" } }],
  [new RegExp(`(?<![\\p{L}\\p{N}/])(\\d{1,2})(?:st|nd|rd|th)?(?: of)? (${MONTH})(?![\\p{L}])`, "iu"), (m) => ({ day: { kind: "date", dom: Number(m[1]), month: monthNo(m[2]!) } })],
  [new RegExp(`(?<![\\p{L}\\p{N}])(${MONTH}) (\\d{1,2})(?:st|nd|rd|th)?(?![\\p{L}\\p{N}])`, "iu"), (m) => ({ day: { kind: "date", dom: Number(m[2]), month: monthNo(m[1]!) } })],
  [/(?<![\d/])(\d{1,2})[/-](\d{1,2})(?:[/-]\d{2,4})?(?![\d/])(?!\s*(?:am|pm|baje|बजे|மணி|o'?clock))/iu, (m) => {
    const [dom, month] = [Number(m[1]), Number(m[2])];
    return dom >= 1 && dom <= 31 && month >= 1 && month <= 12 ? { day: { kind: "date", dom, month } } : {};
  }],
  [word("(?:on )?(?:the )?(\\d{1,2})(?:st|nd|rd|th)|(\\d{1,2}) (?:tarikh|tareekh|तारीख|தேதி)(?: ko| को)?"), (m) => ({ day: { kind: "date", dom: Number(m[1] ?? m[2]) } })],
  ...[0, 1, 2, 3, 4, 5, 6].map(weekday),

  // --- slots ---
  [new RegExp(`(?<![\\p{L}\\p{N}])${HOUR}\\s*(?:-|to|se|and|से)\\s*(\\d{1,2})(?:[:.]\\d{2})?\\s*(?:${HALF}|baje|बजे|மணி${TA_SUFFIX}|o'?clock)`, "iu"), (m) => ({ slot: slotForHour(Number(m[1]), half(m[3])) })],
  [new RegExp(`(?<![\\p{L}\\p{N}])${HOUR}\\s*(?:${HALF}(?![\\p{L}])|baje|बजे|மணி${TA_SUFFIX}|o'?clock)(?: (?:ke baad|ke bad|tak|के बाद|तक|onwards|se pehle))?`, "iu"), (m) => ({ slot: slotForHour(Number(m[1]), half(m[2])) })],
  [word("(?:after|post|around|before|by) (\\d{1,2})(?! ?(?:days|din|week))|(\\d{1,2}) ke baad"), (m) => ({ slot: slotForHour(Number(m[1] ?? m[2])) })],
  [word("good (?:morning|afternoon|evening)"), { greeting: true }],
  [word("(?:in the |early |the )?(?:morning|mrng|mrning|subah|subeh|savere|saveray|सुबह|सवेरे|kaalai|kaalaila|kalaila)(?: (?:slot|time|mein|me|ko|में|को))*|before noon|forenoon"), { slot: "morning" }],
  [new RegExp(`(?<![\\p{L}\\p{M}])காலை${TA_SUFFIX}`, "iu"), { slot: "morning" }],
  [word("(?:in the |the )?(?:after ?noon|noon|dopahar|dopeher|dopehar|dupahar|lunch time|दोपहर|madhiyam|mathiyam)(?: (?:slot|time|mein|me|ko|में|को))*"), { slot: "afternoon" }],
  [new RegExp(`(?<![\\p{L}\\p{M}])(?:மதிய|பிற்பகல)${TA_SUFFIX}`, "iu"), { slot: "afternoon" }],
  [word("(?:in the |the |late )?(?:evening|evng|eve|night|shaam|sham|shyam|raat|शाम|रात|maalai|malai|maalaila|saayangalam|sayangalam)(?: (?:slot|time|mein|me|ko|में|को))*"), { slot: "evening" }],
  [new RegExp(`(?<![\\p{L}\\p{M}])(?:மாலை|சாயங்கால|சாயந்திர|இரவு)${TA_SUFFIX}`, "iu"), { slot: "evening" }],
  [word("any ?time|any slot|whole day|kabhi bhi|kisi bhi (?:time|samay)|कभी भी|किसी भी समय|எப்போது வேண்டுமானாலும்"), (_m, u) => ({ wants: true, slot: u.slot ?? "morning" })],

  // --- wants it, yes, no ---
  [word("(?:yes |haan |ya )?(?:i |we )?(?:still )?(?:want|need)(?: (?:it|this|my|the|order|parcel|delivery|product))*|(?:please |pls |plz |kindly |can you |could you )*(?:re-?)?(?:deliver|send|bring|come|schedule|book|attempt|try)(?: (?:it|again|the|my|parcel|order|to|me|please|delivery|a|for|once|more|on|by|at|over|only))*|(?:(?:mujhe|hume|humko) )?(?:order |parcel )?(?:chahiye|chaiye|chahie)(?: (?:hai|mujhe|tha))*|(?:le )?(?:lunga|lungi|loonga)|(?:bhej|bhijwa|bhijva|deliver|aa|le|la|dila)(?: (?:do|dena|dijiye|jao|jaiye|jana|kar|kardo|aao|dijiyega|karwa|karo|sakte|ho|hain|na))+|bhejo|bhejiye|bhejna|aao|aana|aaiye|works(?: for me)?|(?:i will |i'll |will )?(?:accept|take|receive)(?: it| the order| delivery)*|dobara|phir se|fir se"), { wants: true }],
  [word("(?:हाँ |हां )?(?:मुझे )?(?:चाहिए|चाहिये)(?: (?:है|था))?|(?:भेज|आ|ला|डिलीवर|पहुंचा|पहुँचा)(?: (?:दो|दीजिए|दीजिये|देना|जाइए|जाओ|जाना|कर|करें|करो|सकते|हैं))+|भेजो|भेजिए|भेजें|आइए|आइये|आना|आओ|(?:ले )?(?:लूंगा|लूँगा|लूंगी|लूँगी)|दोबारा|फिर से"), { wants: true }],
  [/(?<![\p{L}\p{M}])(?:(?:எனக்கு\s+)?(?:வேண்டும்|வேணும்)|(?:அனுப்பு|அனுப்பி|வாருங்|வாங்க|வரவும்|வரலாம்|வாரு|கொண்டு|டெலிவரி|கொடு)[\p{L}\p{M}]*(?:\s+(?:வாரு[\p{L}\p{M}]*|வாங்க[\p{L}\p{M}]*|செய்[\p{L}\p{M}]*|பண்ணு[\p{L}\p{M}]*|விடுங்கள்))?|மீண்டும்)/iu, { wants: true }],
  [word("vendum|venum|anuppunga|anupunga|vaanga|kudunga|kondu vaanga"), { wants: true }],
  [word("(?:that(?:'s| is| was)? |it(?:'s| is) |this is |all |looks |sounds )*(?:yes|yess+|yeah|yep|yup|yea|ya|sure|ok(?:ay)?|okk+|k|correct|right|confirm(?:ed)?|perfect|fine|good|great|done|go ahead|absolutely|of course|proceed|agreed?|exactly|do it|please do)(?: (?:please|that's|is|it|correct|right|fine|good|ok|sir|confirm|confirmed|do it|go ahead))*"), { affirm: true }],
  [/[👍👌✅🙏]+/u, { affirm: true }],
  [word("(?:ji |jee )?(?:haan|haa|han|haanji|hanji|hnji|hmm|sahi|theek|thik|thk|bilkul|zaroor|pakka|kar ?do|karo|kar dijiye|kijiye|accha|acha|achha)(?: (?:ji|hai|h|he|sahi|theek|thik|kar|do|karo|bhai|bhaiya|bilkul|haan))*"), { affirm: true }],
  [word("(?:जी |हाँ जी |हां जी )?(?:हाँ|हां|हा|सही|ठीक|बिल्कुल|बिलकुल|जरूर|पक्का|कर दो|कर दीजिए|कीजिए|अच्छा|जी)(?: (?:है|जी|सही|ठीक|कर|दो|दीजिए|हाँ|हां))*"), { affirm: true }],
  [/(?<![\p{L}\p{M}])(?:ஆம்|ஆமாம்|ஆமா|சரி|சரிதான்|சரியானது|ஓகே|உறுதி[\p{L}\p{M}]*|நல்லது|கண்டிப்பாக)(?![\p{L}\p{M}])/iu, { affirm: true }],
  [word("aama+|seri|sari|correct dhaan"), { affirm: true }],
  [word("no|nope|nah|not (?:correct|right|ok|okay|this|that)|wrong|incorrect|(?:nahi|nahin|nai|nhi|na|galat|mat)(?: (?:hai|h|bhai|ji|nahi|karo))*|(?:नहीं|नही|ना|गलत|मत)(?: (?:है|जी|करो|कीजिए))*|illai|illa"), { deny: true }],
  [/(?<![\p{L}\p{M}])(?:இல்லை|இல்ல|தவறு|கூடாது)(?![\p{L}\p{M}])/iu, { deny: true }],
  [word("thank(?:s| you)?(?: (?:so much|a lot|you|very much|bhai|sir))*|thnx|thx|tq|tysm|dhanyavaad|dhanyawad|shukriya|धन्यवाद|शुक्रिया"), { thanks: true }],
  [/நன்றி/iu, { thanks: true }],
  [word("hi+|hello+|hey+|helo|namaste|namaskar|नमस्ते|नमस्कार|vanakkam"), { greeting: true }],
  [/வணக்கம்/iu, { greeting: true }],
];

/** Politeness and glue. Leftovers made only of these do not count as "not understood". */
const FILLER = word(
  "please|pls|plz|plzz|kindly|sorry|sory|sir|madam|maam|ma'am|bro|brother|dear|bhai|bhaiya|bhaiyya|bhaisaab|didi|ji|jee|yaar|na|to|toh|bas|only|just|then|so|and|or|but|also|" +
  "the|a|an|is|it|its|it's|this|that|in|on|at|by|for|of|with|my|me|i|we|you|your|be|will|would|can|could|slot|time|delivery|parcel|order|now|actually|well|too|again|" +
  "instead|make|change|from|if|possible|better|prefer|let|us|am|are|not sure|mujhe|mera|meri|mere|main|mai|mein|ko|ka|ki|ke|kya|hai|hain|h|he|ho|hi|bhi|aur|ya|par|pe|se|abhi|ab|wala|wali|waala|liye|matlab|thoda|pehle|pehley|phir|fir|kar|karo|do|de|" +
  "जी|भाई|भैया|कृपया|प्लीज|माफ|कीजिए|कीजिये|को|का|की|के|में|मे|से|है|हैं|और|या|तो|भी|मुझे|मेरा|मेरी|मैं|यह|ये|ही|अब|पर|तक|पहले|फिर|सॉरी|क्षमा|करें|क्या|" +
  "தயவு|செய்து|மன்னிக்கவும்|நான்|என்|எனக்கு|அல்லது|மற்றும்|ஐயா|சார்|அண்ணா|தான்|அது|இது|அன்று|நேரம்|நேரத்தில்|naan|enakku|anna",
  "giu",
);

const ADDRESS_GLUE = word(
  "near|opposite|opp|behind|beside|next to|land ?mark|pin ?code|pin|ke (?:paas|samne|saamne|peeche|bagal mein|bagal)|के (?:पास|सामने|पीछे|बगल में)|पिन ?कोड|" +
  "new|naya|full|correct|right|sahi|address|pata|पता|सही|house|no|number|is|missing|tha|ghar|deliver|to",
  "giu",
);

/** Labels people of every language put around an address. */
const ADDRESS_LABEL = word("near|opp|opposite|behind|beside|landmark|pin ?code|pin|address|house|flat|no|city|sorry", "giu");

export interface RuleResult {
  u: Understanding;
  /** True when no meaningful words were left over and nothing conflicted. */
  explained: boolean;
}

export function understandByRules(raw: string, ctx: { expectingAddress?: boolean } = {}): RuleResult {
  const u: Understanding = { ...NOTHING, lang: detectLang(raw), source: "rules" };
  let text = latinMonths(normalise(raw));
  if (isOptOut(text)) return { u: { ...u, optOut: true }, explained: true };

  u.address = parseAddress(text, ctx.expectingAddress);
  if (u.address) {
    const a = u.address;
    // Cut the address out so "2nd Cross" is not read as the 2nd of the month.
    for (const v of [a.line1, a.landmark, a.badPincode]) if (v) text = text.replace(v, " ");
    // Everyone in India writes addresses in Latin letters, so an address alone does not mean "answer in English".
    if (u.lang === "en" && (text.replace(a.city ?? "", " ").replace(ADDRESS_LABEL, " ").match(/[a-z]{2,}/gi) ?? []).length < 2) u.lang = null;
    text = text
      .replace(/(?<!\d)[1-9]\d{2}[ -]?\d{3}(?!\d)/g, " ")
      .replace(ADDRESS_GLUE, " ")
      .replace(/(?:அருகில்|அருகே|எதிரில்|பின்கோடு|பின் கோடு|முகவரி|தவறு|சரியான)/gu, " ");
    if (a.city) text = text.replace(word(a.city, "giu"), " ");
  }

  const days: DayRef[] = [];
  const slots = new Set<string>();
  for (const [re, hit] of RULES) {
    // A phrase can appear twice ("yes yes"), so keep cutting until it is gone.
    for (let i = 0; i < 4; i++) {
      const m = text.match(re);
      if (!m?.[0].trim()) break;
      const h = typeof hit === "function" ? hit(m, u) : hit;
      if (h.day) days.push(h.day);
      if (h.slot) slots.add(h.slot);
      Object.assign(u, h.slot === null ? { ...h, slot: u.slot } : h);
      // The marker keeps words on either side from joining into a new phrase.
      text = text.replace(m[0], " | ");
    }
  }
  const leftovers = text.replace(FILLER, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const twoDays = new Set(days.map((d) => JSON.stringify(d))).size > 1 || slots.size > 1;
  // A refusal that comes with a delivery time contradicts itself. "I never ordered this" stays a refusal.
  const refusesButTimes = u.refuses && !u.notOrdered && (days.length > 0 || slots.size > 0);
  const conflicting = twoDays || refusesButTimes;

  if (u.day || u.slot) u.wants = true;
  if (u.refuses) u.wants = false;
  // Never guess which day was meant, and never send back a parcel someone gave a time for.
  // The LLM may sort it out; if not, the agent asks again.
  if (conflicting) {
    u.day = null;
    u.slot = null;
  }
  if (refusesButTimes) u.refuses = false;
  return { u, explained: leftovers === "" && !conflicting };
}
