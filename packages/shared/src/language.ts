import { normalizeAllergenList } from './allergens.js';
import type { DetectedLanguage, PreferredLanguage } from './constants.js';

const DEVANAGARI_REGEX = /[\u0900-\u097F]/;

const HINGLISH_MARKERS =
  /\b(yaar|mujhe|mujhko|chahiye|chahie|dikhao|dikha|batao|karo|kar\s+do|mat\s+(?:karo|dena|daalo|dalna|daalna|bhejo|dikhao|lagao|add)|bina|ke\s+andar|andar|tak|teekha|tikha|meetha|mittha|jaldi|kitna|kam|zyada|shakahari|mansahari|anda|ande|moongfali|mungfali|doodh|dudh|thanda|garam|khana|khaana|naashta|nashta|nasta|dopahar|shaam|raat|mera|meri|mere|hamesha|roz|pichhla|pichla|kal|bhai|behen|nahi|nahin|haan|theek|thik|ruko|hatao|badlo|daal|daalo|dalna|daalna|mein|(?:cart|budget|menu|hindi|hinglish|plate|order|rupay|paisa|thali)\s+me|se\s+(?:kam|zyada|pehle|baad)|ko|aur|kuch|thoda|thodi|sasta|rupay|rupaye|wala|wali|wale|bhejo|chhod|chhodo|mangao|mangwao|isko|usse|usko|chaar|paanch|panch|(?:char|do|teen)\s+(?:plates?|masala|paneer|dosa|idli|vada|samosa|roti|naan|biryani|items?))\b/i;

const HINDI_ALLERGEN_SYNONYMS: Array<[RegExp, string]> = [
  [/\b(moongfali|mungfali|singdana|peanut|peanuts)\b/i, 'peanut'],
  [/\b(doodh|dudh|makkhan|malai|dairy|milk|lactose)\b/i, 'dairy'],
  [/\b(soya|soy|soybean)\b/i, 'soy'],
  [/\b(anda|ande|egg|eggs)\b/i, 'egg'],
  [/\b(gehu|gehun|wheat|gluten|maida)\b/i, 'gluten'],
  [/\b(kaju|badam|pista|akhrot|cashew|almond|walnut|tree[_ -]?nut|nuts)\b/i, 'tree_nut'],
  [/\b(jhinga|jheenga|prawn|prawns|shrimp|crab|shellfish|lobster)\b/i, 'shellfish'],
];

const NUMBER_WORD_MAP: Record<string, number> = {
  one: 1,
  ek: 1,
  single: 1,
  two: 2,
  do: 2,
  double: 2,
  three: 3,
  teen: 3,
  four: 4,
  char: 4,
  chaar: 4,
  five: 5,
  paanch: 5,
  panch: 5,
  six: 6,
  chhe: 6,
  cheh: 6,
  seven: 7,
  saat: 7,
  eight: 8,
  aath: 8,
  nine: 9,
  nau: 9,
  ten: 10,
  das: 10,
};

