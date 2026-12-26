import { normalizeAllergenList } from './allergens.js';
import type { DetectedLanguage, PreferredLanguage } from './constants.js';

const DEVANAGARI_REGEX = /[\u0900-\u097F]/;
const LATIN_WORD_REGEX = /[a-zA-Z]{2,}/;

// Devanagari digits ०-९ -> ASCII 0-9 (internal parsing only; never mutates original transcript)
function normalizeDigitsForParsing(text: string): string {
  return text.replace(/[\u0966-\u096F]/g, (ch) =>
    String(ch.charCodeAt(0) - 0x0966),
  );
}

// Unicode-safe token boundary helper (JS \b fails on Devanagari combining marks)
const UB_START = '(?:^|[\\s,.;:!?()₹"\'\\-])';
const UB_END = '(?=$|[\\s,.;:!?()₹"\'\\-])';
function uRegex(pattern: string, flags = 'iu'): RegExp {
  return new RegExp(`${UB_START}(?:${pattern})${UB_END}`, flags);
}

const HINGLISH_MARKERS =
  /\b(yaar|mujhe|mujhko|chahiye|chahie|dikhao|dikha|batao|karo|kar\s+do|mat\s+(?:karo|dena|daalo|dalna|daalna|bhejo|dikhao|lagao|add)|bina|ke\s+andar|andar|tak|teekha|tikha|meetha|mittha|jaldi|kitna|kam|zyada|shakahari|mansahari|anda|ande|moongfali|mungfali|doodh|dudh|thanda|garam|khana|khaana|naashta|nashta|nasta|dopahar|shaam|raat|mera|meri|mere|hamesha|roz|pichhla|pichla|kal|bhai|behen|nahi|nahin|haan|theek|thik|ruko|hatao|badlo|daal|daalo|dalna|daalna|mein|(?:cart|budget|menu|hindi|hinglish|plate|order|rupay|paisa|thali)\s+me|se\s+(?:kam|zyada|pehle|baad)|ko|aur|kuch|thoda|thodi|sasta|rupay|rupaye|wala|wali|wale|bhejo|chhod|chhodo|mangao|mangwao|isko|usse|usko|chaar|paanch|panch|(?:char|do|teen)\s+(?:plates?|masala|paneer|dosa|idli|vada|samosa|roti|naan|biryani|items?))\b/i;

const ALLERGEN_SYNONYMS: Array<{ canonical: string; latin: RegExp; devanagari: string }> = [
  {
    canonical: 'peanut',
    latin: /\b(moongfali|mungfali|singdana|peanut|peanuts)\b/i,
    devanagari: 'मूंगफली|मूँगफली|मूंगफ़ली|मुंगफली|मुँगफली|सिंगदाना|पीनट|पीनट्स',
  },
  {
    canonical: 'dairy',
    latin: /\b(doodh|dudh|makkhan|malai|dairy|milk|lactose)\b/i,
    devanagari: 'दूध|डेयरी|मक्खन|मलाई|लैक्टोज़|लैक्टोज|मिल्क',
  },
  {
    canonical: 'soy',
    latin: /\b(soya|soy|soybean)\b/i,
    devanagari: 'सोया|सोयाबीन|सॉय',
  },
  {
    canonical: 'egg',
    latin: /\b(anda|ande|egg|eggs)\b/i,
    devanagari: 'अंडा|अंडे|अण्डा|अण्डे|एग|एग्स',
  },
  {
    canonical: 'gluten',
    latin: /\b(gehu|gehun|wheat|gluten|maida)\b/i,
    devanagari: 'ग्लूटेन|गेहूं|गेहूँ|मैदा|आटा',
  },
  {
    canonical: 'tree_nut',
    latin: /\b(kaju|badam|pista|akhrot|cashew|almond|walnut|tree[_ -]?nut|nuts)\b/i,
    devanagari: 'काजू|बादाम|पिस्ता|अखरोट|नट्स|ट्री\\s*नट|ट्री\\s*नट्स|ड्राई\\s*फ्रूट|ड्राई\\s*फ्रूट्स',
  },
  {
    canonical: 'shellfish',
    latin: /\b(jhinga|jheenga|prawn|prawns|shrimp|crab|shellfish|lobster)\b/i,
    devanagari: 'झींगा|झींगे|सीफूड|शेलफिश|केकड़ा|प्रॉन|प्रॉन्स|श्रिम्प',
  },
];

