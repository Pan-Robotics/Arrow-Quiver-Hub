/**
 * Mission planning model shared by the browser editor, the Hub server and the
 * tests. Everything here is plain data: no Leaflet, no React, no Node APIs.
 *
 * A mission is edited as *intent* (navigation waypoints plus mission settings)
 * and compiled into MAVLink mission items by `buildPlan` (plan.ts). The editor
 * never stores Takeoff / RTL / speed items itself: those are derived from the
 * settings at build time, so deleting, reordering or restoring waypoints can
 * never leave a stale Takeoff in the middle of a mission.
 */

/** Altitude reference for a waypoint. */
export type AltFrame = "relative" | "terrain";

/** Navigation commands the editor offers for a waypoint (MAV_CMD values). */
export const MAV_CMD = {
  NAV_WAYPOINT: 16,
  NAV_LOITER_UNLIM: 17,
  NAV_LOITER_TIME: 19,
  NAV_RETURN_TO_LAUNCH: 20,
  NAV_LAND: 21,
  NAV_TAKEOFF: 22,
  NAV_SPLINE_WAYPOINT: 82,
  DO_CHANGE_SPEED: 178,
  NAV_FENCE_POLYGON_VERTEX_INCLUSION: 5001,
  NAV_FENCE_POLYGON_VERTEX_EXCLUSION: 5002,
  NAV_FENCE_CIRCLE_INCLUSION: 5003,
  NAV_FENCE_CIRCLE_EXCLUSION: 5004,
  NAV_RALLY_POINT: 5100,
} as const;

export const MAV_FRAME = {
  GLOBAL: 0,
  MISSION: 2,
  GLOBAL_RELATIVE_ALT: 3,
  GLOBAL_TERRAIN_ALT: 10,
} as const;

/** Commands a user-placed waypoint may carry. */
export const WAYPOINT_COMMANDS = [
  MAV_CMD.NAV_WAYPOINT,
  MAV_CMD.NAV_SPLINE_WAYPOINT,
  MAV_CMD.NAV_LOITER_TIME,
  MAV_CMD.NAV_LOITER_UNLIM,
  MAV_CMD.NAV_LAND,
] as const;
export type WaypointCommand = (typeof WAYPOINT_COMMANDS)[number];

export const WAYPOINT_COMMAND_LABELS: Record<WaypointCommand, string> = {
  [MAV_CMD.NAV_WAYPOINT]: "Waypoint",
  [MAV_CMD.NAV_SPLINE_WAYPOINT]: "Spline waypoint",
  [MAV_CMD.NAV_LOITER_TIME]: "Loiter (time)",
  [MAV_CMD.NAV_LOITER_UNLIM]: "Loiter (forever)",
  [MAV_CMD.NAV_LAND]: "Land",
};

export function isWaypointCommand(value: unknown): value is WaypointCommand {
  return (WAYPOINT_COMMANDS as readonly unknown[]).includes(value);
}

export interface PlanWaypoint {
  command: WaypointCommand;
  lat: number;
  lng: number;
  /** Metres above home (relative) or above terrain (terrain). */
  alt: number;
  frame: AltFrame;
  /** Seconds to hold at the point (Waypoint / Spline) or loiter (Loiter time). */
  holdTime: number;
  /** Ground speed (m/s) for the leg to this waypoint and after; null keeps the current speed. */
  speed: number | null;
  label: string | null;
}

export type FenceKind = "polygon" | "circle";

export interface PlanFence {
  kind: FenceKind;
  /** true: the vehicle must stay inside; false: it must stay outside. */
  inclusion: boolean;
  /** Polygon vertices as [lat, lng]; empty for circles. */
  vertices: [number, number][];
  /** Circle centre [lat, lng]; null for polygons. */
  center: [number, number] | null;
  /** Circle radius in metres; null for polygons. */
  radius: number | null;
}

export interface PlanRallyPoint {
  lat: number;
  lng: number;
  /** Metres above home. */
  alt: number;
  label: string | null;
}

export interface MissionSettings {
  /** Altitude for new waypoints and the takeoff climb, metres. */
  defaultAltitude: number;
  /** Mission ground speed, m/s. 0 keeps the flight controller's WPNAV speed. */
  defaultSpeed: number;
  /** Append a Return-to-Launch item unless the mission already ends in Land. */
  rtlAfterMission: boolean;
}

