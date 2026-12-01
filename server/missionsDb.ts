/**
 * Mission storage and the mission side of the drone job queue.
 *
 * - A mission is saved atomically (settings + waypoints + fences + rally in one
 *   SQLite transaction) and guarded by a revision number, so two browsers
 *   editing the same mission cannot silently overwrite each other.
 * - Mission status is *confirmed* status: it changes only when the companion
 *   reports a job result (applyMissionJobResult, registered as a job-queue
 *   listener). Queueing a job records it as the mission's lastJobId so the UI
 *   can show "uploading…", "arming…" without pretending it already happened.
 * - uploadedPlanHash is the sha256 of the compiled plan the FC confirmed
 *   holding. Arm / Start require it to equal the current plan's hash: editing
 *   a mission after upload, or uploading a different mission to the same drone,
 *   makes Arm / Start refuse until the plan is uploaded again.
 */

import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import {
  droneJobs,
  missionFences,
  missionRallyPoints,
  missionTemplates,
  missionWaypoints,
  missions,
  type DroneJob,
  type Mission,
} from "../drizzle/schema";
import {
  MISSION_JOB_POLICY,
  STATUS_ON_SUCCESS,
  buildPlan,
  isMissionJobType,
  planStats,
  validatePlan,
  type BuiltPlan,
  type MissionJobType,
  type MissionPlan,
  type MissionStatus,
  type PlanFence,
  type PlanStats,
  type PlanValidation,
  type TemplateWaypoint,
} from "@shared/mission";
import { getDb } from "./db";
import { createDroneJob, onJobFinished } from "./droneJobsDb";

export class MissionError extends Error {
  constructor(
    message: string,
    readonly code: "NOT_FOUND" | "CONFLICT" | "PRECONDITION_FAILED" | "BAD_REQUEST" = "BAD_REQUEST"
  ) {
    super(message);
  }
}

async function requireDb() {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  return db;
}

export function hashBuiltPlan(built: BuiltPlan): string {
  return createHash("sha256").update(JSON.stringify(built)).digest("hex");
}

// ── Reading ──────────────────────────────────────────────────────────────────

export interface MissionSummary {
  id: number;
  droneId: string;
  name: string;
  status: MissionStatus;
  waypointCount: number;
  onVehicle: boolean;
  updatedAt: Date;
}

export async function listMissions(droneId?: string): Promise<MissionSummary[]> {
  const db = await requireDb();
  const counts = db
    .select({ missionId: missionWaypoints.missionId, n: sql<number>`count(*)`.as("n") })
    .from(missionWaypoints)
    .groupBy(missionWaypoints.missionId)
    .as("counts");
  const rows = await db
    .select({ mission: missions, n: counts.n })
    .from(missions)
    .leftJoin(counts, eq(counts.missionId, missions.id))
    .where(droneId ? eq(missions.droneId, droneId) : undefined)
    .orderBy(desc(missions.updatedAt), desc(missions.id));
  return rows.map(({ mission, n }) => ({
    id: mission.id,
    droneId: mission.droneId,
    name: mission.name,
    status: mission.status,
    waypointCount: Number(n ?? 0),
    onVehicle: mission.uploadedPlanHash != null,
    updatedAt: mission.updatedAt,
  }));
}

export interface MissionDetail {
  mission: Mission;
  plan: MissionPlan;
  planHash: string;
  /** The FC holds exactly this plan (confirmed by an upload job). */
  inSync: boolean;
  validation: PlanValidation;
  stats: PlanStats;
  lastJob: DroneJob | null;
}

