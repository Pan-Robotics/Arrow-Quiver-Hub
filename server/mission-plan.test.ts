import { describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS,
  LIMITS,
  MAV_CMD,
  MAV_FRAME,
  buildFenceItems,
  buildMissionItems,
  buildPlan,
  destination,
  exportQgcPlan,
  exportWpl,
  formatDistance,
  formatDuration,
  fromTemplate,
  generateOrbit,
  generatePerimeter,
  generateSpiral,
  generateSurvey,
  haversine,
  importQgcPlan,
  importWpl,
  localFrame,
  makeWaypoint,
  planStats,
  pointInPolygon,
  polygonArea,
  polygonSelfIntersects,
  toTemplate,
  validatePlan,
  type LatLng,
  type MissionPlan,
  type PlanWaypoint,
} from "@shared/mission";

// A field near Houston; every test builds from this origin.
const ORIGIN: LatLng = [29.7604, -95.3698];
const frame = localFrame(ORIGIN);
const at = (east: number, north: number): LatLng => frame.toLatLng([east, north]);
const wpAt = (east: number, north: number, alt = 30, extra: Partial<PlanWaypoint> = {}) => {
  const [lat, lng] = at(east, north);
  return makeWaypoint(lat, lng, alt, extra);
};
const square = (half: number): LatLng[] => [at(-half, -half), at(half, -half), at(half, half), at(-half, half)];

function plan(overrides: Partial<MissionPlan> = {}): MissionPlan {
  return {
    settings: { ...DEFAULT_SETTINGS },
    waypoints: [wpAt(0, 0), wpAt(100, 0), wpAt(100, 100)],
    fences: [],
    rally: [],
    ...overrides,
  };
}

describe("geo", () => {
  it("measures distances, bearings and areas on the local plane", () => {
    expect(haversine(at(0, 0), at(300, 400))).toBeCloseTo(500, 0);
    const d = destination(ORIGIN, 90, 1000);
    expect(haversine(ORIGIN, d)).toBeCloseTo(1000, 3);
    expect(frame.toEN(d)[0]).toBeCloseTo(1000, 0);
    expect(polygonArea(square(50))).toBeCloseTo(10_000, -1);
  });

  it("tests point containment and self-intersection", () => {
    expect(pointInPolygon(at(0, 0), square(50))).toBe(true);
    expect(pointInPolygon(at(80, 0), square(50))).toBe(false);
    const bowtie = [at(-50, -50), at(50, 50), at(50, -50), at(-50, 50)];
    expect(polygonSelfIntersects(bowtie)).toBe(true);
    expect(polygonSelfIntersects(square(50))).toBe(false);
  });
});