export interface MissionPlan {
  settings: MissionSettings;
  waypoints: PlanWaypoint[];
  fences: PlanFence[];
  rally: PlanRallyPoint[];
}

/**
 * One MAVLink MISSION_ITEM_INT as the companion uploads it. `seq` and
 * `current` are assigned by the companion; x/y are degE7 integers.
 */
export interface MavItem {
  command: number;
  frame: number;
  param1: number;
  param2: number;
  param3: number;
  param4: number;
  x: number;
  y: number;
  z: number;
  autocontinue: 0 | 1;
}

/** The compiled plan: what the companion writes to the three FC stores. */
export interface BuiltPlan {
  mission: MavItem[];
  fence: MavItem[];
  rally: MavItem[];
}

// ── Mission lifecycle ────────────────────────────────────────────────────────

export const MISSION_STATUSES = [
  "draft",
  "uploaded",
  "armed",
  "executing",
  "paused",
  "aborted",
  "completed",
] as const;
export type MissionStatus = (typeof MISSION_STATUSES)[number];

/** Job types executed by the companion mission service (mission_planner.py). */
export const MISSION_JOB_TYPES = [
  "upload_mission",
  "arm_vehicle",
  "start_mission",
  "pause_mission",
  "rtl",
] as const;
export type MissionJobType = (typeof MISSION_JOB_TYPES)[number];

export function isMissionJobType(value: unknown): value is MissionJobType {
  return (MISSION_JOB_TYPES as readonly unknown[]).includes(value);
}

/**
 * Queue policy per job type. Flight actions are only meaningful *now*: an Arm
 * that sat in a queue for a minute must never fire, so they expire quickly and
 * are never retried automatically (the operator presses again). Pause and RTL
 * jump ahead of everything else for the drone.
 */
export const MISSION_JOB_POLICY: Record<
  MissionJobType,
  { expireSeconds: number; timeoutSeconds: number; maxRetries: number; priority: 0 | 1 }
> = {
  upload_mission: { expireSeconds: 300, timeoutSeconds: 120, maxRetries: 1, priority: 1 },
  arm_vehicle: { expireSeconds: 15, timeoutSeconds: 30, maxRetries: 0, priority: 1 },
  start_mission: { expireSeconds: 15, timeoutSeconds: 45, maxRetries: 0, priority: 1 },
  pause_mission: { expireSeconds: 20, timeoutSeconds: 20, maxRetries: 0, priority: 0 },
  rtl: { expireSeconds: 20, timeoutSeconds: 20, maxRetries: 0, priority: 0 },
};

/** Status a mission moves to when its job is confirmed by the companion. */
export const STATUS_ON_SUCCESS: Record<MissionJobType, MissionStatus> = {
  upload_mission: "uploaded",
  arm_vehicle: "armed",
  start_mission: "executing",
  pause_mission: "paused",
  rtl: "aborted",
};

/** Statuses from which Arm / Start may be requested (the plan must also be in sync). */
export const ARMABLE_STATUSES: readonly MissionStatus[] = ["uploaded", "aborted", "completed", "paused", "armed"];
export const STARTABLE_STATUSES: readonly MissionStatus[] = ["uploaded", "armed", "paused", "aborted"];

// ── Limits ───────────────────────────────────────────────────────────────────

export const LIMITS = {
  /** Comfortably under ArduPilot's mission storage on a Cube / Pixhawk. */
  maxWaypoints: 600,
  maxFences: 20,
  maxFenceVertices: 100,
  maxRally: 10,
  minAltitude: 1,
  maxAltitude: 1000,
  maxSpeed: 40,
  maxHoldTime: 3600,
  maxCircleRadius: 50_000,
  /** Consecutive waypoints further apart than this are flagged (likely a typo). */
  longLegMetres: 10_000,
} as const;

/** Defaults the editor uses for a brand-new mission. */
export const DEFAULT_SETTINGS: MissionSettings = {
  defaultAltitude: 30,
  defaultSpeed: 5,
  rtlAfterMission: true,
};

/** Assumed speed for duration estimates when the mission keeps the FC default. */
export const ESTIMATE_FALLBACK_SPEED = 5;
