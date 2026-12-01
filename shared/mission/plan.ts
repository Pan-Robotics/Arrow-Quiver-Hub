/**
 * Compile, validate and summarise a mission plan.
 *
 * `buildPlan` is the single place MAVLink mission items are produced: the Hub
 * puts its output in the upload_mission job, the companion only assigns seq
 * numbers and writes them, and the QGC / WPL exporters reuse it. So what the
 * operator exports is exactly what the flight controller receives.
 *
 * ArduPilot specifics (the Quiver fleet runs ArduCopter):
 *   - Mission item 0 is the home position; the FC overwrites it. We send a
 *     placeholder at the first waypoint (as QGroundControl does) so no real
 *     command is ever lost in slot 0.
 *   - The mission starts with NAV_TAKEOFF; arming then switching to AUTO
 *     climbs out from the ground.
 *   - Fence and rally items go to their own stores (MAV_MISSION_TYPE_FENCE /
 *     _RALLY). Fence *action* and altitude limits are FC parameters
 *     (FENCE_ACTION, FENCE_ALT_MAX, FENCE_ENABLE), not per-fence fields.
 */

import {
  centroid,
  haversine,
  isValidLatLng,
  pathLength,
  pointInCircle,
  pointInPolygon,
  polygonSelfIntersects,
  type LatLng,
} from "./geo";
import {
  ESTIMATE_FALLBACK_SPEED,
  LIMITS,
  MAV_CMD,
  MAV_FRAME,
  WAYPOINT_COMMAND_LABELS,
  isWaypointCommand,
  type BuiltPlan,
  type MavItem,
  type MissionPlan,
  type PlanFence,
  type PlanWaypoint,
} from "./types";

const degE7 = (deg: number) => Math.round(deg * 1e7);

function item(command: number, frame: number, fields: Partial<Omit<MavItem, "command" | "frame">> = {}): MavItem {
  return {
    command,
    frame,
    param1: 0,
    param2: 0,
    param3: 0,
    param4: 0,
    x: 0,
    y: 0,
    z: 0,
    autocontinue: 1,
    ...fields,
  };
}

function speedItem(speed: number): MavItem {
  // param1 1 = ground speed, param2 = m/s, param3 -1 = keep throttle.
  return item(MAV_CMD.DO_CHANGE_SPEED, MAV_FRAME.MISSION, { param1: 1, param2: speed, param3: -1 });
}

/** Commands after which the FC never advances (the vehicle lands or loiters forever). */
const TERMINAL_COMMANDS: ReadonlySet<number> = new Set([MAV_CMD.NAV_LAND, MAV_CMD.NAV_LOITER_UNLIM]);

/** Altitude the takeoff climbs to: the first waypoint's, when it is relative to home. */
export function takeoffAltitude(plan: MissionPlan): number {
  const first = plan.waypoints[0];
  return first && first.frame === "relative" ? first.alt : plan.settings.defaultAltitude;
}

export function buildMissionItems(plan: MissionPlan): MavItem[] {
  const wps = plan.waypoints;
  if (wps.length === 0) return [];
  const items: MavItem[] = [];

  // 0: home placeholder (ArduPilot replaces it with the real home position).
  items.push(item(MAV_CMD.NAV_WAYPOINT, MAV_FRAME.GLOBAL, { x: degE7(wps[0].lat), y: degE7(wps[0].lng), z: 0 }));
  // 1: climb out.
  items.push(item(MAV_CMD.NAV_TAKEOFF, MAV_FRAME.GLOBAL_RELATIVE_ALT, { z: takeoffAltitude(plan) }));

  let currentSpeed: number | null = null;
  if (plan.settings.defaultSpeed > 0) {
    items.push(speedItem(plan.settings.defaultSpeed));
    currentSpeed = plan.settings.defaultSpeed;
  }

  for (const wp of wps) {
    if (wp.speed != null && wp.speed > 0 && wp.speed !== currentSpeed) {
      items.push(speedItem(wp.speed));
      currentSpeed = wp.speed;
    }
    const frame = wp.frame === "terrain" ? MAV_FRAME.GLOBAL_TERRAIN_ALT : MAV_FRAME.GLOBAL_RELATIVE_ALT;
    const position = { x: degE7(wp.lat), y: degE7(wp.lng), z: wp.alt };
    switch (wp.command) {
      case MAV_CMD.NAV_WAYPOINT:
      case MAV_CMD.NAV_SPLINE_WAYPOINT:
        items.push(item(wp.command, frame, { ...position, param1: wp.holdTime }));
        break;
      case MAV_CMD.NAV_LOITER_TIME:
        items.push(item(wp.command, frame, { ...position, param1: wp.holdTime }));
        break;
      case MAV_CMD.NAV_LOITER_UNLIM:
      case MAV_CMD.NAV_LAND:
        items.push(item(wp.command, frame, position));
        break;
    }
  }

  const last = wps[wps.length - 1];
  if (plan.settings.rtlAfterMission && !TERMINAL_COMMANDS.has(last.command)) {
    items.push(item(MAV_CMD.NAV_RETURN_TO_LAUNCH, MAV_FRAME.MISSION));
  }
  return items;
}

