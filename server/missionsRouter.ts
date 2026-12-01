/**
 * missions.* tRPC procedures (Mission Planner app).
 *
 * Flight actions go through the drone job queue and are executed by the
 * companion's mission service (companion_scripts/mission_planner.py):
 *
 *   upload  -> upload_mission  (plan compiled here; the Pi only writes it)
 *   arm     -> arm_vehicle     (only when the FC holds exactly this plan)
 *   start   -> start_mission   (ditto; the Pi re-checks the FC mission first)
 *   pause   -> pause_mission   (priority; never blocked by plan state)
 *   rtl     -> rtl             (priority; cancels queued Arm / Start / Upload)
 *
 * Arm / Start / Pause / RTL expire within seconds and are never retried by the
 * queue: a stale flight command must not fire later.
 */

import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  ARMABLE_STATUSES,
  LIMITS,
  STARTABLE_STATUSES,
  WAYPOINT_COMMANDS,
  buildPlan,
  type MissionPlan,
  type TemplateWaypoint,
} from "@shared/mission";
import { protectedProcedure, router } from "./_core/trpc";
import { getDroneByDroneId } from "./db";
import { cancelPendingJobs } from "./droneJobsDb";
import {
  MissionError,
  activeMissionForDrone,
  createMission,
  createTemplate,
  deleteMission,
  deleteTemplate,
  duplicateMission,
  getMissionDetail,
  hashBuiltPlan,
  listMissionJobs,
  listMissions,
  listTemplates,
  queueMissionJob,
  saveMission,
  setMissionStatus,
} from "./missionsDb";

// ── Input schemas ────────────────────────────────────────────────────────────
// Shape and range checks only: a draft may be incomplete. validatePlan (shared)
// decides whether a plan can be uploaded.

const finite = z.number().finite();
const lat = finite.min(-90).max(90);
const lng = finite.min(-180).max(180);
const latLng = z.tuple([lat, lng]);

const waypointSchema = z.object({
  command: z
    .number()
    .int()
    .refine((c) => (WAYPOINT_COMMANDS as readonly number[]).includes(c), "Unsupported waypoint command"),
  lat,
  lng,
  alt: finite.min(-100).max(LIMITS.maxAltitude),
  frame: z.enum(["relative", "terrain"]),
  holdTime: finite.min(0).max(LIMITS.maxHoldTime),
  speed: finite.min(0).max(LIMITS.maxSpeed).nullable(),
  label: z.string().max(120).nullable(),
});

const fenceSchema = z.object({
  kind: z.enum(["polygon", "circle"]),
  inclusion: z.boolean(),
  vertices: z.array(latLng).max(LIMITS.maxFenceVertices),
  center: latLng.nullable(),
  radius: finite.min(0).max(LIMITS.maxCircleRadius).nullable(),
});

const rallySchema = z.object({
  lat,
  lng,
  alt: finite.min(0).max(LIMITS.maxAltitude),
  label: z.string().max(120).nullable(),
});

export const planSchema = z.object({
  settings: z.object({
    defaultAltitude: finite.min(0).max(LIMITS.maxAltitude),
    defaultSpeed: finite.min(0).max(LIMITS.maxSpeed),
    rtlAfterMission: z.boolean(),
  }),
  waypoints: z.array(waypointSchema).max(LIMITS.maxWaypoints * 2),
  fences: z.array(fenceSchema).max(LIMITS.maxFences * 2),
  rally: z.array(rallySchema).max(LIMITS.maxRally * 2),
});

const name = z.string().trim().min(1, "Name is required").max(120);
const id = z.number().int().positive();

const EMPTY_PLAN = (settings?: Partial<MissionPlan["settings"]>): MissionPlan => ({
  settings: { defaultAltitude: 30, defaultSpeed: 5, rtlAfterMission: true, ...settings },
  waypoints: [],
  fences: [],
  rally: [],
});

/** Run a missionsDb call, mapping its domain errors to tRPC errors. */
async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof MissionError) throw new TRPCError({ code: error.code, message: error.message });
    throw error;
  }
}

