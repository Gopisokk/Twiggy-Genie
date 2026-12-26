import { describe, expect, it } from 'vitest';
import {
  detectMessageLanguage,
  evaluateVoiceTranscriptApproval,
  extractNormalizedFoodConstraints,
  resolveTargetReplyLanguage,
} from '../../packages/shared/src/index.js';

describe('Bonus 2: Hinglish Language Detection & Constraint Normalization (22 Utterances)', () => {
  const utterances: Array<{
    text: string;
    lang: 'english' | 'hindi' | 'hinglish';
    check: (res: ReturnType<typeof extractNormalizedFoodConstraints>) => void;
  }> = [
    {
      text: 'Yaar, mujhe kuch spicy vegetarian food chahiye, 300 ke andar',
      lang: 'hinglish',
      check: (r) => {
        expect(r.vegOnly).toBe(true);
        expect(r.minSpiceLevel).toBe(3);
        expect(r.maxPriceInr).toBe(300);
      },
    },
    {
      text: 'Chicken mat dena, kuch pure veg dikhao',
      lang: 'hinglish',
      check: (r) => expect(r.vegOnly).toBe(true),
    },
    {
      text: 'Thoda kam spicy option dikhao 400 tak',
      lang: 'hinglish',
      check: (r) => {
        expect(r.maxSpiceLevel).toBe(2);
        expect(r.maxPriceInr).toBe(400);
      },
    },
    {
      text: 'Isko cart mein add karo',
      lang: 'hinglish',
      check: (r) => expect(r.intentSignals.wantsCartAdd).toBe(true),
    },
    {
      text: 'Order kar do',
      lang: 'hinglish',
      check: (r) => {
        // Must NOT misread Hindi auxiliary verb "do" as quantity 2!
        expect(r.quantity).toBeNull();
      },
    },
    {
      text: 'Do masala dosa 350 ke andar jaldi bhejo',
      lang: 'hinglish',
      check: (r) => {
        expect(r.quantity).toBe(2);
        expect(r.maxPriceInr).toBe(350);
      },
    },
    {
      text: 'Teen paneer tikka add karo cart mein',
      lang: 'hinglish',
      check: (r) => {
        expect(r.quantity).toBe(3);
        expect(r.intentSignals.wantsCartAdd).toBe(true);
      },
    },
    {
      text: 'Make it char plates please',
      lang: 'hinglish',
      check: (r) => expect(r.quantity).toBe(4),
    },
    {
      text: 'Paanch veg biryani mangwao 25 min ke andar',
      lang: 'hinglish',
      check: (r) => {
        expect(r.quantity).toBe(5);
        expect(r.maxEtaMinutes).toBe(25);
      },
    },
    {
      text: 'Mujhe moongfali se allergy hai, peanut-free lunch dikhao',
      lang: 'hinglish',
      check: (r) => expect(r.excludedAllergens).toContain('peanut'),
    },
    {
      text: 'Bina doodh aur makkhan ke vegetarian dinner 350 se kam',
      lang: 'hinglish',
      check: (r) => {
        expect(r.vegOnly).toBe(true);
        expect(r.excludedAllergens).toContain('dairy');
        expect(r.maxPriceInr).toBe(350);
      },
    },
    {
      text: 'Bhai bina anda aur chicken ke fried rice chahiye',
      lang: 'hinglish',
      check: (r) => {
        expect(r.vegOnly).toBe(true);
        expect(r.excludedAllergens).toContain('egg');
      },
    },
    {
      text: 'Jain thali bina pyaaz lehsun ke under 500',
      lang: 'hinglish',
      check: (r) => {
        expect(r.jainFriendly).toBe(true);
        expect(r.vegOnly).toBe(true);
        expect(r.maxPriceInr).toBe(500);
      },
    },
    {
      text: 'Soy allergy hai yaar, Chinese mat dikhao',
      lang: 'hinglish',
      check: (r) => expect(r.excludedAllergens).toContain('soy'),
    },
    {
      text: 'Kaju badam mat dalna dessert mein 150 ke andar',
      lang: 'hinglish',
      check: (r) => {
        expect(r.excludedAllergens).toContain('tree_nut');
        expect(r.maxPriceInr).toBe(150);
      },
    },
    {
      text: 'Jhinga nahi chahiye, shellfish free seafood batao',
      lang: 'hinglish',
      check: (r) => expect(r.excludedAllergens).toContain('shellfish'),
    },
    {
      text: 'Gehu aur maida nahi chahiye, gluten free Jain khana chahiye',
      lang: 'hinglish',
      check: (r) => {
        expect(r.jainFriendly).toBe(true);
        expect(r.excludedAllergens).toContain('gluten');
      },
    },
    {
      text: 'Dosa hatao aur idli daalo',
      lang: 'hinglish',
      check: (r) => expect(r.intentSignals.wantsRemoval).toBe(true),
    },
    {
      text: 'Paneer ko badal do kisi kam teekhe dish se',
      lang: 'hinglish',
      check: (r) => expect(r.intentSignals.wantsSwap).toBe(true),
    },
    {
      text: 'Mat karo yaar ruko abhi order cancel karo',
      lang: 'hinglish',
      check: (r) => expect(r.intentSignals.wantsCancel).toBe(true),
    },
    {
      text: 'Mera hamesha wala order dikhao please',
      lang: 'hinglish',
      check: (r) => expect(r.intentSignals.wantsUsualOrder).toBe(true),
    },
    {
      text: 'Kal wala restaurant chhod ke kuch naya dikhao',
      lang: 'hinglish',
      check: (r) => expect(r.intentSignals.avoidPreviousRestaurant).toBe(true),
    },
    {
      text: 'मुझे बिना मूंगफली का तीखा खाना चाहिए',
      lang: 'hindi',
      check: (r) => expect(r.detectedLanguage).toBe('hindi'),
    },
  ];

  it('parses all 23 English/Hindi/Hinglish utterances deterministically', () => {
    for (const u of utterances) {
      expect(detectMessageLanguage(u.text)).toBe(u.lang);
      const parsed = extractNormalizedFoodConstraints(u.text);
      u.check(parsed);
    }
  });

  it('extracts equivalent constraints for English and Hinglish versions of the same request', () => {
    const en = extractNormalizedFoodConstraints(
      'Order 2 spicy vegetarian dishes under 300 within 30 minutes without peanut',
    );
    const hi = extractNormalizedFoodConstraints(
      'Yaar 2 teekha shakahari dishes 300 ke andar 30 min mein bina moongfali bhejo',
    );
    expect(en.quantity).toBe(2);
    expect(hi.quantity).toBe(2);
    expect(en.maxPriceInr).toBe(300);
    expect(hi.maxPriceInr).toBe(300);
    expect(en.maxEtaMinutes).toBe(30);
    expect(hi.maxEtaMinutes).toBe(30);
    expect(en.vegOnly).toBe(true);
    expect(hi.vegOnly).toBe(true);
    expect(en.minSpiceLevel).toBe(3);
    expect(hi.minSpiceLevel).toBe(3);
    expect(en.excludedAllergens).toEqual(['peanut']);
    expect(hi.excludedAllergens).toEqual(['peanut']);
  });

  it('respects user explicit language preference or auto-matches message language', () => {
    expect(
      resolveTargetReplyLanguage({
        preferredLanguage: 'auto',
        latestMessageText: 'Yaar kuch spicy dikhao',
      }),
    ).toBe('hinglish');
    expect(
      resolveTargetReplyLanguage({
        preferredLanguage: 'english',
        latestMessageText: 'Yaar kuch spicy dikhao',
      }),
    ).toBe('english');
    expect(
      resolveTargetReplyLanguage({
        preferredLanguage: 'hinglish',
        latestMessageText: 'Show me dosa options',
      }),
    ).toBe('hinglish');
    // Common English words like "me", "rupees", "lunch", "se" must NOT trigger Hinglish false positives
    expect(detectMessageLanguage('get me a light jain lunch')).toBe('english');
    expect(
      detectMessageLanguage('Find me vegetarian food without dairy under 300 rupees'),
    ).toBe('english');
    expect(detectMessageLanguage('Tell me something nice')).toBe('english');
  });
});

