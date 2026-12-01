/**
 * Mission Planner end to end on a real (temporary) SQLite database: the
 * missions router queues jobs, the companion-facing droneJobs procedures claim
 * and complete them, and mission status follows the confirmed outcomes.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { DEFAULT_SETTINGS, MAV_CMD, makeWaypoint, toTemplate, type MissionPlan } from "@shared/mission";

const dir = mkdtempSync(path.join(tmpdir(), "quiver-missions-"));
process.env.DATABASE_URL = path.join(dir, "test.db");

const { migrateDb, getDb, getLocalUser, upsertDrone, createApiKey, deleteDrone, updateDroneByDroneId } = await import("./db");
const { appRouter } = await import("./routers");
const { reapStuckJobs } = await import("./droneJobsDb");
const { droneJobs, missions } = await import("../drizzle/schema");

type Caller = ReturnType<typeof appRouter.createCaller>;
let caller: Caller;
let apiKey = "";
const DRONE = "quiver_test";
const COMPANION = "mission_planner@test";

const plan = (n = 3, alt = 30): MissionPlan => ({
  settings: { ...DEFAULT_SETTINGS },
  waypoints: Array.from({ length: n }, (_, i) => makeWaypoint(29.76 + i * 0.0005, -95.37, alt)),
  fences: [],
  rally: [],
});

/** Play the companion: claim the drone's next job of `type` and report a result. */
async function companionRuns(type: string, success = true, errorMessage?: string) {
  const { jobs } = await caller.droneJobs.getPendingJobs({ droneId: DRONE, apiKey });
  const job = jobs.find((j) => j.type === type);
  expect(job, `pending ${type} job`).toBeDefined();
  const ack = await caller.droneJobs.acknowledgeJob({ jobId: job!.id, apiKey, droneId: DRONE, lockedBy: COMPANION });
  expect(ack.success).toBe(true);
  await caller.droneJobs.completeJob({ jobId: job!.id, apiKey, droneId: DRONE, success, errorMessage });
  return job!;
}

async function newMission(name = "Survey A", p: MissionPlan = plan()) {
  return caller.missions.create({ droneId: DRONE, name, plan: p });
}

beforeAll(async () => {
  await migrateDb();
  const user = await getLocalUser();
  caller = appRouter.createCaller({ req: {} as any, res: {} as any, user });
  await upsertDrone({ droneId: DRONE, name: "Test drone" });
  apiKey = (await createApiKey(DRONE, "test"))!.key;
});

beforeEach(async () => {
  const db = (await getDb())!;
  await db.delete(droneJobs);
  await db.delete(missions);
});

afterAll(() => {
  // Best effort: on Windows the open SQLite handle keeps the file locked until exit.
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* left in the OS temp dir */
  }
});