const DISLIKED_INGREDIENT_KEYWORDS: Array<[RegExp, string]> = [
  [/\b(chicken|murgh|murg)\b/i, 'chicken'],
  [/\b(mutton|lamb|gosht)\b/i, 'mutton'],
  [/\b(fish|machhli|machli)\b/i, 'fish'],
  [/\b(prawn|prawns|shrimp|jhinga)\b/i, 'prawn'],
  [/\b(paneer|cottage\s+cheese)\b/i, 'paneer'],
  [/\b(mushroom|mushrooms)\b/i, 'mushroom'],
  [/\b(onion|pyaa?z)\b/i, 'onion'],
  [/\b(garlic|lehsun|lahsun)\b/i, 'garlic'],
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
  if (DEVANAGARI_REGEX.test(trimmed)) return 'hindi';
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
 * Extracts structured ordering constraints consistently across English, Hindi,
 * and Romanized Hinglish without modifying dish or restaurant names.
 */
export function extractNormalizedFoodConstraints(
  text: string,
): NormalizedFoodConstraints {
  const detectedLanguage = detectMessageLanguage(text);
  const lower = text.toLowerCase();

  // Budget parsing: "under 300", "below ₹350", "300 ke andar", "300 tak", "300 se kam"
  let maxPriceInr: number | null = null;
  const pricePatterns = [
    /(?:under|below|within|less\s+than|max|budget(?:\s+of)?|upto|up\s+to)\s*₹?\s*(\d{2,5})/i,
    /₹?\s*(\d{2,5})\s*(?:rs|inr|rupees|rupay|rupaye)?\s*(?:ke\s+andar|tak|se\s+kam|mein|me|budget|or\s+less)/i,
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

  // ETA parsing: "30 minutes", "30 min ke andar", "within 25 mins"
  let maxEtaMinutes: number | null = null;
  const etaMatch =
    /(?:within|under|in|arrives\s+in)?\s*(\d{1,3})\s*(?:minutes?|mins?)(?:\s+ke\s+andar|\s+mein|\s+me)?/i.exec(
      lower,
    );
  if (etaMatch?.[1]) {
    const eta = Number(etaMatch[1]);
    if (eta >= 5 && eta <= 180) {
      maxEtaMinutes = eta;
    }
  }

  // Quantity extraction: avoid mistaking Hindi auxiliary verb "kar do" / "bhej do" for quantity 2
  let quantity: number | null = null;
  const digitQtyMatch =
    /\b(?:order|get|add|want|chahiye|bhejo|make\s+it|give\s+me)?\s*(\d{1,2})\s*(?:plates?|boxes?|portions?|items?|x\b|[a-z]{3,})/i.exec(
      lower,
    );
  const explicitMakeItDigit = /\bmake\s+it\s+(\d{1,2})\b/i.exec(lower);
  const makeItWord =
    /\b(?:make\s+it|kar\s+do\s+quantity|kitne)\s+(one|two|three|four|five|six|seven|eight|nine|ten|ek|do|teen|char|chaar|paanch|panch)\b/i.exec(
      lower,
    );
  const leadingQtyWord =
    /^(?:yaar\s+|please\s+|mujhe\s+|give\s+me\s+|order\s+|add\s+)?(one|two|three|four|five|six|seven|eight|nine|ten|ek|do|teen|char|chaar|paanch|panch|das)\s+(?!aur\b|se\b|ke\b|ki\b|mein\b|tak\b|rupay|din\b)[a-z]/i.exec(
      lower.trim(),
    );

  if (explicitMakeItDigit?.[1]) {
    quantity = Number(explicitMakeItDigit[1]);
  } else if (makeItWord?.[1]) {
    quantity = NUMBER_WORD_MAP[makeItWord[1]] ?? null;
  } else if (leadingQtyWord?.[1]) {
    quantity = NUMBER_WORD_MAP[leadingQtyWord[1]] ?? null;
  } else if (digitQtyMatch?.[1]) {
    const n = Number(digitQtyMatch[1]);
    // Ignore numbers that matched price or ETA values
    if (n >= 1 && n <= 25 && n !== maxPriceInr && n !== maxEtaMinutes) {
      quantity = n;
    }
  }

  // Diet normalization
  let jainFriendly: boolean | null = null;
  if (/\b(jain|bina\s+pyaa?z|no\s+onion|no\s+garlic)\b/i.test(lower)) {
    jainFriendly = true;
  }

  const eggsExplicitlyAllowed =
    /\b(eggs?\s+(?:are|is)\s+(?:fine|ok|okay|allowed|good)|egg\s+chalega)\b/i.test(lower);
  let vegOnly: boolean | null = null;
  if (
    jainFriendly ||
    /\b(veg|vegetarian|shakahari|pure\s+veg)\b/i.test(lower) ||
    (!eggsExplicitlyAllowed &&
      (/\b(chicken|mutton|meat|fish|non[- ]?veg)\s+(mat|nahi|nahin|na)\b/i.test(lower) ||
        /\b(no\s+(?:[a-z]+\s+and\s+)?(?:chicken|mutton|meat|non[- ]?veg)|bina\s+(?:[a-z]+\s+aur\s+)?(?:chicken|mutton|meat|non[- ]?veg))\b/i.test(
          lower,
        )))
  ) {
    // Only mark vegOnly when the user isn't merely saying "I don't like chicken, eggs are fine"
    const onlyDislikeChicken =
      /\b(don'?t\s+like|dislike|hate|skip)\s+chicken\b/i.test(lower) &&
      !/\b(veg|vegetarian|shakahari|pure\s+veg)\b/i.test(lower);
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
    )
  ) {
    maxSpiceLevel = 2;
  } else if (/\b(spicy|teekha|tikha|chatpata|masaledar|hot\s+and\s+spicy)\b/i.test(lower)) {
    minSpiceLevel = 3;
  }

  // Allergen extraction (English + Hinglish negation / allergy cues)
  const rawExcluded: string[] = [];
  const hasRestrictionCue =
    /\b(no|without|avoid|allerg\w*|restrict\w*|free|bina|mat|nahi|nahin|chhod|chhodke)\b/i.test(
      lower,
    );
  for (const [regex, canonical] of HINDI_ALLERGEN_SYNONYMS) {
    if (!regex.test(lower)) continue;
    // Detect inline negation/allergy right around the term OR general restriction context
    const patternInline = new RegExp(
      `(?:no|without|avoid|bina|allerg\\w*(?:\\s+to)?|free\\s+of)\\s+${regex.source}|${regex.source}\\s*(?:free|mat|nahi|nahin|na|allerg\\w*)`,
      'i',
    );
    if (patternInline.test(lower) || (hasRestrictionCue && /allerg/i.test(lower))) {
      rawExcluded.push(canonical);
    }
  }
  const excludedAllergens = normalizeAllergenList(rawExcluded);

  // Disliked ingredient exclusions (distinct from user profile allergens!)
  const excludedIngredients: string[] = [];
  for (const [regex, canonical] of DISLIKED_INGREDIENT_KEYWORDS) {
    if (!regex.test(lower)) continue;
    const dislikePattern = new RegExp(
      `(?:no|without|avoid|bina|don'?t\\s+like|dislike|hate|skip|not)\\s+(?:[a-z]+\\s+and\\s+)?${regex.source}|${regex.source}\\s*(?:free|mat|nahi|nahin|na)`,
      'i',
    );
    if (dislikePattern.test(lower) && !excludedIngredients.includes(canonical)) {
      excludedIngredients.push(canonical);
    }
  }

  const wantsUsualOrder =
    /\b(usual|same\s+as\s+last|hamesha|roz\s+wala|last\s+order|pichhla|pichla)\b/i.test(
      lower,
    );
  const avoidPreviousRestaurant =
    /\b(avoid|skip|not|chhod\s*ke|chhod|alawa|hata).*(yesterday|kal|last\s+time|pichh?le)\b|\b(yesterday|kal|last\s+time|pichh?le).*(avoid|skip|not|chhod\s*ke|chhod|alawa|hata)\b/i.test(
      lower,
    );
  const wantsCartAdd =
    /\b(add\s+(?:to\s+)?cart|cart\s+mein|cart\s+me|isko\s+add|daal\s*do|daalo)\b/i.test(
      lower,
    );
  const wantsRemoval = /\b(remove|delete|hatao|hata\s+do|nikal\s+do)\b/i.test(lower);
  const wantsSwap = /\b(swap|replace|change|badal\s+do|badlo|aur\s+kam)\b/i.test(lower);
  const wantsCancel = /\b(cancel|stop|mat\s+karo|ruko|rehne\s+do)\b/i.test(lower);

  const isAmbiguousApproval =
    /\b(maybe|probably|shayed|shayad|pata\s+nahi|patani|i\s+guess|umm|uh+|\.{3})\b/i.test(
      lower,
    );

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
  /^(yes|yeah|yep|yup|confirm|confirmed|approve|approved|ok|okay|sure|proceed|place\s*(the\s*)?order|go\s*ahead|do\s*it|haan|ha|theek\s*hai|kar\s*do|order\s*kar\s*do|haan\s+confirm|i\s+approve|i\s+confirm)\b/i;

const SPOKEN_UNCERTAIN_OR_NEGATION_REGEX =
  /\b(no|nope|nah|cancel|stop|never\s*mind|reject|don't|do\s*not|not\s+yet|wait|change|swap|remove|instead|different|make\s+it|mat\s*karo|ruko|maybe|probably|shayed|shayad|pata\s+nahi|i\s+guess|inaudible|unclear)\b/i;

export function evaluateVoiceTranscriptApproval(transcript: string): {
  isExplicitApproval: boolean;
  isCancellation: boolean;
  reason: string;
} {
  const cleaned = transcript.trim().replace(/[.!,?]+$/g, '').trim();
  if (!cleaned || cleaned.length < 2) {
    return {
      isExplicitApproval: false,
      isCancellation: false,
      reason: 'Empty or unintelligible speech transcript.',
    };
  }
  if (/^(no|nope|nah|cancel|stop|mat\s*karo|ruko|rehne\s*do)\b/i.test(cleaned)) {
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
        'Speech did not match an explicit confirmation command ("confirm", "yes", "haan order kar do").',
    };
  }
  return {
    isExplicitApproval: true,
    isCancellation: false,
    reason: 'Unambiguous explicit confirmation phrase matched.',
  };
}