describe("buildMissionItems", () => {
  it("reserves slot 0 for ArduPilot's home and climbs out with a takeoff to the first waypoint's altitude", () => {
    const items = buildMissionItems(plan({ waypoints: [wpAt(0, 0, 45), wpAt(50, 0)] }));
    expect(items[0]).toMatchObject({ command: MAV_CMD.NAV_WAYPOINT, frame: MAV_FRAME.GLOBAL, z: 0 });
    expect(items[0].x).toBe(Math.round(at(0, 0)[0] * 1e7));
    expect(items[1]).toMatchObject({ command: MAV_CMD.NAV_TAKEOFF, frame: MAV_FRAME.GLOBAL_RELATIVE_ALT, z: 45 });
  });

  it("emits the mission speed once, and per-waypoint speed only when it changes", () => {
    const items = buildMissionItems(
      plan({ waypoints: [wpAt(0, 0), wpAt(10, 0, 30, { speed: 5 }), wpAt(20, 0, 30, { speed: 8 }), wpAt(30, 0)] })
    );
    const speeds = items.filter((i) => i.command === MAV_CMD.DO_CHANGE_SPEED);
    // default 5 m/s, waypoint 2 repeats 5 (no item), waypoint 3 changes to 8
    expect(speeds.map((s) => s.param2)).toEqual([5, 8]);
    expect(speeds.every((s) => s.param1 === 1 && s.param3 === -1 && s.frame === MAV_FRAME.MISSION)).toBe(true);

    const noDefault = buildMissionItems(plan({ settings: { ...DEFAULT_SETTINGS, defaultSpeed: 0 } }));
    expect(noDefault.some((i) => i.command === MAV_CMD.DO_CHANGE_SPEED)).toBe(false);
  });

  it("maps commands, hold times and altitude frames", () => {
    const items = buildMissionItems(
      plan({
        settings: { ...DEFAULT_SETTINGS, defaultSpeed: 0 },
        waypoints: [
          wpAt(0, 0, 30, { holdTime: 4 }),
          wpAt(10, 0, 25, { command: MAV_CMD.NAV_SPLINE_WAYPOINT, frame: "terrain" }),
          wpAt(20, 0, 30, { command: MAV_CMD.NAV_LOITER_TIME, holdTime: 12 }),
          wpAt(30, 0, 0, { command: MAV_CMD.NAV_LAND }),
        ],
      })
    );
    const nav = items.slice(2);
    expect(nav.map((i) => i.command)).toEqual([16, 82, 19, 21]);
    expect(nav[0].param1).toBe(4);
    expect(nav[1].frame).toBe(MAV_FRAME.GLOBAL_TERRAIN_ALT);
    expect(nav[2].param1).toBe(12);
    // Ends in Land: no RTL appended even though rtlAfterMission is on.
    expect(items.at(-1)!.command).toBe(MAV_CMD.NAV_LAND);
  });

  it("appends RTL only when requested", () => {
    expect(buildMissionItems(plan()).at(-1)!.command).toBe(MAV_CMD.NAV_RETURN_TO_LAUNCH);
    const noRtl = buildMissionItems(plan({ settings: { ...DEFAULT_SETTINGS, rtlAfterMission: false } }));
    expect(noRtl.at(-1)!.command).toBe(MAV_CMD.NAV_WAYPOINT);
  });

  it("returns nothing for an empty plan", () => {
    expect(buildMissionItems(plan({ waypoints: [] }))).toEqual([]);
  });
});

describe("fence and rally items", () => {
  it("encodes polygon vertex counts and circle radii in param1", () => {
    const items = buildFenceItems([
      { kind: "polygon", inclusion: true, vertices: square(100), center: null, radius: null },
      { kind: "circle", inclusion: false, vertices: [], center: at(0, 0), radius: 25 },
    ]);
    expect(items).toHaveLength(5);
    expect(items.slice(0, 4).every((i) => i.command === MAV_CMD.NAV_FENCE_POLYGON_VERTEX_INCLUSION && i.param1 === 4)).toBe(true);
    expect(items[4]).toMatchObject({ command: MAV_CMD.NAV_FENCE_CIRCLE_EXCLUSION, param1: 25 });
  });

  it("builds rally points as relative-altitude rally items", () => {
    const [lat, lng] = at(5, 5);
    const built = buildPlan(plan({ rally: [{ lat, lng, alt: 40, label: "LZ" }] }));
    expect(built.rally).toEqual([
      expect.objectContaining({ command: MAV_CMD.NAV_RALLY_POINT, frame: MAV_FRAME.GLOBAL_RELATIVE_ALT, z: 40 }),
    ]);
  });
});