export function buildFenceItems(fences: PlanFence[]): MavItem[] {
  const items: MavItem[] = [];
  for (const fence of fences) {
    if (fence.kind === "polygon") {
      const command = fence.inclusion
        ? MAV_CMD.NAV_FENCE_POLYGON_VERTEX_INCLUSION
        : MAV_CMD.NAV_FENCE_POLYGON_VERTEX_EXCLUSION;
      // Every vertex carries the polygon's vertex count in param1.
      for (const [lat, lng] of fence.vertices) {
        items.push(item(command, MAV_FRAME.GLOBAL, { param1: fence.vertices.length, x: degE7(lat), y: degE7(lng) }));
      }
    } else if (fence.center && fence.radius != null) {
      const command = fence.inclusion ? MAV_CMD.NAV_FENCE_CIRCLE_INCLUSION : MAV_CMD.NAV_FENCE_CIRCLE_EXCLUSION;
      items.push(
        item(command, MAV_FRAME.GLOBAL, { param1: fence.radius, x: degE7(fence.center[0]), y: degE7(fence.center[1]) })
      );
    }
  }
  return items;
}

export function buildRallyItems(plan: MissionPlan): MavItem[] {
  return plan.rally.map((r) =>
    item(MAV_CMD.NAV_RALLY_POINT, MAV_FRAME.GLOBAL_RELATIVE_ALT, { x: degE7(r.lat), y: degE7(r.lng), z: r.alt })
  );
}

export function buildPlan(plan: MissionPlan): BuiltPlan {
  return {
    mission: buildMissionItems(plan),
    fence: buildFenceItems(plan.fences),
    rally: buildRallyItems(plan),
  };
}

// ── Validation ───────────────────────────────────────────────────────────────

export interface PlanIssue {
  /** "error" blocks upload; "warning" is shown but allowed. */
  level: "error" | "warning";
  message: string;
  /** What the issue points at, for highlighting in the editor. */
  target?: { kind: "waypoint" | "fence" | "rally" | "settings"; index?: number };
}

export interface PlanValidation {
  ok: boolean;
  errors: PlanIssue[];
  warnings: PlanIssue[];
}

const wpName = (i: number) => `Waypoint ${i + 1}`;

function inRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