export async function loadPlan(missionId: number, mission?: Mission): Promise<MissionPlan> {
  const db = await requireDb();
  const m = mission ?? (await getMissionRow(missionId));
  if (!m) throw new MissionError("Mission not found", "NOT_FOUND");
  const [wps, fences, rally] = await Promise.all([
    db.select().from(missionWaypoints).where(eq(missionWaypoints.missionId, missionId)).orderBy(asc(missionWaypoints.sequence)),
    db.select().from(missionFences).where(eq(missionFences.missionId, missionId)).orderBy(asc(missionFences.sequence)),
    db.select().from(missionRallyPoints).where(eq(missionRallyPoints.missionId, missionId)).orderBy(asc(missionRallyPoints.sequence)),
  ]);
  return {
    settings: {
      defaultAltitude: m.defaultAltitude,
      defaultSpeed: m.defaultSpeed,
      rtlAfterMission: m.rtlAfterMission,
    },
    waypoints: wps.map((w) => ({
      command: w.command as MissionPlan["waypoints"][number]["command"],
      lat: w.latitude,
      lng: w.longitude,
      alt: w.altitude,
      frame: w.frame,
      holdTime: w.holdTime,
      speed: w.speed,
      label: w.label,
    })),
    fences: fences.map(
      (f): PlanFence => ({
        kind: f.kind,
        inclusion: f.inclusion,
        vertices: f.kind === "polygon" ? (f.vertices ?? []) : [],
        center: f.kind === "circle" && f.centerLatitude != null && f.centerLongitude != null ? [f.centerLatitude, f.centerLongitude] : null,
        radius: f.kind === "circle" ? f.radius : null,
      })
    ),
    rally: rally.map((r) => ({ lat: r.latitude, lng: r.longitude, alt: r.altitude, label: r.label })),
  };
}

export async function getMissionRow(id: number): Promise<Mission | undefined> {
  const db = await requireDb();
  const rows = await db.select().from(missions).where(eq(missions.id, id)).limit(1);
  return rows[0];
}

export async function getMissionDetail(id: number): Promise<MissionDetail> {
  const db = await requireDb();
  const mission = await getMissionRow(id);
  if (!mission) throw new MissionError("Mission not found", "NOT_FOUND");
  const plan = await loadPlan(id, mission);
  const planHash = hashBuiltPlan(buildPlan(plan));
  const lastJob = mission.lastJobId
    ? ((await db.select().from(droneJobs).where(eq(droneJobs.id, mission.lastJobId)).limit(1))[0] ?? null)
    : null;
  return {
    mission,
    plan,
    planHash,
    inSync: mission.uploadedPlanHash === planHash,
    validation: validatePlan(plan),
    stats: planStats(plan),
    lastJob,
  };
}

// ── Writing ──────────────────────────────────────────────────────────────────

export async function createMission(input: {
  droneId: string;
  name: string;
  description?: string | null;
  plan: MissionPlan;
  createdBy?: number | null;
}): Promise<number> {
  const db = await requireDb();
  return db.transaction((tx) => {
    const row = tx
      .insert(missions)
      .values({
        droneId: input.droneId,
        name: input.name,
        description: input.description ?? null,
        status: "draft",
        defaultAltitude: input.plan.settings.defaultAltitude,
        defaultSpeed: input.plan.settings.defaultSpeed,
        rtlAfterMission: input.plan.settings.rtlAfterMission,
        createdBy: input.createdBy ?? null,
      })
      .returning({ id: missions.id })
      .get();
    writeChildren(tx, row.id, input.plan);
    return row.id;
  });
}

type Tx = Parameters<Parameters<NonNullable<Awaited<ReturnType<typeof getDb>>>["transaction"]>[0]>[0];

function writeChildren(tx: Tx, missionId: number, plan: MissionPlan) {
  tx.delete(missionWaypoints).where(eq(missionWaypoints.missionId, missionId)).run();
  tx.delete(missionFences).where(eq(missionFences.missionId, missionId)).run();
  tx.delete(missionRallyPoints).where(eq(missionRallyPoints.missionId, missionId)).run();
  if (plan.waypoints.length) {
    tx.insert(missionWaypoints)
      .values(
        plan.waypoints.map((w, i) => ({
          missionId,
          sequence: i,
          command: w.command,
          latitude: w.lat,
          longitude: w.lng,
          altitude: w.alt,
          frame: w.frame,
          holdTime: w.holdTime,
          speed: w.speed,
          label: w.label,
        }))
      )
      .run();
  }
  if (plan.fences.length) {
    tx.insert(missionFences)
      .values(
        plan.fences.map((f, i) => ({
          missionId,
          sequence: i,
          kind: f.kind,
          inclusion: f.inclusion,
          vertices: f.kind === "polygon" ? f.vertices : null,
          centerLatitude: f.center?.[0] ?? null,
          centerLongitude: f.center?.[1] ?? null,
          radius: f.radius,
        }))
      )
      .run();
  }
  if (plan.rally.length) {
    tx.insert(missionRallyPoints)
      .values(
        plan.rally.map((r, i) => ({
          missionId,
          sequence: i,
          latitude: r.lat,
          longitude: r.lng,
          altitude: r.alt,
          label: r.label,
        }))
      )
      .run();
  }
}

