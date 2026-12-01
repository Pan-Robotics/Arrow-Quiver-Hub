/**
 * Import / export in the two formats ground stations exchange:
 *   - QGroundControl .plan (JSON): mission + geofence + rally points
 *   - ArduPilot / Mission Planner "QGC WPL 110" text: mission only
 *
 * Exports are generated from `buildPlan`, so a file always matches what the
 * Hub would upload. Imports map MAVLink items back to the editor model:
 * Takeoff, the leading speed item and a trailing RTL become mission settings;
 * unsupported commands are skipped and reported.
 */

import { buildMissionItems, makeWaypoint, takeoffAltitude } from "./plan";
import { isValidLatLng, type LatLng } from "./geo";
import {
  DEFAULT_SETTINGS,
  MAV_CMD,
  MAV_FRAME,
  isWaypointCommand,
  type MavItem,
  type MissionPlan,
  type PlanFence,
  type PlanRallyPoint,
  type PlanWaypoint,
} from "./types";

export interface ImportResult {
  plan: MissionPlan;
  /** Human-readable notes about anything that was skipped or changed. */
  notes: string[];
}

const fromE7 = (v: number) => v / 1e7;

// ── QGroundControl .plan ─────────────────────────────────────────────────────

export function exportQgcPlan(plan: MissionPlan, groundStation = "Quiver Hub"): string {
  const items = buildMissionItems(plan);
  const home = items[0];
  const missionItems = items.slice(1).map((it, i) => ({
    type: "SimpleItem",
    autoContinue: it.autocontinue === 1,
    command: it.command,
    doJumpId: i + 1,
    frame: it.frame,
    params: [it.param1, it.param2, it.param3, it.param4, fromE7(it.x), fromE7(it.y), it.z],
  }));
  const fences = plan.fences;
  const cruise = plan.settings.defaultSpeed > 0 ? plan.settings.defaultSpeed : 5;
  return JSON.stringify(
    {
      fileType: "Plan",
      groundStation,
      version: 1,
      mission: {
        cruiseSpeed: cruise,
        hoverSpeed: cruise,
        firmwareType: 3, // MAV_AUTOPILOT_ARDUPILOTMEGA
        vehicleType: 2, // MAV_TYPE_QUADROTOR
        globalPlanAltitudeMode: 1,
        plannedHomePosition: home ? [fromE7(home.x), fromE7(home.y), 0] : [0, 0, 0],
        items: missionItems,
        version: 2,
      },
      geoFence: {
        version: 2,
        polygons: fences
          .filter((f) => f.kind === "polygon")
          .map((f) => ({ inclusion: f.inclusion, polygon: f.vertices, version: 1 })),
        circles: fences
          .filter((f) => f.kind === "circle" && f.center && f.radius != null)
          .map((f) => ({ inclusion: f.inclusion, circle: { center: f.center, radius: f.radius }, version: 1 })),
      },
      rallyPoints: {
        version: 2,
        points: plan.rally.map((r) => [r.lat, r.lng, r.alt]),
      },
    },
    null,
    2
  );
}

function num(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function importQgcPlan(text: string): ImportResult {
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("Not a valid .plan file (invalid JSON).");
  }
  if (json?.fileType !== "Plan" || !json.mission) throw new Error('Not a QGroundControl .plan file (missing "fileType": "Plan").');
  const notes: string[] = [];
  const rawItems: any[] = Array.isArray(json.mission.items) ? json.mission.items : [];
  const complex = rawItems.filter((i) => i?.type && i.type !== "SimpleItem").length;
  if (complex > 0) notes.push(`${complex} complex item(s) (survey / corridor) skipped: regenerate them with Patterns.`);
  const items: MavItem[] = rawItems
    .filter((i) => !i?.type || i.type === "SimpleItem")
    .map((i) => {
      const p: unknown[] = Array.isArray(i.params) ? i.params : [];
      return {
        command: num(i.command, MAV_CMD.NAV_WAYPOINT),
        frame: num(i.frame, MAV_FRAME.GLOBAL_RELATIVE_ALT),
        param1: num(p[0]),
        param2: num(p[1]),
        param3: num(p[2]),
        param4: num(p[3]),
        x: Math.round(num(p[4]) * 1e7),
        y: Math.round(num(p[5]) * 1e7),
        z: num(p[6], num(i.Altitude, DEFAULT_SETTINGS.defaultAltitude)),
        autocontinue: i.autoContinue === false ? 0 : 1,
      };
    });
  const result = planFromMissionItems(items, notes);

  const fence = json.geoFence ?? {};
  for (const poly of Array.isArray(fence.polygons) ? fence.polygons : []) {
    const vertices = (Array.isArray(poly?.polygon) ? poly.polygon : [])
      .filter((v: unknown) => Array.isArray(v) && isValidLatLng(v[0], v[1]))
      .map((v: number[]) => [v[0], v[1]] as LatLng);
    if (vertices.length >= 3) {
      result.plan.fences.push({ kind: "polygon", inclusion: poly.inclusion !== false, vertices, center: null, radius: null });
    }
  }
  for (const c of Array.isArray(fence.circles) ? fence.circles : []) {
    const center = c?.circle?.center;
    const radius = c?.circle?.radius;
    if (Array.isArray(center) && isValidLatLng(center[0], center[1]) && typeof radius === "number" && radius > 0) {
      result.plan.fences.push({ kind: "circle", inclusion: c.inclusion !== false, vertices: [], center: [center[0], center[1]], radius });
    }
  }
  for (const p of Array.isArray(json.rallyPoints?.points) ? json.rallyPoints.points : []) {
    if (Array.isArray(p) && isValidLatLng(p[0], p[1])) {
      result.plan.rally.push({ lat: p[0], lng: p[1], alt: num(p[2], DEFAULT_SETTINGS.defaultAltitude), label: null });
    }
  }
  return result;
}