describe("missions CRUD", () => {
  it("creates, saves atomically with a revision guard, duplicates and lists", async () => {
    const created = await caller.missions.create({ droneId: DRONE, name: "Empty" });
    expect(created.mission.status).toBe("draft");
    expect(created.plan.waypoints).toEqual([]);
    expect(created.validation.ok).toBe(false);

    const p = plan(4);
    p.fences.push({ kind: "circle", inclusion: true, vertices: [], center: [29.761, -95.37], radius: 1000 });
    p.rally.push({ lat: 29.7605, lng: -95.3705, alt: 25, label: "LZ" });
    const saved = await caller.missions.save({ id: created.mission.id, revision: 1, name: "Renamed", plan: p });
    expect(saved.mission.revision).toBe(2);
    expect(saved.plan).toEqual(p);
    expect(saved.validation.ok).toBe(true);

    await expect(caller.missions.save({ id: created.mission.id, revision: 1, name: "Stale", plan: p })).rejects.toMatchObject({
      code: "CONFLICT",
    });

    const copy = await caller.missions.duplicate({ id: created.mission.id });
    expect(copy.mission.name).toBe("Renamed (copy)");
    expect(copy.plan).toEqual(p);

    const { missions: list } = await caller.missions.list({ droneId: DRONE });
    expect(list.map((m) => m.waypointCount)).toEqual([4, 4]);
  });

  it("rejects unknown drones and malformed plans", async () => {
    await expect(caller.missions.create({ droneId: "nope", name: "x" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const bad = plan();
    (bad.waypoints[0] as any).command = 183;
    await expect(newMission("bad", bad)).rejects.toThrow();
    const far = plan();
    far.waypoints[0].lat = 123;
    await expect(newMission("far", far)).rejects.toThrow();
  });
});

describe("flight actions follow confirmed job outcomes", () => {
  it("upload -> arm -> start -> pause -> rtl, each status set only when the drone confirms", async () => {
    const { mission } = await newMission();

    // Nothing is on the vehicle yet: arm and start are refused.
    await expect(caller.missions.arm({ id: mission.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(caller.missions.start({ id: mission.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    const { jobId } = await caller.missions.upload({ id: mission.id });
    let detail = await caller.missions.get({ id: mission.id });
    expect(detail.mission.status).toBe("draft"); // not "uploaded" until confirmed
    expect(detail.lastJob).toMatchObject({ id: jobId, type: "upload_mission", status: "pending", maxRetries: 1 });
    const payload = detail.lastJob!.payload as any;
    expect(payload.planHash).toBe(detail.planHash);
    expect(payload.mission[0]).toMatchObject({ command: MAV_CMD.NAV_WAYPOINT, frame: 0 }); // home placeholder
    expect(payload.mission[1].command).toBe(MAV_CMD.NAV_TAKEOFF);

    await companionRuns("upload_mission");
    detail = await caller.missions.get({ id: mission.id });
    expect(detail.mission.status).toBe("uploaded");
    expect(detail.inSync).toBe(true);

    await caller.missions.arm({ id: mission.id });
    const armJob = (await caller.missions.get({ id: mission.id })).lastJob!;
    expect(armJob.maxRetries).toBe(0);
    expect(armJob.expiresAt!.getTime() - armJob.createdAt.getTime()).toBeLessThanOrEqual(16_000);
    await companionRuns("arm_vehicle");
    expect((await caller.missions.get({ id: mission.id })).mission.status).toBe("armed");

    await caller.missions.start({ id: mission.id });
    const startPayload = (await caller.missions.get({ id: mission.id })).lastJob!.payload as any;
    expect(startPayload.expectedMission).toEqual(payload.mission);
    await companionRuns("start_mission");
    expect((await caller.missions.get({ id: mission.id })).mission.status).toBe("executing");

    // Pause / RTL without a mission id resolve to the drone's active mission.
    await caller.missions.pause({ droneId: DRONE });
    await companionRuns("pause_mission");
    expect((await caller.missions.get({ id: mission.id })).mission.status).toBe("paused");
    await caller.missions.rtl({ droneId: DRONE });
    await companionRuns("rtl");
    expect((await caller.missions.get({ id: mission.id })).mission.status).toBe("aborted");

    // Mission still on the vehicle: it can be flown again, then marked complete.
    await caller.missions.setStatus({ id: mission.id, status: "completed" });
    expect((await caller.missions.get({ id: mission.id })).mission.status).toBe("completed");
  });

  it("refuses to upload an invalid plan", async () => {
    const { mission } = await caller.missions.create({ droneId: DRONE, name: "Empty" });
    await expect(caller.missions.upload({ id: mission.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("a failed job records the drone's error and leaves the status alone", async () => {
    const { mission } = await newMission();
    await caller.missions.upload({ id: mission.id });
    await companionRuns("upload_mission", false, "Mission upload failed: ERROR (FC rejected item 3)");
    const detail = await caller.missions.get({ id: mission.id });
    expect(detail.mission.status).toBe("draft");
    expect(detail.inSync).toBe(false);
    expect(detail.mission.lastError).toContain("FC rejected");
  });

  it("editing after upload, or uploading another mission, takes the plan off the vehicle", async () => {
    const a = (await newMission("A")).mission;
    await caller.missions.upload({ id: a.id });
    await companionRuns("upload_mission");
    const detail = await caller.missions.get({ id: a.id });

    // Edit: the stored hash no longer matches, so arm is refused until re-upload.
    const edited = plan(3, 45);
    const after = await caller.missions.save({ id: a.id, revision: detail.mission.revision, name: "A", plan: edited });
    expect(after.inSync).toBe(false);
    await expect(caller.missions.arm({ id: a.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await caller.missions.upload({ id: a.id });
    await companionRuns("upload_mission");
    expect((await caller.missions.get({ id: a.id })).inSync).toBe(true);

    // Another mission uploaded to the same drone replaces A on the FC.
    const b = (await newMission("B")).mission;
    await caller.missions.upload({ id: b.id });
    await companionRuns("upload_mission");
    const aNow = await caller.missions.get({ id: a.id });
    expect(aNow.inSync).toBe(false);
    expect(aNow.mission.status).toBe("draft");
    expect((await caller.missions.get({ id: b.id })).mission.status).toBe("uploaded");
  });

  it("RTL jumps the queue and cancels queued flight requests", async () => {
    const { mission } = await newMission();
    await caller.missions.upload({ id: mission.id });
    await companionRuns("upload_mission");
    await caller.missions.arm({ id: mission.id });
    const { cancelled } = await caller.missions.rtl({ droneId: DRONE, missionId: mission.id });
    expect(cancelled).toBe(1);
    const { jobs } = await caller.droneJobs.getPendingJobs({ droneId: DRONE, apiKey });
    expect(jobs.map((j) => j.type)).toEqual(["rtl"]);
    const { jobs: history } = await caller.missions.jobs({ droneId: DRONE });
    expect(history.find((j) => j.type === "arm_vehicle")).toMatchObject({ status: "failed", errorMessage: "Cancelled: RTL was requested." });
  });

  it("hands out Pause before an earlier queued upload", async () => {
    const { mission } = await newMission();
    await caller.missions.upload({ id: mission.id });
    await caller.missions.pause({ droneId: DRONE, missionId: mission.id });
    const { jobs } = await caller.droneJobs.getPendingJobs({ droneId: DRONE, apiKey });
    expect(jobs.map((j) => j.type)).toEqual(["pause_mission", "upload_mission"]);
  });

  it("an expired flight request can never be claimed, and the mission explains why", async () => {
    const { mission } = await newMission();
    await caller.missions.upload({ id: mission.id });
    await companionRuns("upload_mission");
    await caller.missions.arm({ id: mission.id });
    const db = (await getDb())!;
    const armJob = (await caller.missions.get({ id: mission.id })).lastJob!;
    await db.update(droneJobs).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(droneJobs.id, armJob.id));

    const ack = await caller.droneJobs.acknowledgeJob({ jobId: armJob.id, apiKey, droneId: DRONE, lockedBy: COMPANION });
    expect(ack.success).toBe(false);
    expect((await caller.droneJobs.getPendingJobs({ droneId: DRONE, apiKey })).jobs).toEqual([]);

    const reaped = await reapStuckJobs();
    expect(reaped.expired).toBe(1);
    const detail = await caller.missions.get({ id: mission.id });
    expect(detail.mission.status).toBe("uploaded");
    expect(detail.mission.lastError).toMatch(/mission service/);
  });

  it("ignores a late result for a job the reaper already failed", async () => {
    const { mission } = await newMission();
    await caller.missions.upload({ id: mission.id });
    await companionRuns("upload_mission");
    await caller.missions.arm({ id: mission.id });
    const { jobs } = await caller.droneJobs.getPendingJobs({ droneId: DRONE, apiKey });
    await caller.droneJobs.acknowledgeJob({ jobId: jobs[0].id, apiKey, droneId: DRONE, lockedBy: COMPANION });
    const db = (await getDb())!;
    await db.update(droneJobs).set({ acknowledgedAt: new Date(Date.now() - 120_000) }).where(eq(droneJobs.id, jobs[0].id));
    await reapStuckJobs();
    await caller.droneJobs.completeJob({ jobId: jobs[0].id, apiKey, droneId: DRONE, success: true });
    const detail = await caller.missions.get({ id: mission.id });
    expect(detail.mission.status).toBe("uploaded");
    expect(detail.lastJob!.status).toBe("failed");
  });

  it("will not delete a mission that is armed or flying", async () => {
    const { mission } = await newMission();
    await caller.missions.upload({ id: mission.id });
    await companionRuns("upload_mission");
    await caller.missions.arm({ id: mission.id });
    await companionRuns("arm_vehicle");
    await expect(caller.missions.delete({ id: mission.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });
});

describe("templates and drone lifecycle", () => {
  it("saves, lists and deletes templates", async () => {
    const { id } = await caller.missions.saveTemplate({
      name: "Box",
      category: "patrol",
      waypoints: toTemplate(plan(4).waypoints),
      defaultAltitude: 30,
      defaultSpeed: 5,
    });
    const { templates } = await caller.missions.templates();
    expect(templates.find((t) => t.id === id)).toMatchObject({ name: "Box", category: "patrol" });
    await caller.missions.deleteTemplate({ id });
    expect((await caller.missions.templates()).templates.find((t) => t.id === id)).toBeUndefined();
  });

  it("missions follow a drone rename and go with a deleted drone", async () => {
    await upsertDrone({ droneId: "temp_drone" });
    const { mission } = await caller.missions.create({ droneId: "temp_drone", name: "Temp", plan: plan() });
    await updateDroneByDroneId("temp_drone", { droneId: "temp_drone_2" });
    expect((await caller.missions.get({ id: mission.id })).mission.droneId).toBe("temp_drone_2");
    await deleteDrone("temp_drone_2");
    await expect(caller.missions.get({ id: mission.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