/**
 * Replace a mission's name and plan in one transaction. `revision` must be the
 * revision the editor loaded; a mismatch means someone else saved first.
 */
export async function saveMission(input: {
  id: number;
  revision: number;
  name: string;
  description?: string | null;
  plan: MissionPlan;
}): Promise<MissionDetail> {
  const db = await requireDb();
  db.transaction((tx) => {
    const current = tx.select().from(missions).where(eq(missions.id, input.id)).get();
    if (!current) throw new MissionError("Mission not found", "NOT_FOUND");
    if (current.revision !== input.revision) {
      throw new MissionError(
        "This mission was changed elsewhere since you opened it. Reload it to see the latest version.",
        "CONFLICT"
      );
    }
    tx.update(missions)
      .set({
        name: input.name,
        description: input.description ?? null,
        defaultAltitude: input.plan.settings.defaultAltitude,
        defaultSpeed: input.plan.settings.defaultSpeed,
        rtlAfterMission: input.plan.settings.rtlAfterMission,
        revision: current.revision + 1,
      })
      .where(eq(missions.id, input.id))
      .run();
    writeChildren(tx, input.id, input.plan);
  });
  return getMissionDetail(input.id);
}

export async function deleteMission(id: number): Promise<void> {
  const db = await requireDb();
  await db.delete(missions).where(eq(missions.id, id));
}

export async function duplicateMission(id: number, opts: { droneId?: string; name?: string; createdBy?: number | null }) {
  const source = await getMissionRow(id);
  if (!source) throw new MissionError("Mission not found", "NOT_FOUND");
  const plan = await loadPlan(id, source);
  return createMission({
    droneId: opts.droneId ?? source.droneId,
    name: opts.name ?? `${source.name} (copy)`,
    description: source.description,
    plan,
    createdBy: opts.createdBy,
  });
}

/** Operator-set statuses: back to draft, or mark a flown mission complete. */
export async function setMissionStatus(id: number, status: "draft" | "completed"): Promise<void> {
  const db = await requireDb();
  await db.update(missions).set({ status, lastError: null }).where(eq(missions.id, id));
}

// ── Jobs ─────────────────────────────────────────────────────────────────────

/** Queue a mission job with its type's expiry / timeout / retry policy. */
export async function queueMissionJob(input: {
  type: MissionJobType;
  droneId: string;
  missionId: number | null;
  payload: Record<string, unknown>;
  createdBy: number;
}): Promise<number> {
  const db = await requireDb();
  const policy = MISSION_JOB_POLICY[input.type];
  const result = await createDroneJob({
    droneId: input.droneId,
    type: input.type,
    payload: { missionId: input.missionId, ...input.payload },
    createdBy: input.createdBy,
    timeoutSeconds: policy.timeoutSeconds,
    maxRetries: policy.maxRetries,
    expiresAt: new Date(Date.now() + policy.expireSeconds * 1000),
  });
  const jobId = Number((result as any)?.lastInsertRowid);
  if (input.missionId != null && Number.isFinite(jobId)) {
    await db.update(missions).set({ lastJobId: jobId, lastError: null }).where(eq(missions.id, input.missionId));
  }
  return jobId;
}