describe('Bonus 1: Voice Transcript Security & Confirmation Rules', () => {
  it('accepts unambiguous spoken approval in English and Hinglish', () => {
    expect(evaluateVoiceTranscriptApproval('yes').isExplicitApproval).toBe(true);
    expect(evaluateVoiceTranscriptApproval('Confirm order!').isExplicitApproval).toBe(true);
    expect(evaluateVoiceTranscriptApproval('Haan order kar do').isExplicitApproval).toBe(true);
  });

  it('rejects ambiguous, noisy, hedged, or partial voice transcripts as order confirmation', () => {
    for (const ambiguous of [
      '',
      '   ',
      'maybe yes',
      'shayad haan kar do',
      'probably ok...',
      'yes wait change it to idli',
      'umm proceed I guess',
      '[inaudible] yes',
      'find spicy vegetarian food under 300 rupees',
    ]) {
      expect(evaluateVoiceTranscriptApproval(ambiguous).isExplicitApproval).toBe(false);
    }
  });

  it('recognizes explicit voice cancellations and blocks approval', () => {
    for (const cancel of ['no', 'cancel', 'mat karo', 'ruko']) {
      const res = evaluateVoiceTranscriptApproval(cancel);
      expect(res.isExplicitApproval).toBe(false);
      expect(res.isCancellation).toBe(true);
    }
  });
});