const NUMBER_WORD_MAP: Record<string, number> = {
  one: 1,
  ek: 1,
  single: 1,
  'एक': 1,
  two: 2,
  do: 2,
  double: 2,
  'दो': 2,
  three: 3,
  teen: 3,
  'तीन': 3,
  four: 4,
  char: 4,
  chaar: 4,
  'चार': 4,
  five: 5,
  paanch: 5,
  panch: 5,
  'पांच': 5,
  'पाँच': 5,
  six: 6,
  chhe: 6,
  cheh: 6,
  'छह': 6,
  'छः': 6,
  'छे': 6,
  seven: 7,
  saat: 7,
  'सात': 7,
  eight: 8,
  aath: 8,
  'आठ': 8,
  nine: 9,
  nau: 9,
  'नौ': 9,
  ten: 10,
  das: 10,
  'दस': 10,
};

const DISLIKED_INGREDIENT_KEYWORDS: Array<{
  canonical: string;
  latin: RegExp;
  devanagari: string;
}> = [
  { canonical: 'chicken', latin: /\b(chicken|murgh|murg)\b/i, devanagari: 'चिकन|मुर्ग|मुर्गा' },
  { canonical: 'mutton', latin: /\b(mutton|lamb|gosht)\b/i, devanagari: 'मटन|गोश्त' },
  { canonical: 'fish', latin: /\b(fish|machhli|machli)\b/i, devanagari: 'मछली|फिश' },
  { canonical: 'prawn', latin: /\b(prawn|prawns|shrimp|jhinga)\b/i, devanagari: 'झींगा|झींगे|प्रॉन|प्रॉन्स' },
  { canonical: 'paneer', latin: /\b(paneer|cottage\s+cheese)\b/i, devanagari: 'पनीर' },
  { canonical: 'mushroom', latin: /\b(mushroom|mushrooms)\b/i, devanagari: 'मशरूम' },
  { canonical: 'onion', latin: /\b(onion|pyaa?z)\b/i, devanagari: 'प्याज|प्याज़|कांदा' },
  { canonical: 'garlic', latin: /\b(garlic|lehsun|lahsun)\b/i, devanagari: 'लहसुन|लहसून' },
];

export function getVoiceRecognitionLocale(
  language: PreferredLanguage | DetectedLanguage,
): 'en-IN' | 'hi-IN' {
  return language === 'hindi' || language === 'hinglish' ? 'hi-IN' : 'en-IN';
}

export interface NormalizedFoodConstraints {
  detectedLanguage: DetectedLanguage;
  quantity: number | null;
  maxPriceInr: number | null;
  maxEtaMinutes: number | null;
  vegOnly: boolean | null;
  jainFriendly: boolean | null;
  minSpiceLevel: number | null;
  maxSpiceLevel: number | null;
  excludedAllergens: string[];
  excludedIngredients: string[];
  intentSignals: {
    wantsUsualOrder: boolean;
    avoidPreviousRestaurant: boolean;
    wantsCartAdd: boolean;
    wantsRemoval: boolean;
    wantsSwap: boolean;
    wantsCancel: boolean;
    isAmbiguousApproval: boolean;
  };
}

export function detectMessageLanguage(text: string): DetectedLanguage {
  const trimmed = text.trim();
  if (!trimmed) return 'english';
  const hasDevanagari = DEVANAGARI_REGEX.test(trimmed);
  const hasLatin = LATIN_WORD_REGEX.test(trimmed);
  // Mixed Devanagari + English Latin words => code-switched Hinglish
  if (hasDevanagari && hasLatin) return 'hinglish';
  if (hasDevanagari) return 'hindi';
  if (HINGLISH_MARKERS.test(trimmed)) return 'hinglish';
  return 'english';
}

