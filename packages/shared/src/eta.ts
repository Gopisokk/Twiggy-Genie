import {
  DEFAULT_DELIVERY_SPEED_KMH,
  DEFAULT_DISPATCH_OVERHEAD_MINUTES,
} from './constants.js';

const EARTH_RADIUS_KM = 6371;

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

export function assertValidCoordinates(lat: number, lng: number, label = 'coordinates'): void {
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
    throw new Error(`Invalid latitude for ${label}: ${String(lat)}`);
  }
  if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
    throw new Error(`Invalid longitude for ${label}: ${String(lng)}`);
  }
}

export function haversineDistanceKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  assertValidCoordinates(lat1, lng1, 'origin');
  assertValidCoordinates(lat2, lng2, 'destination');

  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

export interface EtaInput {
  prepMinutes: number;
  restaurantLat: number;
  restaurantLng: number;
  deliveryLat: number;
  deliveryLng: number;
  speedKmh?: number;
  dispatchOverheadMinutes?: number;
}

export interface EtaBreakdown {
  distanceKm: number;
  prepMinutes: number;
  travelMinutes: number;
  totalEtaMinutes: number;
}

/**
 * Deterministic delivery ETA model:
 *   travelMinutes = ceil((distanceKm / speedKmh) * 60 + dispatchOverheadMinutes)
 *   totalEtaMinutes = ceil(prepMinutes) + travelMinutes
 * Always rounds up via Math.ceil so delivery time is never underestimated.
 */
export function calculateEtaMinutes(input: EtaInput): EtaBreakdown {
  if (!Number.isFinite(input.prepMinutes) || input.prepMinutes < 0) {
    throw new Error(`Invalid preparation time: ${String(input.prepMinutes)}`);
  }

  const speedKmh = input.speedKmh ?? DEFAULT_DELIVERY_SPEED_KMH;
  if (!Number.isFinite(speedKmh) || speedKmh <= 0) {
    throw new Error(`Invalid delivery speed: ${String(speedKmh)}`);
  }

  const dispatchOverheadMinutes =
    input.dispatchOverheadMinutes ?? DEFAULT_DISPATCH_OVERHEAD_MINUTES;
  if (!Number.isFinite(dispatchOverheadMinutes) || dispatchOverheadMinutes < 0) {
    throw new Error(`Invalid dispatch overhead: ${String(dispatchOverheadMinutes)}`);
  }

  const distanceKm = haversineDistanceKm(
    input.restaurantLat,
    input.restaurantLng,
    input.deliveryLat,
    input.deliveryLng,
  );

  const rawTravel = (distanceKm / speedKmh) * 60 + dispatchOverheadMinutes;
  const travelMinutes = Math.ceil(rawTravel);
  const prepMinutes = Math.ceil(input.prepMinutes);
  const totalEtaMinutes = prepMinutes + travelMinutes;

  return {
    distanceKm: Number(distanceKm.toFixed(2)),
    prepMinutes,
    travelMinutes,
    totalEtaMinutes,
  };
}