/** The mission a drone is flying (for Pause / RTL requested without one). */
export async function activeMissionForDrone(droneId: string): Promise<Mission | undefined> {
  const db = await requireDb();
  const rows = await db
    .select()
    .from(missions)
    .where(and(eq(missions.droneId, droneId), inArray(missions.status, ["armed", "executing", "paused"])))
    .orderBy(desc(missions.updatedAt))
    .limit(1);
  return rows[0];
}

const EXPIRED_HINT =
  "The drone did not pick this up in time. Check that the mission service (mission-planner) is running on the companion.";

/**
 * Job-queue listener: move the mission to its confirmed status, or record why
 * the job failed. Exported for tests; registered once below.
 */
export async function applyMissionJobResult(job: DroneJob, outcome: "completed" | "failed" | "expired", errorMessage: string | null) {
  if (!isMissionJobType(job.type)) return;
  const db = await getDb();
  if (!db) return;
  const payload = (job.payload ?? {}) as { missionId?: number | null; planHash?: string };
  let missionId = typeof payload.missionId === "number" ? payload.missionId : null;
  if (missionId == null && (job.type === "rtl" || job.type === "pause_mission") && outcome === "completed") {
    missionId = (await activeMissionForDrone(job.droneId))?.id ?? null;
  }
  if (missionId == null) return;
  const mission = await getMissionRow(missionId);
  if (!mission || mission.droneId !== job.droneId) return;

  if (outcome !== "completed") {
    // Only report the failure if it is still the mission's latest job.
    if (mission.lastJobId === job.id || mission.lastJobId == null) {
      await db
        .update(missions)
        .set({ lastError: outcome === "expired" ? EXPIRED_HINT : errorMessage || "The drone reported a failure." })
        .where(eq(missions.id, missionId));
    }
    return;
  }

  const status = STATUS_ON_SUCCESS[job.type as MissionJobType];
  if (job.type === "upload_mission") {
    // The FC now holds this plan, and no longer holds any other mission's.
    await db
      .update(missions)
      .set({ uploadedPlanHash: null, status: sql`CASE WHEN ${missions.status} = 'completed' THEN 'completed' ELSE 'draft' END` })
      .where(and(eq(missions.droneId, job.droneId), ne(missions.id, missionId)));
    await db
      .update(missions)
      .set({ status, uploadedPlanHash: payload.planHash ?? null, uploadedAt: new Date(), lastError: null })
      .where(eq(missions.id, missionId));
    return;
  }
  await db.update(missions).set({ status, lastError: null }).where(eq(missions.id, missionId));
}

let listenerRegistered = false;
export function registerMissionJobListener() {
  if (listenerRegistered) return;
  listenerRegistered = true;
  onJobFinished(applyMissionJobResult);
}
registerMissionJobListener();

/** Recent mission jobs for a drone (the Fly panel's activity list). */
export async function listMissionJobs(droneId: string, limit = 25) {
  const db = await requireDb();
  return db
    .select()
    .from(droneJobs)
    .where(and(eq(droneJobs.droneId, droneId), inArray(droneJobs.type, ["upload_mission", "arm_vehicle", "start_mission", "pause_mission", "rtl"])))
    .orderBy(desc(droneJobs.createdAt), desc(droneJobs.id))
    .limit(limit);
}

// ── Templates ────────────────────────────────────────────────────────────────

export async function listTemplates() {
  const db = await requireDb();
  return db.select().from(missionTemplates).orderBy(asc(missionTemplates.category), asc(missionTemplates.name));
}

export async function createTemplate(input: {
  name: string;
  description?: string | null;
  category: "survey" | "patrol" | "inspection" | "custom";
  waypoints: TemplateWaypoint[];
  defaultAltitude: number;
  defaultSpeed: number;
  createdBy?: number | null;
}): Promise<number> {
  const db = await requireDb();
  const row = await db
    .insert(missionTemplates)
    .values({ ...input, description: input.description ?? null, createdBy: input.createdBy ?? null })
    .returning({ id: missionTemplates.id });
  return row[0].id;
}

export async function deleteTemplate(id: number): Promise<void> {
  const db = await requireDb();
  await db.delete(missionTemplates).where(eq(missionTemplates.id, id));
}
