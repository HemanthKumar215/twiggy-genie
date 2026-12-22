export interface LatLng { lat: number; lng: number }

/** Great-circle distance in km. */
export function haversineKm(a: LatLng, b: LatLng): number {
  const R = 6371;
  const t = Math.PI / 180;
  const dLat = (b.lat - a.lat) * t;
  const dLng = (b.lng - a.lng) * t;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * t) * Math.cos(b.lat * t) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Rider handover + riding at an average 20 km/h in city traffic. */
export const PICKUP_MINUTES = 4;
export const RIDER_KMPH = 20;

export function travelMinutes(km: number): number {
  return Math.round(PICKUP_MINUTES + (km / RIDER_KMPH) * 60);
}

/** Delivery ETA = prep time + distance-based travel time. */
export function etaMinutes(prepMinutes: number, km: number): number {
  return prepMinutes + travelMinutes(km);
}