export function resolveTargetReplyLanguage(params: {
  preferredLanguage: PreferredLanguage;
  latestMessageText: string;
}): DetectedLanguage {
  if (params.preferredLanguage !== 'auto') {
    return params.preferredLanguage;
  }
  return detectMessageLanguage(params.latestMessageText);
}

/**
 * Extracts structured ordering constraints consistently across English, Devanagari
 * Hindi, and mixed Hinglish without modifying dish or restaurant names.
 */
export function extractNormalizedFoodConstraints(
  text: string,
): NormalizedFoodConstraints {
  const detectedLanguage = detectMessageLanguage(text);
  const normalizedDigits = normalizeDigitsForParsing(text);
  const lower = normalizedDigits.toLowerCase();

  // Budget parsing: English ("under Rs. 400"), Romanized Hinglish, Devanagari digits & spoken Hindi hundreds
  let maxPriceInr: number | null = null;
  const pricePatterns = [
    /(?:under|below|within|less\s+than|max|budget(?:\s+of)?|upto|up\s+to|अंडर|अधिकतम|बजट)\s*(?:₹|rs\.?|inr|rupees)?\s*(\d{2,5})/iu,
    /₹?\s*(\d{2,5})\s*(?:rs\.?|inr|rupees|rupay|rupaye|रुपये|रुपए|रूपये|रुपया|रु\.?)?\s*(?:ke\s+andar|tak|se\s+kam|mein|me|budget|or\s+less|के\s+अंदर|से\s+कम|तक|में|अंदर)/iu,
    /(\d{2,5})\s*(?:रुपये|रुपए|रूपये|रुपया|रु\.?)(?:\s|$|[,.!?])/iu,
    /₹\s*(\d{2,5})\b/,
  ];
  for (const pat of pricePatterns) {
    const m = pat.exec(lower);
    if (m?.[1]) {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val > 0) {
        maxPriceInr = val;
        break;
      }
    }
  }
  if (maxPriceInr === null) {
    const spokenHundred =
      /(?:^|[\s,])(एक|दो|तीन|चार|पांच|पाँच|छह|छः|सात|आठ|नौ|ek|do|teen|char|chaar|paanch|panch|chhe|saat|aath|nau)\s*(?:सौ|सो|sau|so)(?:\s*(?:रुपये|रुपए|रूपये|रु\.?|rupees|rs\.?)?\s*(?:के\s+अंदर|से\s+कम|तक|अंदर|ke\s+andar|tak|se\s+kam))?/iu.exec(
        lower,
      );
    if (spokenHundred?.[1]) {
      const mult = NUMBER_WORD_MAP[spokenHundred[1]];
      if (mult) maxPriceInr = mult * 100;
    } else if (/एक\s+हजार|एक\s+हज़ार|one\s+thousand/iu.test(lower)) {
      maxPriceInr = 1000;
    }
  }

  // ETA parsing: English, Hinglish, and Devanagari ("30 मिनट में", "आधे घंटे में")
  let maxEtaMinutes: number | null = null;
  const etaMatch =
    /(?:within|under|in|arrives\s+in)?\s*(\d{1,3})\s*(?:minutes?|mins?|मिनट्स?|मिनिट|मिनट)(?:\s+(?:ke\s+andar|mein|me|में|के\s+अंदर|तक))?/iu.exec(
      lower,
    );
  if (etaMatch?.[1]) {
    const eta = Number(etaMatch[1]);
    if (eta >= 5 && eta <= 180) {
      maxEtaMinutes = eta;
    }
  } else if (/आधे\s+घंटे|आधा\s+घंटा|half\s+(?:an\s+)?hour/iu.test(lower)) {
    maxEtaMinutes = 30;
  } else if (/पंद्रह\s+मिनट|पन्द्रह\s+मिनट/iu.test(lower)) {
    maxEtaMinutes = 15;
  } else if (/बीस\s+मिनट/iu.test(lower)) {
    maxEtaMinutes = 20;
  } else if (/पच्चीस\s+मिनट/iu.test(lower)) {
    maxEtaMinutes = 25;
  } else if (/तीस\s+मिनट/iu.test(lower)) {
    maxEtaMinutes = 30;
  } else if (/एक\s+घंटे|एक\s+घंटा/iu.test(lower)) {
    maxEtaMinutes = 60;
  }

  // Quantity extraction: avoid mistaking Hindi auxiliary verb "kar do" / "कर दो" for quantity 2
  let quantity: number | null = null;
  const digitQtyMatch =
    /(?:^|[\s,])(?:order|get|add|want|chahiye|bhejo|make\s+it|give\s+me|ऑर्डर|चाहिए)?\s*(\d{1,2})\s*(?:plates?|boxes?|portions?|items?|प्लेट्स?|प्लेट|बॉक्स|ऑर्डर|x\b|[a-z\u0900-\u097F]{3,})/iu.exec(
      lower,
    );
  const explicitMakeItDigit = /\bmake\s+it\s+(\d{1,2})\b/i.exec(lower);
  const makeItWord =
    /\b(?:make\s+it|kar\s+do\s+quantity|kitne)\s+(one|two|three|four|five|six|seven|eight|nine|ten|ek|do|teen|char|chaar|paanch|panch)\b/i.exec(
      lower,
    );
  const leadingQtyWord =
    /^(?:yaar\s+|please\s+|mujhe\s+|give\s+me\s+|order\s+|add\s+|मुझे\s+|कृपया\s+|यार\s+)?(one|two|three|four|five|six|seven|eight|nine|ten|ek|do|teen|char|chaar|paanch|panch|das|एक|दो|तीन|चार|पांच|पाँच|छह|छः|छे|सात|आठ|नौ|दस)\s+(?!(?:aur|se|ke|ki|mein|tak|rupay|din|और|से|के|की|में|तक|रुपये|रुपए|घंटा|घंटे|मिनट|दिन|प्लेट\s+नहीं)\b)[a-z\u0900-\u097F]/iu.exec(
      lower.trim(),
    );
  const devanagariQtyBeforeNoun =
    /(?:^|[\s,])(एक|दो|तीन|चार|पांच|पाँच|छह|छः|छे|सात|आठ|नौ|दस)\s+(?:(?:मसाला|वेज|शाकाहारी|नॉनवेज|जैन|तीखा|पनीर|तंदूरी|स्पेशल|गरम|ठंडा)\s+)?(प्लेट्स?|प्लेट|बिरयानी|डोसा|इडली|वड़ा|समोसा|रोटी|नान|पनीर|थाली|डिश|आइटम|बॉक्स|veg|paneer|masala|dosa|idli|biryani|plates?|items?)/iu.exec(
      lower,
    );

  if (explicitMakeItDigit?.[1]) {
    quantity = Number(explicitMakeItDigit[1]);
  } else if (makeItWord?.[1]) {
    quantity = NUMBER_WORD_MAP[makeItWord[1]] ?? null;
  } else if (devanagariQtyBeforeNoun?.[1]) {
    quantity = NUMBER_WORD_MAP[devanagariQtyBeforeNoun[1]] ?? null;
  } else if (leadingQtyWord?.[1]) {
    const candidate = NUMBER_WORD_MAP[leadingQtyWord[1]] ?? null;
    if (
      candidate !== null &&
      !(candidate === 2 && /^(?:कर|भेज|डाल|हटा|रद्द|बदल)\s+दो/.test(lower.trim()))
    ) {
      quantity = candidate;
    }
  } else if (digitQtyMatch?.[1]) {
    const n = Number(digitQtyMatch[1]);
    // Ignore numbers that matched price or ETA values
    if (n >= 1 && n <= 25 && n !== maxPriceInr && n !== maxEtaMinutes) {
      quantity = n;
    }
  }

  // Diet normalization (English, Hinglish & Devanagari)
  let jainFriendly: boolean | null = null;
  if (
    /\b(jain|bina\s+pyaa?z|no\s+onion|no\s+garlic)\b/i.test(lower) ||
    uRegex('जैन', 'iu').test(lower) ||
    /बिना\s+(?:प्याज|प्याज़|कांदा|लहसुन|लहसून)/iu.test(lower) ||
    /(?:प्याज|प्याज़|लहसुन|लहसून)\s*(?:मत|नहीं|न\s)/iu.test(lower)
  ) {
    jainFriendly = true;
  }

  const eggsExplicitlyAllowed =
    /\b(eggs?\s+(?:are|is)\s+(?:fine|ok|okay|allowed|good)|egg\s+chalega)\b/i.test(lower) ||
    /(?:अंडा|अंडे|एग)\s*(?:चलेगा|ठीक\s+है|खा\s+सकता|खा\s+सकती)/iu.test(lower);
  let vegOnly: boolean | null = null;
  if (
    jainFriendly ||
    /\b(veg|vegetarian|shakahari|pure\s+veg)\b/i.test(lower) ||
    uRegex('शाकाहारी|वेज|शुद्ध\\s+शाकाहारी|प्योर\\s+वेज', 'iu').test(lower) ||
    (!eggsExplicitlyAllowed &&
      (/\b(chicken|mutton|meat|fish|non[- ]?veg)\s+(mat|nahi|nahin|na)\b/i.test(lower) ||
        /\b(no\s+(?:[a-z]+\s+and\s+)?(?:chicken|mutton|meat|non[- ]?veg)|bina\s+(?:[a-z]+\s+aur\s+)?(?:chicken|mutton|meat|non[- ]?veg))\b/i.test(
          lower,
        ) ||
        /(?:चिकन|मटन|मीट|मांस|मछली|नॉनवेज|नॉन[- ]वेज)\s*(?:मत|नहीं|ना\b)/iu.test(lower) ||
        /बिना\s+(?:(?:[\u0900-\u097Fa-z]+)\s+(?:और|या|and|or)\s+)?(?:चिकन|मटन|मीट|मांस|मछली|नॉनवेज|नॉन[- ]वेज)/iu.test(lower)))
  ) {
    // Only mark vegOnly when user isn't merely saying "I don't like chicken, eggs are fine"
    const onlyDislikeChicken =
      (/\b(don'?t\s+like|dislike|hate|skip)\s+chicken\b/i.test(lower) ||
        /चिकन\s+पसंद\s+नहीं/iu.test(lower)) &&
      !/\b(veg|vegetarian|shakahari|pure\s+veg)\b/i.test(lower) &&
      !uRegex('शाकाहारी|वेज|शुद्ध\\s+शाकाहारी|प्योर\\s+वेज', 'iu').test(lower);
    if (!onlyDislikeChicken) {
      vegOnly = true;
    }
  }

  // Spice normalization
  let minSpiceLevel: number | null = null;
  let maxSpiceLevel: number | null = null;
  if (
    /\b(kam\s+spicy|less\s+spicy|mild|halka|not\s+too\s+spicy|bina\s+mirch|low\s+spice)\b/i.test(
      lower,
    ) ||
    /(?:कम\s+तीखा|कम\s+स्पाइसी|हल्का|ज्यादा\s+तीखा\s+नहीं|ज़्यादा\s+तीखा\s+नहीं|तीखा\s+नहीं|बिना\s+मिर्च|माइल्ड)/iu.test(
      lower,
    )
  ) {
    maxSpiceLevel = 2;
  } else if (
    /\b(spicy|teekha|tikha|chatpata|masaledar|hot\s+and\s+spicy)\b/i.test(lower) ||
    uRegex('तीखा|तीखे|तीखी|स्पाइसी|चटपटा|मसालेदार', 'iu').test(lower)
  ) {
    minSpiceLevel = 3;
  }

  // Allergen extraction (English + Hinglish + Devanagari negation / allergy cues)
  const rawExcluded: string[] = [];
  const hasAllergyCue =
    /\ballerg\w*/i.test(lower) || /एलर्जी|एलर्जिक/iu.test(lower);
  for (const item of ALLERGEN_SYNONYMS) {
    const latinPresent = item.latin.test(lower);
    const devPresent = uRegex(item.devanagari, 'iu').test(lower);
    if (!latinPresent && !devPresent) continue;

    const latinInline = new RegExp(
      `(?:no|without|avoid|bina|allerg\\w*(?:\\s+to)?|free\\s+of)[\\s,]+(?:[a-z]+[\\s,]+(?:and|or|aur)[\\s,]+)?${item.latin.source}|${item.latin.source}\\s*(?:free|mat|nahi|nahin|na|allerg\\w*|से\\s+एलर्जी|मत|नहीं|न\\s*हो)`,
      'iu',
    );
    const devInline = new RegExp(
      `(?:बिना|बगैर|रहित|नो|avoid|no|without)[\\s,]+(?:(?:[\\u0900-\\u097Fa-z]+)[\\s,]+(?:और|या|and|or)[\\s,]+)?(?:${item.devanagari})|(?:${item.devanagari})(?:\\s*[-–]?\\s*(?:फ्री|रहित|मत|नहीं|न|से\\s+एलर्जी|एलर्जी|nahi|mat|free))`,
      'iu',
    );

    if (latinInline.test(lower) || devInline.test(lower) || hasAllergyCue) {
      rawExcluded.push(item.canonical);
    }
  }
  const excludedAllergens = normalizeAllergenList(rawExcluded);

  // Disliked ingredient exclusions (distinct from user profile allergens!)
  const excludedIngredients: string[] = [];
  for (const item of DISLIKED_INGREDIENT_KEYWORDS) {
    const latinPresent = item.latin.test(lower);
    const devPresent = uRegex(item.devanagari, 'iu').test(lower);
    if (!latinPresent && !devPresent) continue;

    const latinDislike = new RegExp(
      `(?:no|without|avoid|bina|don'?t\\s+like|dislike|hate|skip|not)\\s+(?:[a-z]+\\s+and\\s+)?${item.latin.source}|${item.latin.source}\\s*(?:free|mat|nahi|nahin|na)`,
      'i',
    );
    const devDislike = new RegExp(
      `(?:बिना|बगैर)\\s+(?:(?:[\\u0900-\\u097F]+)\\s+और\\s+)?(?:${item.devanagari})|(?:${item.devanagari})\\s*(?:मत|नहीं|पसंद\\s+नहीं|फ्री|हटाओ)`,
      'iu',
    );
    if (
      (latinDislike.test(lower) || devDislike.test(lower)) &&
      !excludedIngredients.includes(item.canonical)
    ) {
      excludedIngredients.push(item.canonical);
    }
  }

  const wantsUsualOrder =
    /\b(usual|same\s+as\s+last|hamesha|roz\s+wala|last\s+order|pichhla|pichla)\b/i.test(
      lower,
    ) ||
    /(?:हमेशा\s+वाला|पुराना\s+ऑर्डर|पिछला\s+ऑर्डर|रोज़\s+वाला|लास्ट\s+ऑर्डर)/iu.test(lower);
  const avoidPreviousRestaurant =
    /\b(avoid|skip|not|chhod\s*ke|chhod|alawa|hata).*(yesterday|kal|last\s+time|pichh?le)\b|\b(yesterday|kal|last\s+time|pichh?le).*(avoid|skip|not|chhod\s*ke|chhod|alawa|hata)\b/i.test(
      lower,
    ) ||
    /(?:कल|पिछले).*(?:छोड़|अलावा|हटा|मत)/iu.test(lower);
  const wantsCartAdd =
    /\b(add\s+(?:to\s+)?(?:c|k)art|(?:c|k)art\s+mein|(?:c|k)art\s+me|isko\s+add|daal\s*do|daalo)\b/i.test(
      lower,
    ) ||
    /(?:कार्ट\s+में|डाल\s*दो|डालो|जोड़\s*दो|ऐड\s+करो)/iu.test(lower);
  const wantsRemoval =
    /\b(remove|delete|hatao|hata\s+do|nikal\s+do)\b/i.test(lower) ||
    /(?:हटाओ|हटा\s+दो|निकाल\s+दो|डिलीट)/iu.test(lower);
  const wantsSwap =
    /\b(swap|replace|change|badal\s+do|badlo|aur\s+kam)\b/i.test(lower) ||
    /(?:बदल\s+दो|बदलो|रिप्लेस|चेंज)/iu.test(lower);
  const wantsCancel =
    /\b(cancel|stop|mat\s+karo|ruko|rehne\s+do)\b/i.test(lower) ||
    /(?:कैंसल|रद्द|मत\s+करो|रुको|रहने\s+दो)/iu.test(lower);

  const isAmbiguousApproval =
    /\b(maybe|probably|shayed|shayad|pata\s+nahi|patani|i\s+guess|umm|uh+|\.{3})\b/i.test(
      lower,
    ) ||
    /(?:शायद|पता\s+नहीं|देखते\s+हैं|सोचता\s+हूँ|सोचती\s+हूँ)/iu.test(lower);

  return {
    detectedLanguage,
    quantity,
    maxPriceInr,
    maxEtaMinutes,
    vegOnly,
    jainFriendly,
    minSpiceLevel,
    maxSpiceLevel,
    excludedAllergens,
    excludedIngredients,
    intentSignals: {
      wantsUsualOrder,
      avoidPreviousRestaurant,
      wantsCartAdd,
      wantsRemoval,
      wantsSwap,
      wantsCancel,
      isAmbiguousApproval,
    },
  };
}

