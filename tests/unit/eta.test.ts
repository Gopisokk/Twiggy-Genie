import { describe, expect, it } from 'vitest';
import {
  calculateEtaMinutes,
  getCityCentre,
  haversineDistanceKm,
} from '../../packages/shared/src/index.js';

describe('ETA & Haversine distance engine', () => {
  it('computes 0 km and ceiling overhead when coordinates match', () => {
    const res = calculateEtaMinutes({
      prepMinutes: 15,
      restaurantLat: 12.9716,
      restaurantLng: 77.5946,
      deliveryLat: 12.9716,
      deliveryLng: 77.5946,
      speedKmh: 24,
      dispatchOverheadMinutes: 4,
    });
    expect(res.distanceKm).toBe(0);
    expect(res.travelMinutes).toBe(4);
    expect(res.totalEtaMinutes).toBe(19);
  });

  it('uses Math.ceil so fractional travel time is never underestimated', () => {
    // ~1.0 km apart -> at 24 km/h = 2.5 min + 0 overhead -> ceil(2.5) = 3 min
    const d = haversineDistanceKm(12.9716, 77.5946, 12.9806, 77.5946);
    expect(d).toBeGreaterThan(0.95);
    expect(d).toBeLessThan(1.05);

    const eta = calculateEtaMinutes({
      prepMinutes: 10,
      restaurantLat: 12.9716,
      restaurantLng: 77.5946,
      deliveryLat: 12.9806,
      deliveryLng: 77.5946,
      speedKmh: 24,
      dispatchOverheadMinutes: 0,
    });
    expect(eta.travelMinutes).toBe(3);
    expect(eta.totalEtaMinutes).toBe(13);
  });

  it('computes longer distances accurately and scales with configurable speed', () => {
    const slow = calculateEtaMinutes({
      prepMinutes: 12,
      restaurantLat: 12.91177,
      restaurantLng: 77.5361,
      deliveryLat: 13.04221,
      deliveryLng: 77.61355,
      speedKmh: 20,
      dispatchOverheadMinutes: 4,
    });
    const fast = calculateEtaMinutes({
      prepMinutes: 12,
      restaurantLat: 12.91177,
      restaurantLng: 77.5361,
      deliveryLat: 13.04221,
      deliveryLng: 77.61355,
      speedKmh: 36,
      dispatchOverheadMinutes: 4,
    });
    expect(slow.distanceKm).toBeGreaterThan(15);
    expect(slow.totalEtaMinutes).toBeGreaterThan(fast.totalEtaMinutes);
  });

  it('rejects out-of-range coordinates and negative speed/prep', () => {
    expect(() => haversineDistanceKm(95, 77, 12, 77)).toThrow();
    expect(() => haversineDistanceKm(12, 185, 12, 77)).toThrow();
    expect(() =>
      calculateEtaMinutes({
        prepMinutes: -5,
        restaurantLat: 12,
        restaurantLng: 77,
        deliveryLat: 12,
        deliveryLng: 77,
      }),
    ).toThrow();
    expect(() =>
      calculateEtaMinutes({
        prepMinutes: 10,
        restaurantLat: 12,
        restaurantLng: 77,
        deliveryLat: 12,
        deliveryLng: 77,
        speedKmh: 0,
      }),
    ).toThrow();
  });

  it('resolves city-centre fallback coordinates for all 6 cities', () => {
    for (const city of [
      'Bengaluru',
      'Mumbai',
      'Delhi',
      'Hyderabad',
      'Pune',
      'Chennai',
    ]) {
      expect(getCityCentre(city)).not.toBeNull();
    }
    expect(getCityCentre('bangalore')).toEqual(getCityCentre('Bengaluru'));
    expect(getCityCentre('Atlantis')).toBeNull();
  });
});