export function validatePlan(plan: MissionPlan): PlanValidation {
  const issues: PlanIssue[] = [];
  const error = (message: string, target?: PlanIssue["target"]) => issues.push({ level: "error", message, target });
  const warn = (message: string, target?: PlanIssue["target"]) => issues.push({ level: "warning", message, target });
  const { settings, waypoints, fences, rally } = plan;

  // Settings
  if (!inRange(settings.defaultAltitude, LIMITS.minAltitude, LIMITS.maxAltitude)) {
    error(`Default altitude must be ${LIMITS.minAltitude}–${LIMITS.maxAltitude} m.`, { kind: "settings" });
  }
  if (!inRange(settings.defaultSpeed, 0, LIMITS.maxSpeed)) {
    error(`Mission speed must be 0–${LIMITS.maxSpeed} m/s (0 keeps the flight controller's speed).`, { kind: "settings" });
  }

  // Waypoints
  if (waypoints.length === 0) error("Add at least one waypoint.", { kind: "waypoint" });
  if (waypoints.length > LIMITS.maxWaypoints) {
    error(`Too many waypoints (${waypoints.length}); the limit is ${LIMITS.maxWaypoints}.`, { kind: "waypoint" });
  }
  let terminalAt = -1;
  waypoints.forEach((wp, i) => {
    const target = { kind: "waypoint" as const, index: i };
    if (!isWaypointCommand(wp.command)) error(`${wpName(i)}: unsupported command ${wp.command}.`, target);
    if (!isValidLatLng(wp.lat, wp.lng)) error(`${wpName(i)}: invalid position.`, target);
    if (wp.command !== MAV_CMD.NAV_LAND && !inRange(wp.alt, LIMITS.minAltitude, LIMITS.maxAltitude)) {
      error(`${wpName(i)}: altitude must be ${LIMITS.minAltitude}–${LIMITS.maxAltitude} m.`, target);
    }
    if (!inRange(wp.holdTime, 0, LIMITS.maxHoldTime)) {
      error(`${wpName(i)}: hold time must be 0–${LIMITS.maxHoldTime} s.`, target);
    }
    if (wp.speed != null && !inRange(wp.speed, 0.1, LIMITS.maxSpeed)) {
      error(`${wpName(i)}: speed must be 0.1–${LIMITS.maxSpeed} m/s.`, target);
    }
    if (wp.frame === "terrain" && i === 0) {
      warn(`${wpName(i)}: terrain-relative altitude needs terrain data on the FC (TERRAIN_ENABLE=1).`, target);
    }
    if (terminalAt >= 0 && i === terminalAt + 1) {
      const label = WAYPOINT_COMMAND_LABELS[waypoints[terminalAt].command] ?? "terminal command";
      warn(`${wpName(i)} onward will never be flown: ${wpName(terminalAt)} is "${label}".`, target);
    }
    if (terminalAt < 0 && TERMINAL_COMMANDS.has(wp.command)) terminalAt = i;
    if (i > 0 && isValidLatLng(wp.lat, wp.lng) && isValidLatLng(waypoints[i - 1].lat, waypoints[i - 1].lng)) {
      const leg = haversine([waypoints[i - 1].lat, waypoints[i - 1].lng], [wp.lat, wp.lng]);
      if (leg > LIMITS.longLegMetres) {
        warn(`${wpName(i)} is ${(leg / 1000).toFixed(1)} km from the previous waypoint.`, target);
      }
    }
  });

  // Fences
  if (fences.length > LIMITS.maxFences) error(`Too many fences (${fences.length}); the limit is ${LIMITS.maxFences}.`);
  fences.forEach((fence, i) => {
    const target = { kind: "fence" as const, index: i };
    const name = `Fence ${i + 1}`;
    if (fence.kind === "polygon") {
      if (fence.vertices.length < 3) error(`${name}: a polygon needs at least 3 points.`, target);
      if (fence.vertices.length > LIMITS.maxFenceVertices) {
        error(`${name}: at most ${LIMITS.maxFenceVertices} points.`, target);
      }
      if (fence.vertices.some(([lat, lng]) => !isValidLatLng(lat, lng))) error(`${name}: invalid point.`, target);
      else if (polygonSelfIntersects(fence.vertices)) error(`${name}: edges cross each other.`, target);
    } else {
      if (!fence.center || !isValidLatLng(fence.center[0], fence.center[1])) error(`${name}: invalid centre.`, target);
      if (!inRange(fence.radius, 1, LIMITS.maxCircleRadius)) {
        error(`${name}: radius must be 1–${LIMITS.maxCircleRadius} m.`, target);
      }
    }
  });

  // Waypoints vs fences: inside an exclusion zone, or outside every inclusion zone.
  const validFences = fences.filter(
    (f) =>
      (f.kind === "polygon" && f.vertices.length >= 3) ||
      (f.kind === "circle" && f.center != null && f.radius != null && f.radius > 0)
  );
  const contains = (f: PlanFence, p: LatLng) =>
    f.kind === "polygon" ? pointInPolygon(p, f.vertices) : pointInCircle(p, f.center!, f.radius!);
  const inclusions = validFences.filter((f) => f.inclusion);
  const exclusions = validFences.filter((f) => !f.inclusion);
  const checkPoint = (p: LatLng, label: string, target: PlanIssue["target"], level: "error" | "warning") => {
    if (inclusions.length > 0 && !inclusions.some((f) => contains(f, p))) {
      (level === "error" ? error : warn)(`${label} is outside every inclusion fence.`, target);
    }
    const hit = exclusions.findIndex((f) => contains(f, p));
    if (hit >= 0) (level === "error" ? error : warn)(`${label} is inside an exclusion fence.`, target);
  };
  waypoints.forEach((wp, i) => {
    if (isValidLatLng(wp.lat, wp.lng)) checkPoint([wp.lat, wp.lng], wpName(i), { kind: "waypoint", index: i }, "error");
  });

  // Rally points
  if (rally.length > LIMITS.maxRally) error(`Too many rally points (${rally.length}); the limit is ${LIMITS.maxRally}.`);
  rally.forEach((r, i) => {
    const target = { kind: "rally" as const, index: i };
    const name = `Rally point ${i + 1}`;
    if (!isValidLatLng(r.lat, r.lng)) error(`${name}: invalid position.`, target);
    else checkPoint([r.lat, r.lng], name, target, "warning");
    if (!inRange(r.alt, LIMITS.minAltitude, LIMITS.maxAltitude)) {
      error(`${name}: altitude must be ${LIMITS.minAltitude}–${LIMITS.maxAltitude} m.`, target);
    }
  });

  const errors = issues.filter((i) => i.level === "error");
  const warnings = issues.filter((i) => i.level === "warning");
  return { ok: errors.length === 0, errors, warnings };
}

