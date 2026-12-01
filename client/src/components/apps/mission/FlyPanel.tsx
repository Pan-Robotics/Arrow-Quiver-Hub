import { useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Home,
  Loader2,
  Pause,
  Play,
  Power,
  RotateCcw,
  Upload,
  XCircle,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { ARMABLE_STATUSES, STARTABLE_STATUSES, type MissionStatus, type PlanIssue } from "@shared/mission";
import type { Target } from "./MissionMap";
import type { LiveDrone } from "./useLiveDrone";

export interface JobRow {
  id: number;
  type: string;
  status: string;
  errorMessage: string | null;
  createdAt: Date | string;
  completedAt: Date | string | null;
}

interface FlyPanelProps {
  status: MissionStatus | null;
  inSync: boolean;
  dirty: boolean;
  errors: PlanIssue[];
  warnings: PlanIssue[];
  lastError: string | null;
  /** The mission's latest job while it is pending / in progress. */
  activeJob: JobRow | null;
  jobs: JobRow[];
  drone: LiveDrone | null;
  droneStale: boolean;
  busy: boolean;
  onIssue: (target: Target) => void;
  onUpload: () => void;
  onArm: () => void;
  onStart: () => void;
  onPause: () => void;
  onRtl: () => void;
  onSetStatus: (status: "draft" | "completed") => void;
}

export const JOB_LABELS: Record<string, string> = {
  upload_mission: "Upload",
  arm_vehicle: "Arm",
  start_mission: "Start",
  pause_mission: "Pause",
  rtl: "RTL",
};

const STATUS_STYLE: Record<MissionStatus, string> = {
  draft: "bg-muted text-muted-foreground",
  uploaded: "bg-blue-600 text-white",
  armed: "bg-amber-500 text-white",
  executing: "bg-green-600 text-white",
  paused: "bg-amber-600 text-white",
  aborted: "bg-red-600 text-white",
  completed: "bg-slate-600 text-white",
};

const pending = (job: JobRow | null) => job != null && (job.status === "pending" || job.status === "in_progress");

export function FlyPanel(props: FlyPanelProps) {
  const { status, inSync, dirty, errors, warnings, lastError, activeJob, jobs, drone, droneStale, busy } = props;
  const [confirm, setConfirm] = useState<"arm" | "start" | null>(null);
  const waiting = pending(activeJob);
  const canArm = !dirty && inSync && status != null && ARMABLE_STATUSES.includes(status) && !waiting;
  const canStart = !dirty && inSync && status != null && STARTABLE_STATUSES.includes(status) && !waiting;

  return (
    <div className="space-y-4">
      {/* Status */}
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">Status</h3>
          {status && <Badge className={cn("capitalize", STATUS_STYLE[status])}>{status}</Badge>}
        </div>
        <div className="grid grid-cols-2 gap-2 text-xs">
          <Fact
            ok={inSync && !dirty}
            label={dirty ? "Unsaved changes" : inSync ? "Drone holds this plan" : "Not on the drone"}
          />
          <Fact
            ok={!!drone && !droneStale}
            label={!drone ? "No live telemetry" : droneStale ? "Telemetry stale" : drone.inAir ? "Vehicle in air" : "Vehicle on ground"}
          />
        </div>
        {drone && (
          <div className="grid grid-cols-4 gap-1 rounded-md bg-muted/50 p-2 text-center font-mono text-[11px]">
            <span title="Altitude above home">{drone.alt != null ? `${drone.alt.toFixed(1)} m` : "–"}</span>
            <span title="Heading">{drone.heading != null ? `${Math.round((drone.heading + 360) % 360)}°` : "–"}</span>
            <span title="Battery">{drone.battery != null ? `${Math.round(drone.battery)}%` : "–"}</span>
            <span title="Satellites">{drone.satellites != null ? `${drone.satellites} sat` : "–"}</span>
          </div>
        )}
        {waiting && activeJob && (
          <div className="flex items-center gap-2 rounded-md border border-blue-500/40 bg-blue-500/10 p-2 text-xs">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {JOB_LABELS[activeJob.type] ?? activeJob.type} {activeJob.status === "pending" ? "waiting for the drone…" : "in progress on the drone…"}
          </div>
        )}
        {lastError && !waiting && (
          <div className="flex gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive">
            <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{lastError}</span>
          </div>
        )}
      </section>

      {/* Checks */}
      {(errors.length > 0 || warnings.length > 0) && (
        <section className="space-y-1">
          <h3 className="text-sm font-semibold">Checks</h3>
          {[...errors, ...warnings].slice(0, 12).map((issue, i) => (
            <button
              key={i}
              type="button"
              className={cn(
                "flex w-full gap-2 rounded px-2 py-1 text-left text-xs hover:bg-muted/50",
                issue.level === "error" ? "text-destructive" : "text-amber-600 dark:text-amber-400"
              )}
              onClick={() => issue.target?.index != null && issue.target.kind !== "settings" && props.onIssue(issue.target as Target)}
            >
              {issue.level === "error" ? <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> : <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
              <span>{issue.message}</span>
            </button>
          ))}
          {errors.length + warnings.length > 12 && <p className="px-2 text-xs text-muted-foreground">…and {errors.length + warnings.length - 12} more</p>}
        </section>
      )}

      {/* Actions */}
      <section className="space-y-2">
        <h3 className="text-sm font-semibold">Fly</h3>
        <Button className="w-full" variant="outline" disabled={busy || errors.length > 0 || waiting} onClick={props.onUpload}>
          <Upload className="mr-2 h-4 w-4" />
          {dirty ? "Save & upload to drone" : inSync ? "Upload again" : "Upload to drone"}
        </Button>
        <div className="grid grid-cols-2 gap-2">
          <Button disabled={busy || !canArm} onClick={() => setConfirm("arm")} className="bg-amber-500 text-white hover:bg-amber-600">
            <Power className="mr-2 h-4 w-4" /> Arm
          </Button>
          <Button disabled={busy || !canStart} onClick={() => setConfirm("start")} className="bg-green-600 text-white hover:bg-green-700">
            <Play className="mr-2 h-4 w-4" /> Start
          </Button>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <Button variant="outline" onClick={props.onPause}>
            <Pause className="mr-2 h-4 w-4" /> Pause
          </Button>
          <Button variant="destructive" onClick={props.onRtl}>
            <Home className="mr-2 h-4 w-4" /> RTL
          </Button>
        </div>
        <p className="text-[11px] text-muted-foreground">
          Arm and Start run only if the drone holds this exact plan; Start also requires the vehicle to be armed. Start within the FC's
          DISARM_DELAY of arming. Pause and RTL always go out first and are never blocked.
        </p>
        {status && status !== "draft" && (
          <div className="flex gap-2">
            {(status === "aborted" || status === "executing" || status === "paused") && (
              <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => props.onSetStatus("completed")}>
                <CheckCircle2 className="mr-1 h-3.5 w-3.5" /> Mark complete
              </Button>
            )}
            <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => props.onSetStatus("draft")}>
              <RotateCcw className="mr-1 h-3.5 w-3.5" /> Reset to draft
            </Button>
          </div>
        )}
      </section>

      {/* Activity */}
      <section className="space-y-1">
        <h3 className="text-sm font-semibold">Activity</h3>
        {jobs.length === 0 && <p className="text-xs text-muted-foreground">No mission commands sent to this drone yet.</p>}
        {jobs.map((job) => (
          <div key={job.id} className="flex items-start gap-2 border-b py-1 text-xs last:border-b-0">
            <JobIcon status={job.status} />
            <span className="w-14 font-medium">{JOB_LABELS[job.type] ?? job.type}</span>
            <span className="flex-1 text-muted-foreground">
              {job.status === "failed" || job.status === "expired" ? (job.errorMessage ?? job.status) : job.status.replace("_", " ")}
            </span>
            <span className="font-mono text-[10px] text-muted-foreground">{new Date(job.createdAt).toLocaleTimeString()}</span>
          </div>
        ))}
      </section>

      <Dialog open={confirm != null} onOpenChange={(open) => !open && setConfirm(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{confirm === "arm" ? "Arm the vehicle?" : "Start the mission?"}</DialogTitle>
            <DialogDescription>
              {confirm === "arm"
                ? "The motors will spin up. Make sure the area around the vehicle is clear. The flight controller's pre-arm checks still apply."
                : "The vehicle will switch to AUTO and fly the uploaded plan, taking off from the ground. Keep RTL and your RC transmitter at hand."}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirm(null)}>
              Cancel
            </Button>
            <Button
              className={confirm === "arm" ? "bg-amber-500 text-white hover:bg-amber-600" : "bg-green-600 text-white hover:bg-green-700"}
              onClick={() => {
                if (confirm === "arm") props.onArm();
                else props.onStart();
                setConfirm(null);
              }}
            >
              {confirm === "arm" ? "Arm" : "Start mission"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function Fact({ ok, label }: { ok: boolean; label: string }) {
  return (
    <div className={cn("flex items-center gap-1.5 rounded-md border px-2 py-1.5", ok ? "border-green-600/40" : "border-muted")}>
      {ok ? <CheckCircle2 className="h-3.5 w-3.5 text-green-600" /> : <AlertTriangle className="h-3.5 w-3.5 text-muted-foreground" />}
      <span>{label}</span>
    </div>
  );
}

function JobIcon({ status }: { status: string }) {
  if (status === "completed") return <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 text-green-600" />;
  if (status === "failed" || status === "expired") return <XCircle className="mt-0.5 h-3.5 w-3.5 text-destructive" />;
  if (status === "in_progress") return <Loader2 className="mt-0.5 h-3.5 w-3.5 animate-spin text-blue-600" />;
  return <Clock className="mt-0.5 h-3.5 w-3.5 text-muted-foreground" />;
}
