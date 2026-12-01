/**
 * Small geodesy helpers for mission planning. Missions span metres to a few
 * kilometres, so a local east/north (ENU) tangent plane around a reference
 * point is accurate to well under a metre and keeps pattern maths simple.
 * Coordinates are [lat, lng] in degrees unless noted.
 */

export type LatLng = [number, number];
/** Local plane coordinates in metres: [east, north]. */
export type EN = [number, number];

const EARTH_RADIUS_M = 6_371_008.8;
const toRad = (d: number) => (d * Math.PI) / 180;
const toDeg = (r: number) => (r * 180) / Math.PI;

export function isValidLatLng(lat: unknown, lng: unknown): boolean {
  return (
    typeof lat === "number" &&
    typeof lng === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

/** Great-circle distance in metres. */
export function haversine(a: LatLng, b: LatLng): number {
  const dLat = toRad(b[0] - a[0]);
  const dLng = toRad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Total length of a polyline in metres. */
export function pathLength(points: LatLng[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += haversine(points[i - 1], points[i]);
  return total;
}

/** Initial bearing from a to b, degrees clockwise from north in [0, 360). */
export function bearing(a: LatLng, b: LatLng): number {
  const φ1 = toRad(a[0]);
  const φ2 = toRad(b[0]);
  const Δλ = toRad(b[1] - a[1]);
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

/** A local tangent plane anchored at `origin`. */
export function localFrame(origin: LatLng) {
  const mPerDegLat = (Math.PI * EARTH_RADIUS_M) / 180;
  const mPerDegLng = mPerDegLat * Math.cos(toRad(origin[0]));
  return {
    toEN([lat, lng]: LatLng): EN {
      return [(lng - origin[1]) * mPerDegLng, (lat - origin[0]) * mPerDegLat];
    },
    toLatLng([e, n]: EN): LatLng {
      return [origin[0] + n / mPerDegLat, origin[1] + e / mPerDegLng];
    },
  };
}

/** Point `distance` metres from `from` along `bearingDeg`. */
export function destination(from: LatLng, bearingDeg: number, distance: number): LatLng {
  const δ = distance / EARTH_RADIUS_M;
  const θ = toRad(bearingDeg);
  const φ1 = toRad(from[0]);
  const λ1 = toRad(from[1]);
  const φ2 = Math.asin(Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ));
  const λ2 = λ1 + Math.atan2(Math.sin(θ) * Math.sin(δ) * Math.cos(φ1), Math.cos(δ) - Math.sin(φ1) * Math.sin(φ2));
  return [toDeg(φ2), ((toDeg(λ2) + 540) % 360) - 180];
}

/** Arithmetic centroid of points (fine for the small extents missions cover). */
export function centroid(points: LatLng[]): LatLng {
  if (points.length === 0) return [0, 0];
  let lat = 0;
  let lng = 0;
  for (const [a, b] of points) {
    lat += a;
    lng += b;
  }
  return [lat / points.length, lng / points.length];
}

/** Ray-casting point-in-polygon on the local plane (polygon need not be closed). */
export function pointInPolygon(point: LatLng, polygon: LatLng[]): boolean {
  if (polygon.length < 3) return false;
  const frame = localFrame(point);
  const poly = polygon.map(frame.toEN);
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > 0 !== yj > 0 && 0 < ((xj - xi) * (0 - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function pointInCircle(point: LatLng, center: LatLng, radius: number): boolean {
  return haversine(point, center) <= radius;
}

/** Polygon area in square metres (shoelace on the local plane). */
export function polygonArea(polygon: LatLng[]): number {
  if (polygon.length < 3) return 0;
  const frame = localFrame(centroid(polygon));
  const p = polygon.map(frame.toEN);
  let sum = 0;
  for (let i = 0; i < p.length; i++) {
    const [x1, y1] = p[i];
    const [x2, y2] = p[(i + 1) % p.length];
    sum += x1 * y2 - x2 * y1;
  }
  return Math.abs(sum) / 2;
}

/** True when two polygon edges (other than neighbours) cross: an invalid fence. */
export function polygonSelfIntersects(polygon: LatLng[]): boolean {
  const n = polygon.length;
  if (n < 4) return false;
  const frame = localFrame(centroid(polygon));
  const p = polygon.map(frame.toEN);
  const cross = (o: EN, a: EN, b: EN) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const segmentsCross = (a: EN, b: EN, c: EN, d: EN) => {
    const d1 = cross(c, d, a);
    const d2 = cross(c, d, b);
    const d3 = cross(a, b, c);
    const d4 = cross(a, b, d);
    return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
  };
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (Math.abs(i - j) <= 1 || (i === 0 && j === n - 1)) continue;
      if (segmentsCross(p[i], p[(i + 1) % n], p[j], p[(j + 1) % n])) return true;
    }
  }
  return false;
}