const SPOKEN_EXPLICIT_APPROVAL_REGEX =
  /^(?:yes|yeah|yep|yup|confirm|confirmed|approve|approved|ok|okay|sure|proceed|place\s*(?:the\s*)?order|go\s*ahead|do\s*it|haan|ha|theek\s*hai|kar\s*do|order\s*kar\s*do|haan\s+confirm|i\s+approve|i\s+confirm|हाँ|हां|हा|कन्फर्म|कंफर्म|ठीक\s*है|ऑर्डर\s*कर\s*दो|कर\s*दो|हाँ\s+ऑर्डर\s*कर\s*दो|हां\s+ऑर्डर\s*कर\s*दो|हाँ\s+कन्फर्म)(?=$|[\s,.!])/iu;

const SPOKEN_UNCERTAIN_OR_NEGATION_REGEX =
  /\b(no|nope|nah|cancel|stop|never\s*mind|reject|don't|do\s*not|not\s+yet|wait|change|swap|remove|instead|different|make\s+it|mat\s*karo|ruko|maybe|probably|shayed|shayad|pata\s+nahi|i\s+guess|inaudible|unclear)\b|(?:नहीं|रद्द|कैंसल|रुको|मत\s*करो|शायद|पता\s+नहीं|देखते\s+हैं|बदल|हटाओ|इंतज़ार|इंतजार)/iu;

const SPOKEN_CANCEL_START_REGEX =
  /^(?:no|nope|nah|cancel|stop|mat\s*karo|ruko|rehne\s*do|नहीं|ना|रद्द|कैंसल|रुको|मत\s*करो|रहने\s*दो)(?=$|[\s,.!])/iu;

export function evaluateVoiceTranscriptApproval(transcript: string): {
  isExplicitApproval: boolean;
  isCancellation: boolean;
  reason: string;
} {
  const cleaned = transcript.trim().replace(/[.!,?।]+$/g, '').trim();
  if (!cleaned || cleaned.length < 2) {
    return {
      isExplicitApproval: false,
      isCancellation: false,
      reason: 'Empty or unintelligible speech transcript.',
    };
  }
  if (SPOKEN_CANCEL_START_REGEX.test(cleaned)) {
    return {
      isExplicitApproval: false,
      isCancellation: true,
      reason: 'Explicit cancellation recognized in transcript.',
    };
  }
  if (SPOKEN_UNCERTAIN_OR_NEGATION_REGEX.test(cleaned)) {
    return {
      isExplicitApproval: false,
      isCancellation: false,
      reason:
        'Ambiguous, hedged, or edit/negation speech cannot be treated as order confirmation.',
    };
  }
  if (!SPOKEN_EXPLICIT_APPROVAL_REGEX.test(cleaned)) {
    return {
      isExplicitApproval: false,
      isCancellation: false,
      reason:
        'Speech did not match an explicit confirmation command ("confirm", "yes", "haan order kar do", "हाँ ऑर्डर कर दो").',
    };
  }
  return {
    isExplicitApproval: true,
    isCancellation: false,
    reason: 'Unambiguous explicit confirmation phrase matched.',
  };
}