describe("validatePlan", () => {
  it("accepts a sensible plan", () => {
    expect(validatePlan(plan())).toMatchObject({ ok: true, errors: [] });
  });

  it("blocks empty plans, bad altitudes, speeds and positions", () => {
    expect(validatePlan(plan({ waypoints: [] })).ok).toBe(false);
    const bad = validatePlan(
      plan({
        waypoints: [
          wpAt(0, 0, 0),
          wpAt(10, 0, 2000),
          { ...wpAt(20, 0), lat: 95 },
          wpAt(30, 0, 30, { speed: 99 }),
          wpAt(40, 0, 30, { holdTime: -1 }),
        ],
      })
    );
    expect(bad.errors.map((e) => e.target?.index)).toEqual([0, 1, 2, 3, 4]);
    // Land ignores altitude, so 0 m is fine there.
    expect(validatePlan(plan({ waypoints: [wpAt(0, 0), wpAt(10, 0, 0, { command: MAV_CMD.NAV_LAND })] })).ok).toBe(true);
  });

  it("refuses waypoints inside an exclusion fence or outside every inclusion fence", () => {
    const keepOut = validatePlan(
      plan({ fences: [{ kind: "circle", inclusion: false, vertices: [], center: at(100, 0), radius: 10 }] })
    );
    expect(keepOut.ok).toBe(false);
    expect(keepOut.errors[0]).toMatchObject({ target: { kind: "waypoint", index: 1 } });
    expect(keepOut.errors[0].message).toContain("exclusion");

    const stayIn = validatePlan(
      plan({ fences: [{ kind: "polygon", inclusion: true, vertices: square(60), center: null, radius: null }] })
    );
    expect(stayIn.errors.map((e) => e.target?.index)).toEqual([1, 2]);

    // Two inclusion fences: being inside either one is enough.
    const either = validatePlan(
      plan({
        waypoints: [wpAt(0, 0), wpAt(100, 0)],
        fences: [
          { kind: "circle", inclusion: true, vertices: [], center: at(0, 0), radius: 20 },
          { kind: "circle", inclusion: true, vertices: [], center: at(100, 0), radius: 20 },
        ],
      })
    );
    expect(either.ok).toBe(true);
  });

  it("checks fence geometry and rally points", () => {
    const result = validatePlan(
      plan({
        fences: [
          { kind: "polygon", inclusion: true, vertices: [at(0, 0), at(1, 1)], center: null, radius: null },
          { kind: "polygon", inclusion: false, vertices: [at(-5, -5), at(5, 5), at(5, -5), at(-5, 5)], center: null, radius: null },
          { kind: "circle", inclusion: false, vertices: [], center: at(900, 900), radius: 0 },
        ],
        rally: [{ ...{ lat: at(5000, 0)[0], lng: at(5000, 0)[1] }, alt: 0, label: null }],
      })
    );
    const messages = result.errors.map((e) => e.message).join("\n");
    expect(messages).toContain("at least 3 points");
    expect(messages).toContain("edges cross");
    expect(messages).toContain("radius");
    expect(messages).toContain("Rally point 1: altitude");
  });

  it("warns about unreachable waypoints and implausibly long legs", () => {
    const result = validatePlan(
      plan({
        waypoints: [wpAt(0, 0), wpAt(10, 0, 30, { command: MAV_CMD.NAV_LAND }), wpAt(20, 0), wpAt(20_000, 0)],
      })
    );
    expect(result.ok).toBe(true);
    const text = result.warnings.map((w) => w.message).join("\n");
    expect(text).toContain("never be flown");
    expect(text).toContain("km from the previous waypoint");
  });

  it("enforces the item limits", () => {
    const many = Array.from({ length: LIMITS.maxWaypoints + 1 }, (_, i) => wpAt(i, 0));
    expect(validatePlan(plan({ waypoints: many })).errors[0].message).toContain("Too many waypoints");
  });
});

describe("planStats", () => {
  it("adds the return leg when RTL is appended, and climb plus holds to the duration", () => {
    const p = plan({
      settings: { defaultAltitude: 30, defaultSpeed: 10, rtlAfterMission: true },
      waypoints: [wpAt(0, 0, 25), wpAt(300, 0, 25, { holdTime: 5 }), wpAt(300, 400, 25)],
    });
    const stats = planStats(p);
    expect(stats.distanceM).toBe(1200); // 300 + 400 + 500 back
    expect(stats.durationS).toBe(Math.round(25 / 2.5 + 1200 / 10 + 5));
    expect(planStats({ ...p, settings: { ...p.settings, rtlAfterMission: false } }).distanceM).toBe(700);
  });

  it("formats durations and distances", () => {
    expect(formatDuration(59)).toBe("59s");
    expect(formatDuration(125)).toBe("2m 5s");
    expect(formatDuration(3725)).toBe("1h 2m");
    expect(formatDistance(950)).toBe("950 m");
    expect(formatDistance(1234)).toBe("1.23 km");
  });
});