// ── Statistics ───────────────────────────────────────────────────────────────

export interface PlanStats {
  /** Horizontal path length over the waypoints, plus the return leg when RTL is appended. */
  distanceM: number;
  /** Rough flight time: climb + legs at their speeds + holds. */
  durationS: number;
  waypointCount: number;
}

const CLIMB_RATE = 2.5; // m/s, ArduCopter WPNAV_SPEED_UP default

export function planStats(plan: MissionPlan): PlanStats {
  const wps = plan.waypoints.filter((w) => isValidLatLng(w.lat, w.lng));
  if (wps.length === 0) return { distanceM: 0, durationS: 0, waypointCount: 0 };
  let speed = plan.settings.defaultSpeed > 0 ? plan.settings.defaultSpeed : ESTIMATE_FALLBACK_SPEED;
  let distance = 0;
  let duration = takeoffAltitude(plan) / CLIMB_RATE;
  for (let i = 0; i < wps.length; i++) {
    if (wps[i].speed != null && wps[i].speed! > 0) speed = wps[i].speed!;
    if (i > 0) {
      const leg = haversine([wps[i - 1].lat, wps[i - 1].lng], [wps[i].lat, wps[i].lng]);
      distance += leg;
      duration += leg / speed;
    }
    if (wps[i].command !== MAV_CMD.NAV_LOITER_UNLIM) duration += wps[i].holdTime;
    if (TERMINAL_COMMANDS.has(wps[i].command)) break;
  }
  const last = wps[wps.length - 1];
  if (plan.settings.rtlAfterMission && !TERMINAL_COMMANDS.has(last.command) && wps.length > 1) {
    // Home is where the vehicle took off; the first waypoint is the best proxy we have.
    const back = haversine([last.lat, last.lng], [wps[0].lat, wps[0].lng]);
    distance += back;
    duration += back / speed;
  }
  return { distanceM: Math.round(distance), durationS: Math.round(duration), waypointCount: plan.waypoints.length };
}

export function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

export function formatDistance(metres: number): string {
  return metres >= 1000 ? `${(metres / 1000).toFixed(2)} km` : `${Math.round(metres)} m`;
}

// ── Helpers shared by the editor and the server ─────────────────────────────

/** A new plain waypoint at a position. */
export function makeWaypoint(lat: number, lng: number, alt: number, overrides: Partial<PlanWaypoint> = {}): PlanWaypoint {
  return {
    command: MAV_CMD.NAV_WAYPOINT,
    lat,
    lng,
    alt,
    frame: "relative",
    holdTime: 0,
    speed: null,
    label: null,
    ...overrides,
  };
}

/** Centre of everything in the plan, for framing the map. */
export function planCenter(plan: MissionPlan): LatLng | null {
  const points: LatLng[] = [
    ...plan.waypoints.map((w) => [w.lat, w.lng] as LatLng),
    ...plan.rally.map((r) => [r.lat, r.lng] as LatLng),
    ...plan.fences.flatMap((f) => (f.kind === "polygon" ? f.vertices : f.center ? [f.center] : [])),
  ].filter(([a, b]) => isValidLatLng(a, b));
  return points.length ? centroid(points) : null;
}

/** Length of the flown path through the waypoints (no return leg). */
export function waypointPathLength(plan: MissionPlan): number {
  return pathLength(plan.waypoints.map((w) => [w.lat, w.lng] as LatLng));
}