// ── ArduPilot "QGC WPL 110" ──────────────────────────────────────────────────

export function exportWpl(plan: MissionPlan): string {
  const lines = ["QGC WPL 110"];
  buildMissionItems(plan).forEach((it, i) => {
    lines.push(
      [
        i,
        i === 0 ? 1 : 0,
        it.frame,
        it.command,
        it.param1,
        it.param2,
        it.param3,
        it.param4,
        fromE7(it.x).toFixed(8),
        fromE7(it.y).toFixed(8),
        it.z.toFixed(6),
        it.autocontinue,
      ].join("\t")
    );
  });
  return lines.join("\n") + "\n";
}

export function importWpl(text: string): ImportResult {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!/^QGC WPL\s+\d+/.test(lines[0] ?? "")) throw new Error('Not a waypoint file (expected a "QGC WPL 110" header).');
  const notes: string[] = [];
  const items: MavItem[] = [];
  let malformed = 0;
  for (const line of lines.slice(1)) {
    const c = line.split(/\s+/).map(Number);
    if (c.length < 12 || c.slice(0, 11).some((v) => !Number.isFinite(v))) {
      malformed++;
      continue;
    }
    items.push({
      command: c[3],
      frame: c[2],
      param1: c[4],
      param2: c[5],
      param3: c[6],
      param4: c[7],
      x: Math.round(c[8] * 1e7),
      y: Math.round(c[9] * 1e7),
      z: c[10],
      autocontinue: c[11] === 0 ? 0 : 1,
    });
  }
  if (malformed > 0) notes.push(`${malformed} malformed line(s) skipped.`);
  // Line 0 of a WPL file is the home position, not a mission command.
  return planFromMissionItems(items.slice(1), notes);
}

// ── Shared mapping ───────────────────────────────────────────────────────────

/**
 * Turn mission items (without the home item) back into an editable plan.
 * Takeoff becomes the default altitude, a speed change before the first
 * waypoint becomes the mission speed, and a trailing RTL becomes
 * `rtlAfterMission`.
 */
export function planFromMissionItems(items: MavItem[], notes: string[] = []): ImportResult {
  const settings = { ...DEFAULT_SETTINGS, rtlAfterMission: false, defaultSpeed: 0 };
  const waypoints: PlanWaypoint[] = [];
  let pendingSpeed: number | null = null;
  let skipped = 0;
  let absolute = 0;

  items.forEach((it, index) => {
    switch (it.command) {
      case MAV_CMD.NAV_TAKEOFF:
        if (it.z > 0) settings.defaultAltitude = it.z;
        return;
      case MAV_CMD.DO_CHANGE_SPEED:
        if (it.param2 > 0) {
          if (waypoints.length === 0) settings.defaultSpeed = it.param2;
          else pendingSpeed = it.param2;
        }
        return;
      case MAV_CMD.NAV_RETURN_TO_LAUNCH:
        if (index === items.length - 1) settings.rtlAfterMission = true;
        else skipped++;
        return;
    }
    if (!isWaypointCommand(it.command)) {
      skipped++;
      return;
    }
    const lat = fromE7(it.x);
    const lng = fromE7(it.y);
    if (!isValidLatLng(lat, lng) || (lat === 0 && lng === 0)) {
      skipped++;
      return;
    }
    if (it.frame === MAV_FRAME.GLOBAL) absolute++;
    waypoints.push(
      makeWaypoint(lat, lng, it.z, {
        command: it.command,
        frame: it.frame === MAV_FRAME.GLOBAL_TERRAIN_ALT ? "terrain" : "relative",
        holdTime:
          it.command === MAV_CMD.NAV_WAYPOINT ||
          it.command === MAV_CMD.NAV_SPLINE_WAYPOINT ||
          it.command === MAV_CMD.NAV_LOITER_TIME
            ? Math.max(0, it.param1)
            : 0,
        speed: pendingSpeed,
      })
    );
    pendingSpeed = null;
  });

  if (skipped > 0) notes.push(`${skipped} unsupported or position-less command(s) skipped.`);
  if (absolute > 0) notes.push(`${absolute} waypoint(s) used absolute (AMSL) altitude and were imported as relative to home: check altitudes.`);
  if (waypoints.length === 0) notes.push("The file contained no waypoints the editor supports.");
  const plan: MissionPlan = { settings, waypoints, fences: [] as PlanFence[], rally: [] as PlanRallyPoint[] };
  if (settings.defaultAltitude <= 0) settings.defaultAltitude = takeoffAltitude(plan) || DEFAULT_SETTINGS.defaultAltitude;
  return { plan, notes };
}