describe("import / export", () => {
  const full = plan({
    settings: { defaultAltitude: 40, defaultSpeed: 6, rtlAfterMission: true },
    waypoints: [wpAt(0, 0, 40), wpAt(100, 0, 40, { holdTime: 3, speed: 9 }), wpAt(100, 100, 35, { frame: "terrain" })],
    fences: [
      { kind: "polygon", inclusion: true, vertices: square(300), center: null, radius: null },
      { kind: "circle", inclusion: false, vertices: [], center: at(-200, -200), radius: 30 },
    ],
    rally: [{ lat: at(10, 10)[0], lng: at(10, 10)[1], alt: 25, label: null }],
  });

  it("round-trips a full plan through QGroundControl .plan", () => {
    const text = exportQgcPlan(full);
    const json = JSON.parse(text);
    expect(json.fileType).toBe("Plan");
    expect(json.mission.firmwareType).toBe(3);
    expect(json.mission.plannedHomePosition[0]).toBeCloseTo(full.waypoints[0].lat, 6);
    // Home is plannedHomePosition, not an item.
    expect(json.mission.items[0].command).toBe(MAV_CMD.NAV_TAKEOFF);

    const { plan: back, notes } = importQgcPlan(text);
    expect(notes).toEqual([]);
    expect(back.settings).toEqual(full.settings);
    expect(back.waypoints).toHaveLength(3);
    back.waypoints.forEach((w, i) => {
      expect(haversine([w.lat, w.lng], [full.waypoints[i].lat, full.waypoints[i].lng])).toBeLessThan(0.05);
      expect(w.alt).toBe(full.waypoints[i].alt);
      expect(w.frame).toBe(full.waypoints[i].frame);
      expect(w.holdTime).toBe(full.waypoints[i].holdTime);
    });
    expect(back.waypoints[1].speed).toBe(9);
    expect(back.fences).toHaveLength(2);
    expect(back.fences[1]).toMatchObject({ kind: "circle", inclusion: false, radius: 30 });
    expect(back.rally).toHaveLength(1);
  });

  it("round-trips the mission through ArduPilot WPL, skipping the home line", () => {
    const text = exportWpl(full);
    const lines = text.trim().split("\n");
    expect(lines[0]).toBe("QGC WPL 110");
    expect(lines).toHaveLength(buildMissionItems(full).length + 1);
    expect(lines[1].split("\t")[1]).toBe("1"); // home is "current"

    const { plan: back } = importWpl(text.replace(/\n/g, "\r\n"));
    expect(back.settings.defaultSpeed).toBe(6);
    expect(back.settings.rtlAfterMission).toBe(true);
    expect(back.waypoints.map((w) => w.alt)).toEqual([40, 40, 35]);
  });

  it("reports what it could not import", () => {
    expect(() => importWpl("hello")).toThrow(/QGC WPL/);
    expect(() => importQgcPlan("{")).toThrow(/invalid JSON/);
    const wpl = [
      "QGC WPL 110",
      "0\t1\t0\t16\t0\t0\t0\t0\t29.76\t-95.36\t0\t1",
      "1\t0\t0\t16\t0\t0\t0\t0\t29.761\t-95.361\t120\t1", // absolute altitude
      "2\t0\t3\t183\t1\t1500\t0\t0\t0\t0\t0\t1", // DO_SET_SERVO
      "3\t0\t3\tbroken",
    ].join("\n");
    const { plan: p, notes } = importWpl(wpl);
    expect(p.waypoints).toHaveLength(1);
    expect(notes.join(" ")).toMatch(/malformed/);
    expect(notes.join(" ")).toMatch(/unsupported/);
    expect(notes.join(" ")).toMatch(/absolute/);

    const qgc = JSON.parse(exportQgcPlan(full));
    qgc.mission.items.push({ type: "ComplexItem", complexItemType: "survey" });
    expect(importQgcPlan(JSON.stringify(qgc)).notes[0]).toMatch(/complex item/);
  });
});

