/**
 * Waypoint pattern generators. All work on a local east/north plane in metres,
 * so spacing and radii are true distances at any latitude.
 *
 *   survey    - boustrophedon ("lawnmower") lines clipped to a polygon,
 *               concave shapes included, optional crosshatch
 *   perimeter - fly the outline of a polygon, optionally inset, N laps
 *   orbit     - circle a point at a radius, N laps
 *   spiral    - Archimedean spiral around a point, inward or outward
 */

import { centroid, localFrame, type EN, type LatLng } from "./geo";
import { makeWaypoint } from "./plan";
import type { PlanWaypoint } from "./types";

/** Safety cap so a tiny spacing over a huge area cannot hang the browser. */
export const MAX_PATTERN_POINTS = 2000;

const rotate = ([x, y]: EN, a: number): EN => [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)];

export interface SurveyOptions {
  altitude: number;
  /** Distance between adjacent lines, metres. */
  spacing: number;
  /** Bearing of the survey lines, degrees clockwise from north. */
  angleDeg: number;
  /** Fly a second pass at angle + 90 degrees. */
  crosshatch?: boolean;
  /** Extend each line beyond the polygon edge, metres (lets the vehicle settle before the area). */
  overshoot?: number;
}

/** Lines of a single survey pass over `polygon`, as [start, end] pairs in [lat, lng]. */
function surveyPass(polygon: LatLng[], spacing: number, angleDeg: number, overshoot: number): LatLng[][] {
  const frame = localFrame(centroid(polygon));
  // Rotate so survey lines run along +x: a bearing θ has math angle 90° - θ.
  const alpha = ((90 - angleDeg) * Math.PI) / 180;
  const pts = polygon.map((p) => rotate(frame.toEN(p), -alpha));
  const ys = pts.map((p) => p[1]);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const lines: LatLng[][] = [];
  let row = 0;
  for (let y = minY + spacing / 2; y < maxY; y += spacing, row++) {
    // Intersections of the horizontal line y with every polygon edge.
    const xs: number[] = [];
    for (let i = 0; i < pts.length; i++) {
      const [x1, y1] = pts[i];
      const [x2, y2] = pts[(i + 1) % pts.length];
      if (y1 > y !== y2 > y) xs.push(x1 + ((y - y1) * (x2 - x1)) / (y2 - y1));
    }
    xs.sort((a, b) => a - b);
    // Inside segments are consecutive pairs (even-odd rule): concave shapes give several.
    const segments: [number, number][] = [];
    for (let i = 0; i + 1 < xs.length; i += 2) segments.push([xs[i] - overshoot, xs[i + 1] + overshoot]);
    if (segments.length === 0) continue;
    // Serpentine: alternate direction each row.
    const ordered = row % 2 === 0 ? segments : segments.reverse().map(([a, b]) => [b, a] as [number, number]);
    for (const [a, b] of ordered) {
      lines.push([frame.toLatLng(rotate([a, y], alpha)), frame.toLatLng(rotate([b, y], alpha))]);
    }
  }
  return lines;
}

export function generateSurvey(polygon: LatLng[], options: SurveyOptions): PlanWaypoint[] {
  if (polygon.length < 3) throw new Error("Draw an area with at least 3 points first.");
  if (!(options.spacing > 0)) throw new Error("Line spacing must be greater than 0.");
  const overshoot = Math.max(0, options.overshoot ?? 0);
  const passes = [surveyPass(polygon, options.spacing, options.angleDeg, overshoot)];
  if (options.crosshatch) passes.push(surveyPass(polygon, options.spacing, options.angleDeg + 90, overshoot));
  const points = passes.flat(2);
  if (points.length > MAX_PATTERN_POINTS) {
    throw new Error(`That would create ${points.length} waypoints; increase the spacing (limit ${MAX_PATTERN_POINTS}).`);
  }
  return points.map(([lat, lng]) => makeWaypoint(lat, lng, options.altitude));
}

export interface PerimeterOptions {
  altitude: number;
  laps?: number;
  /** Fly this many metres inside the outline (negative = outside). */
  inset?: number;
  clockwise?: boolean;
}

export function generatePerimeter(polygon: LatLng[], options: PerimeterOptions): PlanWaypoint[] {
  if (polygon.length < 3) throw new Error("Draw an area with at least 3 points first.");
  const laps = Math.max(1, Math.floor(options.laps ?? 1));
  const frame = localFrame(centroid(polygon));
  let pts = polygon.map(frame.toEN);
  // Orientation by signed area: positive = counter-clockwise on the EN plane.
  const signedArea = pts.reduce((s, [x1, y1], i) => {
    const [x2, y2] = pts[(i + 1) % pts.length];
    return s + (x1 * y2 - x2 * y1);
  }, 0);
  const isCcw = signedArea > 0;
  const wantCcw = options.clockwise === false;
  if (isCcw !== wantCcw) pts = [...pts].reverse();
  const inset = options.inset ?? 0;
  if (inset !== 0) {
    // Move each vertex along the inward bisector (adequate for gentle insets).
    const ccw = wantCcw;
    pts = pts.map((p, i) => {
      const prev = pts[(i - 1 + pts.length) % pts.length];
      const next = pts[(i + 1) % pts.length];
      const n1 = normal(prev, p, ccw);
      const n2 = normal(p, next, ccw);
      const bx = n1[0] + n2[0];
      const by = n1[1] + n2[1];
      const len = Math.hypot(bx, by) || 1;
      const cosHalf = Math.max(0.25, (n1[0] * bx + n1[1] * by) / len);
      return [p[0] + (bx / len) * (inset / cosHalf), p[1] + (by / len) * (inset / cosHalf)] as EN;
    });
  }
  const loop = pts.map((p) => frame.toLatLng(p));
  const result: LatLng[] = [];
  for (let lap = 0; lap < laps; lap++) result.push(...loop);
  result.push(loop[0]); // close the final lap
  return result.map(([lat, lng]) => makeWaypoint(lat, lng, options.altitude));
}

