import { describe, expect, it } from 'vitest';
import {
  checkRestaurantAvailability,
  parseOpenHours,
} from '../../packages/shared/src/index.js';

function istDate(isoWithIstOffset: string): Date {
  return new Date(isoWithIstOffset);
}

describe('Restaurant IST availability & midnight-crossing schedule engine', () => {
  it('blocks restaurants with isOpen=false regardless of hours', () => {
    const res = checkRestaurantAvailability(
      false,
      '10:00-23:00',
      istDate('2026-12-26T14:00:00+05:30'),
    );
    expect(res.available).toBe(false);
    expect(res.reason).toContain('is_open=false');
  });

  it('handles standard daytime schedule 10:00-23:00 IST boundaries', () => {
    expect(
      checkRestaurantAvailability(
        true,
        '10:00-23:00',
        istDate('2026-12-26T09:59:00+05:30'),
      ).available,
    ).toBe(false);

    expect(
      checkRestaurantAvailability(
        true,
        '10:00-23:00',
        istDate('2026-12-26T10:00:00+05:30'),
      ).available,
    ).toBe(true);

    expect(
      checkRestaurantAvailability(
        true,
        '10:00-23:00',
        istDate('2026-12-26T22:59:00+05:30'),
      ).available,
    ).toBe(true);

    expect(
      checkRestaurantAvailability(
        true,
        '10:00-23:00',
        istDate('2026-12-26T23:00:00+05:30'),
      ).available,
    ).toBe(false);
  });

  it('correctly evaluates midnight-crossing hours 18:00-02:00 IST', () => {
    const parsed = parseOpenHours('18:00-02:00');
    expect(parsed?.crossesMidnight).toBe(true);

    // Afternoon 13:30 IST -> closed
    expect(
      checkRestaurantAvailability(
        true,
        '18:00-02:00',
        istDate('2026-12-26T13:30:00+05:30'),
      ).available,
    ).toBe(false);

    // Evening 18:00 IST -> open
    expect(
      checkRestaurantAvailability(
        true,
        '18:00-02:00',
        istDate('2026-12-26T18:00:00+05:30'),
      ).available,
    ).toBe(true);

    // Late night 23:45 IST -> open
    expect(
      checkRestaurantAvailability(
        true,
        '18:00-02:00',
        istDate('2026-12-26T23:45:00+05:30'),
      ).available,
    ).toBe(true);

    // Post-midnight 01:30 IST -> open
    expect(
      checkRestaurantAvailability(
        true,
        '18:00-02:00',
        istDate('2026-12-27T01:30:00+05:30'),
      ).available,
    ).toBe(true);

    // Closing boundary 02:00 IST -> closed
    expect(
      checkRestaurantAvailability(
        true,
        '18:00-02:00',
        istDate('2026-12-27T02:00:00+05:30'),
      ).available,
    ).toBe(false);
  });

  it('rejects invalid or missing opening hours', () => {
    expect(
      checkRestaurantAvailability(true, '', istDate('2026-12-26T14:00:00+05:30'))
        .available,
    ).toBe(false);
    expect(
      checkRestaurantAvailability(
        true,
        '25:00-26:00',
        istDate('2026-12-26T14:00:00+05:30'),
      ).available,
    ).toBe(false);
    expect(
      checkRestaurantAvailability(
        true,
        '10:00-10:00',
        istDate('2026-12-26T14:00:00+05:30'),
      ).available,
    ).toBe(false);
  });
});
