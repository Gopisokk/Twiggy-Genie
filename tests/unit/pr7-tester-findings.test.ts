import { describe, expect, it } from 'vitest';
import { extractNormalizedFoodConstraints } from '@twiggy/shared';
import { ensureHonestClosedRestaurantNotice } from '@twiggy/agent';
import { selectSupportedMediaRecorderMimeType } from '../../apps/web/src/components/use-voice-mode.js';

describe('PR #7 Tester Findings — Unit Regression Suite', () => {
  describe('Finding 4: exact follow-up "budget 1000" extraction', () => {
    it('extracts maxPriceInr=1000 from "budget 1000" and "budget ₹1,000"', () => {
      const bare = extractNormalizedFoodConstraints('budget 1000');
      expect(bare.maxPriceInr).toBe(1000);
      expect(bare.maxTotalBudgetInr).toBe(1000);
      expect(bare.clearBudget).toBe(false);

      const formatted = extractNormalizedFoodConstraints('budget ₹1,000');
      expect(formatted.maxPriceInr).toBe(1000);
      expect(formatted.maxTotalBudgetInr).toBe(1000);
    });
  });

  describe('Finding 5: closed-restaurant pre-order guard covers "place the order for later"', () => {
    const closedTraces = [
      {
        toolCallId: 'tc_closed',
        toolName: 'get_menu',
        args: { restaurantId: 'R001' },
        status: 'success' as const,
        durationMs: 10,
        summary: 'closed',
        result: {
          restaurant: {
            id: 'R001',
            name: 'Chaat Hub 1',
            availableNow: false,
            nextOpenTimeIst: '10:00 IST today',
          },
        },
      },
    ];

    it.each([
      'I can place the order for later when they open.',
      "I'll place the order for later.",
      'I will place your order for later.',
      'We can place the order for later once it opens.',
      'I will submit this order for when they open.',
    ])('catches unsupported promise: %s', (replyText) => {
      const guarded = ensureHonestClosedRestaurantNotice({
        replyText,
        toolTraces: closedTraces,
      });
      expect(guarded.appendedNotice).toBeTruthy();
      expect(guarded.text).toContain('does not support pre-ordering');
      expect(guarded.text).toContain('10:00 IST today');
    });

    it.each([
      'I cannot place the order for later because the restaurant is closed.',
      "I can't place the order for later, please check back at 10:00 IST.",
      'Chaat Hub 1 is closed right now and next opens at 10:00 IST today.',
    ])('does not falsely flag honest refusals: %s', (replyText) => {
      const guarded = ensureHonestClosedRestaurantNotice({
        replyText,
        toolTraces: closedTraces,
      });
      expect(guarded.appendedNotice).toBeNull();
    });
  });

  describe('Finding 7: MediaRecorder MIME selection falls back cleanly', () => {
    it('selects first supported MIME type (e.g. audio/mp4 on Safari-like browsers)', () => {
      const safariLike = {
        isTypeSupported: (mime: string) => mime === 'audio/mp4',
      };
      expect(selectSupportedMediaRecorderMimeType(safariLike)).toBe('audio/mp4');

      const oggOnly = {
        isTypeSupported: (mime: string) => mime === 'audio/ogg',
      };
      expect(selectSupportedMediaRecorderMimeType(oggOnly)).toBe('audio/ogg');
    });

    it('returns undefined when no preferred MIME type is supported or isTypeSupported is absent', () => {
      expect(
        selectSupportedMediaRecorderMimeType({ isTypeSupported: () => false }),
      ).toBeUndefined();
      expect(selectSupportedMediaRecorderMimeType({})).toBeUndefined();
    });
  });
});