/** Unit normal of edge a->b pointing into the polygon. */
function normal(a: EN, b: EN, ccw: boolean): EN {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = Math.hypot(dx, dy) || 1;
  // For a CCW polygon the interior is on the left of each edge.
  return ccw ? [-dy / len, dx / len] : [dy / len, -dx / len];
}

export interface OrbitOptions {
  altitude: number;
  radius: number;
  laps?: number;
  /** Points per lap; more points give a rounder path. */
  pointsPerLap?: number;
  clockwise?: boolean;
  /** Bearing of the first point from the centre, degrees. */
  startBearing?: number;
}

export function generateOrbit(center: LatLng, options: OrbitOptions): PlanWaypoint[] {
  if (!(options.radius > 0)) throw new Error("Radius must be greater than 0.");
  const laps = Math.max(1, Math.floor(options.laps ?? 1));
  const n = Math.max(4, Math.floor(options.pointsPerLap ?? 12));
  const frame = localFrame(center);
  const dir = options.clockwise === false ? -1 : 1;
  const start = options.startBearing ?? 0;
  const out: PlanWaypoint[] = [];
  for (let i = 0; i <= laps * n; i++) {
    const bearing = ((start + (dir * 360 * i) / n) * Math.PI) / 180;
    const [lat, lng] = frame.toLatLng([Math.sin(bearing) * options.radius, Math.cos(bearing) * options.radius]);
    out.push(makeWaypoint(lat, lng, options.altitude));
  }
  if (out.length > MAX_PATTERN_POINTS) throw new Error(`Too many points (limit ${MAX_PATTERN_POINTS}).`);
  return out;
}

export interface SpiralOptions {
  altitude: number;
  outerRadius: number;
  innerRadius?: number;
  turns?: number;
  pointsPerTurn?: number;
  outward?: boolean;
  clockwise?: boolean;
}

export function generateSpiral(center: LatLng, options: SpiralOptions): PlanWaypoint[] {
  if (!(options.outerRadius > 0)) throw new Error("Outer radius must be greater than 0.");
  const turns = Math.max(1, options.turns ?? 3);
  const perTurn = Math.max(6, Math.floor(options.pointsPerTurn ?? 16));
  const inner = Math.min(Math.max(0, options.innerRadius ?? 0), options.outerRadius * 0.95);
  const total = Math.round(turns * perTurn);
  if (total + 1 > MAX_PATTERN_POINTS) throw new Error(`Too many points (limit ${MAX_PATTERN_POINTS}).`);
  const frame = localFrame(center);
  const dir = options.clockwise === false ? -1 : 1;
  const pts: PlanWaypoint[] = [];
  for (let i = 0; i <= total; i++) {
    const f = i / total;
    const bearing = dir * f * turns * 2 * Math.PI;
    const r = inner + f * (options.outerRadius - inner);
    const [lat, lng] = frame.toLatLng([Math.sin(bearing) * r, Math.cos(bearing) * r]);
    pts.push(makeWaypoint(lat, lng, options.altitude));
  }
  return options.outward === false ? pts.reverse() : pts;
}

// ── Templates ────────────────────────────────────────────────────────────────

/** A waypoint stored relative to the pattern's centroid, so a template can be dropped anywhere. */
export interface TemplateWaypoint extends Omit<PlanWaypoint, "lat" | "lng"> {
  east: number;
  north: number;
}

export function toTemplate(waypoints: PlanWaypoint[]): TemplateWaypoint[] {
  if (waypoints.length === 0) return [];
  const frame = localFrame(centroid(waypoints.map((w) => [w.lat, w.lng] as LatLng)));
  return waypoints.map(({ lat, lng, ...rest }) => {
    const [east, north] = frame.toEN([lat, lng]);
    return { ...rest, east: Math.round(east * 100) / 100, north: Math.round(north * 100) / 100 };
  });
}

export function fromTemplate(template: TemplateWaypoint[], at: LatLng): PlanWaypoint[] {
  const frame = localFrame(at);
  return template.map(({ east, north, ...rest }) => {
    const [lat, lng] = frame.toLatLng([east, north]);
    return { ...rest, lat, lng };
  });
}