describe("patterns", () => {
  it("covers a square with evenly spaced serpentine lines", () => {
    const wps = generateSurvey(square(50), { altitude: 30, spacing: 20, angleDeg: 0 });
    // 100 m tall area, 20 m spacing, lines at -40, -20, 0, 20, 40 m east
    expect(wps).toHaveLength(10);
    const en = wps.map((w) => frame.toEN([w.lat, w.lng]));
    const easts = [...new Set(en.map(([e]) => Math.round(e) + 0))].sort((a, b) => a - b);
    expect(easts).toEqual([-40, -20, 0, 20, 40]);
    // serpentine: line 1 runs south->north, line 2 north->south
    expect(en[1][1]).toBeGreaterThan(en[0][1]);
    expect(en[3][1]).toBeLessThan(en[2][1]);
    expect(wps.every((w) => w.alt === 30)).toBe(true);
  });

  it("splits lines across a concave area and supports crosshatch and overshoot", () => {
    // U shape: the gap between the arms is outside the area.
    const u = [at(-50, -50), at(50, -50), at(50, 50), at(20, 50), at(20, -20), at(-20, -20), at(-20, 50), at(-50, 50)];
    const wps = generateSurvey(u, { altitude: 30, spacing: 10, angleDeg: 90 });
    const insideGap = wps.some((w) => {
      const [e, n] = frame.toEN([w.lat, w.lng]);
      return Math.abs(e) < 19 && n > -19;
    });
    expect(insideGap).toBe(false);
    const single = generateSurvey(square(50), { altitude: 30, spacing: 25, angleDeg: 0 }).length;
    expect(generateSurvey(square(50), { altitude: 30, spacing: 25, angleDeg: 0, crosshatch: true })).toHaveLength(single * 2);
    const over = generateSurvey(square(50), { altitude: 30, spacing: 25, angleDeg: 0, overshoot: 10 });
    expect(Math.max(...over.map((w) => frame.toEN([w.lat, w.lng])[1]))).toBeCloseTo(60, 0);
  });

  it("refuses patterns that would explode into too many points", () => {
    expect(() => generateSurvey(square(5000), { altitude: 30, spacing: 1, angleDeg: 0 })).toThrow(/increase the spacing/);
    expect(() => generateSurvey([at(0, 0), at(1, 1)], { altitude: 30, spacing: 5, angleDeg: 0 })).toThrow();
  });

  it("flies a perimeter, inset inside the outline, closing the final lap", () => {
    const outline = square(50);
    const wps = generatePerimeter(outline, { altitude: 20, laps: 2, inset: 10 });
    expect(wps).toHaveLength(9);
    expect(haversine([wps[0].lat, wps[0].lng], [wps.at(-1)!.lat, wps.at(-1)!.lng])).toBeLessThan(0.01);
    for (const w of wps) {
      expect(pointInPolygon([w.lat, w.lng], outline)).toBe(true);
      const [e, n] = frame.toEN([w.lat, w.lng]);
      expect(Math.abs(e)).toBeCloseTo(40, 0);
      expect(Math.abs(n)).toBeCloseTo(40, 0);
    }
  });

  it("orbits and spirals at the requested radii", () => {
    const orbit = generateOrbit(ORIGIN, { altitude: 30, radius: 80, laps: 1, pointsPerLap: 8 });
    expect(orbit).toHaveLength(9);
    for (const w of orbit) expect(haversine(ORIGIN, [w.lat, w.lng])).toBeCloseTo(80, 0);

    const spiral = generateSpiral(ORIGIN, { altitude: 30, outerRadius: 100, innerRadius: 10, turns: 2, pointsPerTurn: 12 });
    expect(haversine(ORIGIN, [spiral[0].lat, spiral[0].lng])).toBeCloseTo(10, 0);
    expect(haversine(ORIGIN, [spiral.at(-1)!.lat, spiral.at(-1)!.lng])).toBeCloseTo(100, 0);
    const inward = generateSpiral(ORIGIN, { altitude: 30, outerRadius: 100, outward: false });
    expect(haversine(ORIGIN, [inward[0].lat, inward[0].lng])).toBeCloseTo(100, 0);
  });

  it("stores templates relative to their centroid and drops them anywhere", () => {
    const wps = [wpAt(0, 0), wpAt(100, 0, 40, { holdTime: 2 }), wpAt(100, 100)];
    const template = toTemplate(wps);
    const elsewhere = destination(ORIGIN, 45, 5000);
    const placed = fromTemplate(template, elsewhere);
    expect(placed).toHaveLength(3);
    expect(haversine([placed[0].lat, placed[0].lng], [placed[1].lat, placed[1].lng])).toBeCloseTo(100, 0);
    expect(placed[1]).toMatchObject({ alt: 40, holdTime: 2 });
  });
});