async function requireDrone(droneId: string) {
  const drone = await getDroneByDroneId(droneId);
  if (!drone) throw new TRPCError({ code: "NOT_FOUND", message: `Unknown drone "${droneId}"` });
  return drone;
}

const FLIGHT_REQUEST_TYPES = ["arm_vehicle", "start_mission", "upload_mission"] as const;

export const missionsRouter = router({
  list: protectedProcedure
    .input(z.object({ droneId: z.string().optional() }).optional())
    .query(({ input }) => call(async () => ({ missions: await listMissions(input?.droneId) }))),

  get: protectedProcedure.input(z.object({ id })).query(({ input }) => call(() => getMissionDetail(input.id))),

  create: protectedProcedure
    .input(
      z.object({
        droneId: z.string().min(1),
        name,
        description: z.string().max(2000).nullable().optional(),
        plan: planSchema.optional(),
      })
    )
    .mutation(({ input, ctx }) =>
      call(async () => {
        await requireDrone(input.droneId);
        const missionId = await createMission({
          droneId: input.droneId,
          name: input.name,
          description: input.description,
          plan: (input.plan as MissionPlan | undefined) ?? EMPTY_PLAN(),
          createdBy: ctx.user.id,
        });
        return getMissionDetail(missionId);
      })
    ),

  save: protectedProcedure
    .input(
      z.object({
        id,
        revision: z.number().int().positive(),
        name,
        description: z.string().max(2000).nullable().optional(),
        plan: planSchema,
      })
    )
    .mutation(({ input }) => call(() => saveMission({ ...input, plan: input.plan as MissionPlan }))),

  delete: protectedProcedure.input(z.object({ id })).mutation(({ input }) =>
    call(async () => {
      const detail = await getMissionDetail(input.id);
      if (["armed", "executing", "paused"].includes(detail.mission.status)) {
        throw new MissionError("This mission is armed or flying. RTL or mark it complete before deleting it.", "PRECONDITION_FAILED");
      }
      await deleteMission(input.id);
      return { success: true };
    })
  ),

  duplicate: protectedProcedure
    .input(z.object({ id, droneId: z.string().optional(), name: name.optional() }))
    .mutation(({ input, ctx }) =>
      call(async () => {
        if (input.droneId) await requireDrone(input.droneId);
        const copyId = await duplicateMission(input.id, { droneId: input.droneId, name: input.name, createdBy: ctx.user.id });
        return getMissionDetail(copyId);
      })
    ),

  /** Operator override: back to draft, or mark a flown mission complete. */
  setStatus: protectedProcedure
    .input(z.object({ id, status: z.enum(["draft", "completed"]) }))
    .mutation(({ input }) =>
      call(async () => {
        await setMissionStatus(input.id, input.status);
        return getMissionDetail(input.id);
      })
    ),

  // ── Flight actions ─────────────────────────────────────────────────────────

  upload: protectedProcedure.input(z.object({ id })).mutation(({ input, ctx }) =>
    call(async () => {
      const detail = await getMissionDetail(input.id);
      if (!detail.validation.ok) {
        throw new MissionError(`Fix the plan before uploading: ${detail.validation.errors[0].message}`, "PRECONDITION_FAILED");
      }
      const built = buildPlan(detail.plan);
      const jobId = await queueMissionJob({
        type: "upload_mission",
        droneId: detail.mission.droneId,
        missionId: detail.mission.id,
        payload: { missionName: detail.mission.name, planHash: hashBuiltPlan(built), ...built },
        createdBy: ctx.user.id,
      });
      return { jobId };
    })
  ),

  arm: protectedProcedure.input(z.object({ id })).mutation(({ input, ctx }) =>
    call(async () => {
      const detail = await getMissionDetail(input.id);
      if (!detail.inSync) {
        throw new MissionError("The drone does not hold the current version of this mission. Upload it first.", "PRECONDITION_FAILED");
      }
      if (!ARMABLE_STATUSES.includes(detail.mission.status)) {
        throw new MissionError(`Cannot arm while the mission is ${detail.mission.status}.`, "PRECONDITION_FAILED");
      }
      const jobId = await queueMissionJob({
        type: "arm_vehicle",
        droneId: detail.mission.droneId,
        missionId: detail.mission.id,
        payload: {},
        createdBy: ctx.user.id,
      });
      return { jobId };
    })
  ),

  start: protectedProcedure.input(z.object({ id })).mutation(({ input, ctx }) =>
    call(async () => {
      const detail = await getMissionDetail(input.id);
      if (!detail.inSync) {
        throw new MissionError("The drone does not hold the current version of this mission. Upload it first.", "PRECONDITION_FAILED");
      }
      if (!STARTABLE_STATUSES.includes(detail.mission.status)) {
        throw new MissionError(`Cannot start while the mission is ${detail.mission.status}.`, "PRECONDITION_FAILED");
      }
      // The companion compares these with the FC's mission before switching to AUTO.
      const built = buildPlan(detail.plan);
      const jobId = await queueMissionJob({
        type: "start_mission",
        droneId: detail.mission.droneId,
        missionId: detail.mission.id,
        payload: { planHash: detail.planHash, expectedMission: built.mission },
        createdBy: ctx.user.id,
      });
      return { jobId };
    })
  ),

  /** Hold position. Never gated on plan state. */
  pause: protectedProcedure
    .input(z.object({ droneId: z.string().min(1), missionId: id.optional() }))
    .mutation(({ input, ctx }) =>
      call(async () => {
        await requireDrone(input.droneId);
        const missionId = input.missionId ?? (await activeMissionForDrone(input.droneId))?.id ?? null;
        const jobId = await queueMissionJob({ type: "pause_mission", droneId: input.droneId, missionId, payload: {}, createdBy: ctx.user.id });
        return { jobId };
      })
    ),

  /** Return to launch. Never gated; cancels queued Arm / Start / Upload for the drone. */
  rtl: protectedProcedure
    .input(z.object({ droneId: z.string().min(1), missionId: id.optional() }))
    .mutation(({ input, ctx }) =>
      call(async () => {
        await requireDrone(input.droneId);
        const cancelled = await cancelPendingJobs(input.droneId, FLIGHT_REQUEST_TYPES, "Cancelled: RTL was requested.");
        const missionId = input.missionId ?? (await activeMissionForDrone(input.droneId))?.id ?? null;
        const jobId = await queueMissionJob({ type: "rtl", droneId: input.droneId, missionId, payload: {}, createdBy: ctx.user.id });
        return { jobId, cancelled };
      })
    ),

  jobs: protectedProcedure
    .input(z.object({ droneId: z.string().min(1), limit: z.number().int().min(1).max(200).optional() }))
    .query(({ input }) => call(async () => ({ jobs: await listMissionJobs(input.droneId, input.limit) }))),

  // ── Templates ──────────────────────────────────────────────────────────────

  templates: protectedProcedure.query(() => call(async () => ({ templates: await listTemplates() }))),

  saveTemplate: protectedProcedure
    .input(
      z.object({
        name,
        description: z.string().max(2000).nullable().optional(),
        category: z.enum(["survey", "patrol", "inspection", "custom"]),
        waypoints: z
          .array(waypointSchema.omit({ lat: true, lng: true }).extend({ east: finite, north: finite }))
          .min(1)
          .max(LIMITS.maxWaypoints),
        defaultAltitude: finite.min(0).max(LIMITS.maxAltitude),
        defaultSpeed: finite.min(0).max(LIMITS.maxSpeed),
      })
    )
    .mutation(({ input, ctx }) => call(async () => ({
        id: await createTemplate({ ...input, waypoints: input.waypoints as TemplateWaypoint[], createdBy: ctx.user.id }),
      }))),

  deleteTemplate: protectedProcedure.input(z.object({ id })).mutation(({ input }) =>
    call(async () => {
      await deleteTemplate(input.id);
      return { success: true };
    })
  ),
});
