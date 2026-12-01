/**
 * Mission Planner: plan waypoint missions with fences and rally points on a
 * map, then upload, arm, start, pause and RTL through the companion's mission
 * service. MAVLink compilation, validation and file formats are in
 * shared/mission; the server confirms every status change with the drone.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type L from "leaflet";
import {
  Copy,
  Download,
  FilePlus2,
  FolderOpen,
  Library,
  Loader2,
  LocateFixed,
  Maximize,
  Redo2,
  Save,
  Trash2,
  Undo2,
  Upload,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useDroneSelection } from "@/hooks/useDroneSelection";
import { trpc } from "@/lib/trpc";
import {
  LIMITS,
  buildPlan,
  exportQgcPlan,
  exportWpl,
  importQgcPlan,
  importWpl,
  makeWaypoint,
  planStats,
  validatePlan,
  type LatLng,
  type MissionPlan,
} from "@shared/mission";
import { FencePanel, RallyPanel } from "./FencePanel";
import { FlyPanel, type JobRow } from "./FlyPanel";
import { MissionMap, targetKey, type MapMode, type Target } from "./MissionMap";
import { PatternsPanel } from "./PatternsPanel";
import { PlanPanel } from "./PlanPanel";
import { TemplatesDialog } from "./TemplatesDialog";
import { emptyPlan, useMissionEditor } from "./useMissionEditor";
import { useLiveDrone } from "./useLiveDrone";

type Tab = "plan" | "fence" | "rally" | "fly";

const activeKey = (droneId: string) => `quiver.mission.active.${droneId}`;
function readActive(droneId: string | null): number | null {
  if (!droneId) return null;
  try {
    const v = Number(localStorage.getItem(activeKey(droneId)));
    return Number.isInteger(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}
function writeActive(droneId: string | null, id: number | null) {
  if (!droneId) return;
  try {
    if (id) localStorage.setItem(activeKey(droneId), String(id));
    else localStorage.removeItem(activeKey(droneId));
  } catch {
    /* storage unavailable */
  }
}

function download(filename: string, content: string, mime: string) {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const fileSafe = (name: string) => name.replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "") || "mission";

export default function MissionPlannerApp() {
  const { selectedDrone, setSelectedDrone, drones } = useDroneSelection("mission");
  const editor = useMissionEditor();
  const utils = trpc.useUtils();

  const [missionId, setMissionIdState] = useState<number | null>(() => readActive(selectedDrone));
  const [tab, setTab] = useState<Tab>("plan");
  const [mode, setMode] = useState<MapMode>("none");
  const [selected, setSelected] = useState<Target | null>(null);
  const [draft, setDraft] = useState<LatLng[]>([]);
  const [area, setArea] = useState<LatLng[] | null>(null);
  const [newInclusion, setNewInclusion] = useState(true);
  const [fitSignal, setFitSignal] = useState(0);
  const [newOpen, setNewOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const mapRef = useRef<L.Map | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const { drone, stale } = useLiveDrone(selectedDrone);

  // ── Server state ─────────────────────────────────────────────────────────
  const listQuery = trpc.missions.list.useQuery({ droneId: selectedDrone ?? undefined }, { enabled: !!selectedDrone });
  const detailQuery = trpc.missions.get.useQuery(
    { id: missionId ?? 0 },
    {
      enabled: missionId != null,
      retry: false,
      refetchOnWindowFocus: false,
      refetchInterval: (q) => {
        const job = q.state.data?.lastJob;
        return job && (job.status === "pending" || job.status === "in_progress") ? 1000 : 5000;
      },
    }
  );
  const detail = detailQuery.data;
  const activeJob = detail?.lastJob ?? null;
  const jobWaiting = !!activeJob && (activeJob.status === "pending" || activeJob.status === "in_progress");
  const jobsQuery = trpc.missions.jobs.useQuery(
    { droneId: selectedDrone ?? "", limit: 15 },
    { enabled: !!selectedDrone, refetchInterval: jobWaiting ? 1000 : 5000 }
  );

  const setMissionId = useCallback(
    (id: number | null) => {
      setMissionIdState(id);
      writeActive(selectedDrone, id);
      setSelected(null);
      setDraft([]);
      setMode("none");
    },
    [selectedDrone]
  );

  // Drone changed: reopen that drone's last mission.
  useEffect(() => {
    setMissionIdState(readActive(selectedDrone));
    setSelected(null);
  }, [selectedDrone]);

  // A stored mission id that no longer exists.
  useEffect(() => {
    if (detailQuery.error && missionId != null) setMissionId(null);
  }, [detailQuery.error, missionId, setMissionId]);

  // Load server data into the editor when a different mission (or a newer
  // revision saved elsewhere, while we have no local edits) arrives.
  useEffect(() => {
    if (!detail) {
      if (missionId == null && editor.missionId != null) editor.load(null, 0, { name: "", plan: emptyPlan() });
      return;
    }
    const isOther = detail.mission.id !== editor.missionId;
    const isNewer = detail.mission.revision > editor.revision && !editor.dirty;
    if (isOther || isNewer) {
      editor.load(detail.mission.id, detail.mission.revision, { name: detail.mission.name, plan: detail.plan });
      if (isOther) setFitSignal((n) => n + 1);
    }
  }, [detail, missionId]); // eslint-disable-line react-hooks/exhaustive-deps

  const plan = editor.plan;
  const validation = useMemo(() => validatePlan(plan), [plan]);
  const stats = useMemo(() => planStats(plan), [plan]);
  const errorKeys = useMemo(() => new Set(validation.errors.filter((e) => e.target).map((e) => targetKey(e.target!))), [validation]);

  // ── Mutations ────────────────────────────────────────────────────────────
  const onError = (e: { message: string }) => toast.error(e.message);
  const refresh = () => {
    utils.missions.get.invalidate();
    utils.missions.jobs.invalidate();
    utils.missions.list.invalidate();
  };
  const createMutation = trpc.missions.create.useMutation({ onError });
  const saveMutation = trpc.missions.save.useMutation();
  const deleteMutation = trpc.missions.delete.useMutation({ onError });
  const duplicateMutation = trpc.missions.duplicate.useMutation({ onError });
  const uploadMutation = trpc.missions.upload.useMutation({ onError, onSettled: refresh });
  const armMutation = trpc.missions.arm.useMutation({ onError, onSettled: refresh });
  const startMutation = trpc.missions.start.useMutation({ onError, onSettled: refresh });
  const pauseMutation = trpc.missions.pause.useMutation({ onError, onSettled: refresh });
  const rtlMutation = trpc.missions.rtl.useMutation({ onError, onSettled: refresh });
  const statusMutation = trpc.missions.setStatus.useMutation({ onError, onSettled: refresh });

  const save = useCallback(async (): Promise<boolean> => {
    if (editor.missionId == null) return false;
    try {
      const saved = await saveMutation.mutateAsync({
        id: editor.missionId,
        revision: editor.revision,
        name: editor.name.trim() || "Untitled mission",
        plan,
      });
      editor.markSaved(saved.mission.revision, { name: editor.name.trim() || "Untitled mission", plan });
      utils.missions.get.setData({ id: saved.mission.id }, saved);
      utils.missions.list.invalidate();
      return true;
    } catch (e: any) {
      if (e?.data?.code === "CONFLICT") {
        toast.error(e.message, { action: { label: "Reload", onClick: () => reloadFromServer() } });
      } else toast.error(e?.message ?? "Save failed");
      return false;
    }
  }, [editor, plan, saveMutation, utils]); // eslint-disable-line react-hooks/exhaustive-deps

  const reloadFromServer = async () => {
    if (editor.missionId == null) return;
    const fresh = await utils.missions.get.fetch({ id: editor.missionId });
    editor.load(fresh.mission.id, fresh.mission.revision, { name: fresh.mission.name, plan: fresh.plan });
  };

  const confirmDiscard = () => !editor.dirty || window.confirm("Discard unsaved changes to this mission?");

  const createMission = async (name: string, initial?: MissionPlan) => {
    if (!selectedDrone) {
      toast.error("Select a drone first.");
      return null;
    }
    const created = await createMutation.mutateAsync({ droneId: selectedDrone, name, plan: initial });
    utils.missions.get.setData({ id: created.mission.id }, created);
    utils.missions.list.invalidate();
    setMissionId(created.mission.id);
    return created;
  };

  // ── Map interaction ──────────────────────────────────────────────────────
  const getMapCenter = useCallback((): LatLng | null => {
    const c = mapRef.current?.getCenter();
    return c ? [c.lat, c.lng] : null;
  }, []);

  const onMapClick = (p: LatLng) => {
    if (editor.missionId == null && mode !== "none") {
      toast.info("Create or open a mission first.");
      return;
    }
    switch (mode) {
      case "waypoint": {
        if (plan.waypoints.length >= LIMITS.maxWaypoints) return void toast.error(`Waypoint limit (${LIMITS.maxWaypoints}) reached.`);
        const insertAt = selected?.kind === "waypoint" && selected.index < plan.waypoints.length - 1 ? selected.index + 1 : plan.waypoints.length;
        const prev = plan.waypoints[insertAt - 1];
        const wp = makeWaypoint(p[0], p[1], prev && prev.frame === "relative" ? prev.alt : plan.settings.defaultAltitude);
        editor.editPlan((pl) => ({ ...pl, waypoints: [...pl.waypoints.slice(0, insertAt), wp, ...pl.waypoints.slice(insertAt)] }));
        setSelected({ kind: "waypoint", index: insertAt });
        return;
      }
      case "fence-polygon":
      case "area":
        setDraft((d) => [...d, p]);
        return;
      case "fence-circle":
        editor.editPlan((pl) => ({ ...pl, fences: [...pl.fences, { kind: "circle", inclusion: newInclusion, vertices: [], center: p, radius: 100 }] }));
        setSelected({ kind: "fence", index: plan.fences.length });
        setMode("none");
        return;
      case "rally":
        if (plan.rally.length >= LIMITS.maxRally) return void toast.error(`Rally point limit (${LIMITS.maxRally}) reached.`);
        editor.editPlan((pl) => ({ ...pl, rally: [...pl.rally, { lat: p[0], lng: p[1], alt: pl.settings.defaultAltitude, label: null }] }));
        setSelected({ kind: "rally", index: plan.rally.length });
        return;
      default:
        setSelected(null);
    }
  };

  const onCloseDraft = () => {
    if (draft.length < 3) return;
    if (mode === "fence-polygon") {
      editor.editPlan((pl) => ({ ...pl, fences: [...pl.fences, { kind: "polygon", inclusion: newInclusion, vertices: draft, center: null, radius: null }] }));
      setSelected({ kind: "fence", index: plan.fences.length });
    } else if (mode === "area") {
      setArea(draft);
    }
    setDraft([]);
    setMode("none");
  };

  const onMove = (target: Target, p: LatLng, vertex?: number) => {
    editor.editPlan((pl) => {
      if (target.kind === "waypoint") {
        return { ...pl, waypoints: pl.waypoints.map((w, i) => (i === target.index ? { ...w, lat: p[0], lng: p[1] } : w)) };
      }
      if (target.kind === "rally") {
        return { ...pl, rally: pl.rally.map((r, i) => (i === target.index ? { ...r, lat: p[0], lng: p[1] } : r)) };
      }
      return {
        ...pl,
        fences: pl.fences.map((f, i) => {
          if (i !== target.index) return f;
          if (f.kind === "polygon" && vertex != null) return { ...f, vertices: f.vertices.map((v, vi) => (vi === vertex ? p : v)) };
          return { ...f, center: p };
        }),
      };
    });
    setSelected(target);
  };

  const onSelect = (target: Target | null) => {
    setSelected(target);
    if (target) setTab(target.kind === "waypoint" ? (tab === "fly" ? "fly" : "plan") : target.kind === "fence" ? "fence" : "rally");
  };

  const changeTab = (next: Tab) => {
    setTab(next);
    setDraft([]);
    setMode("none");
  };

  // ── Keyboard ─────────────────────────────────────────────────────────────
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (editor.dirty) void save();
      } else if (mod && e.key.toLowerCase() === "z" && !typing) {
        e.preventDefault();
        if (e.shiftKey) editor.redo();
        else editor.undo();
      } else if (mod && e.key.toLowerCase() === "y" && !typing) {
        e.preventDefault();
        editor.redo();
      } else if (e.key === "Escape") {
        setDraft([]);
        setMode("none");
      } else if ((e.key === "Delete" || e.key === "Backspace") && !typing && selected) {
        e.preventDefault();
        editor.editPlan((pl) =>
          selected.kind === "waypoint"
            ? { ...pl, waypoints: pl.waypoints.filter((_, i) => i !== selected.index) }
            : selected.kind === "rally"
              ? { ...pl, rally: pl.rally.filter((_, i) => i !== selected.index) }
              : { ...pl, fences: pl.fences.filter((_, i) => i !== selected.index) }
        );
        setSelected(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editor, save, selected]);

  // Warn before leaving the page with unsaved edits.
  useEffect(() => {
    if (!editor.dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [editor.dirty]);

  // ── Import / export ──────────────────────────────────────────────────────
  const onImportFile = async (file: File) => {
    try {
      const text = await file.text();
      const result = file.name.toLowerCase().endsWith(".plan") || text.trimStart().startsWith("{") ? importQgcPlan(text) : importWpl(text);
      if (editor.missionId == null) {
        await createMission(file.name.replace(/\.[^.]+$/, "") || "Imported mission", result.plan);
      } else {
        editor.editPlan(() => result.plan);
      }
      setFitSignal((n) => n + 1);
      toast.success(`Imported ${result.plan.waypoints.length} waypoints${result.plan.fences.length ? `, ${result.plan.fences.length} fences` : ""}`, {
        description: result.notes.join(" ") || undefined,
      });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Import failed");
    }
  };

  // ── Flight actions ───────────────────────────────────────────────────────
  const upload = async () => {
    if (editor.missionId == null) return;
    if (editor.dirty && !(await save())) return;
    await uploadMutation.mutateAsync({ id: editor.missionId }).then(
      () => toast.info("Upload queued: waiting for the drone to confirm"),
      () => undefined
    );
  };

  const busy = uploadMutation.isPending || armMutation.isPending || startMutation.isPending || saveMutation.isPending;
  const missions = listQuery.data?.missions ?? [];
  const hasMission = editor.missionId != null;
  const built = useMemo(() => (hasMission ? buildPlan(plan) : null), [hasMission, plan]);

  // ── Render ───────────────────────────────────────────────────────────────
  return (
    <div className="flex h-[calc(100vh-5rem)] min-h-[560px] flex-col">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2 border-b bg-card px-3 py-2">
        <Select value={selectedDrone ?? ""} onValueChange={(v) => confirmDiscard() && setSelectedDrone(v)}>
          <SelectTrigger className="h-8 w-40">
            <SelectValue placeholder="Drone" />
          </SelectTrigger>
          <SelectContent>
            {drones.map((d) => (
              <SelectItem key={d.droneId} value={d.droneId}>
                {d.droneId}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select
          value={missionId != null ? String(missionId) : ""}
          onValueChange={(v) => confirmDiscard() && setMissionId(Number(v))}
          disabled={!selectedDrone}
        >
          <SelectTrigger className="h-8 w-56">
            <SelectValue placeholder={missions.length ? "Open a mission" : "No missions yet"} />
          </SelectTrigger>
          <SelectContent>
            {missions.map((m) => (
              <SelectItem key={m.id} value={String(m.id)}>
                {m.name} · {m.waypointCount} wp{m.onVehicle ? " · on drone" : ""}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button size="sm" variant="outline" className="h-8" disabled={!selectedDrone} onClick={() => confirmDiscard() && setNewOpen(true)}>
          <FilePlus2 className="mr-1 h-4 w-4" /> New
        </Button>
        {hasMission && (
          <Input className="h-8 w-48" value={editor.name} maxLength={120} onChange={(e) => editor.setName(e.target.value)} aria-label="Mission name" />
        )}
        <div className="flex items-center gap-1">
          <Button size="icon" variant="ghost" className="h-8 w-8" disabled={!editor.canUndo} onClick={editor.undo} aria-label="Undo (Ctrl+Z)" title="Undo (Ctrl+Z)">
            <Undo2 className="h-4 w-4" />
          </Button>
          <Button size="icon" variant="ghost" className="h-8 w-8" disabled={!editor.canRedo} onClick={editor.redo} aria-label="Redo (Ctrl+Y)" title="Redo (Ctrl+Y)">
            <Redo2 className="h-4 w-4" />
          </Button>
        </div>
        <Button size="sm" className="h-8" disabled={!hasMission || !editor.dirty || saveMutation.isPending} onClick={() => void save()}>
          {saveMutation.isPending ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <Save className="mr-1 h-4 w-4" />}
          Save
        </Button>
        {editor.dirty && <Badge variant="outline">Unsaved</Badge>}
        <div className="ml-auto flex items-center gap-1">
          <Button size="sm" variant="ghost" className="h-8" onClick={() => setTemplatesOpen(true)} disabled={!hasMission}>
            <Library className="mr-1 h-4 w-4" /> Templates
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="ghost" className="h-8">
                <FolderOpen className="mr-1 h-4 w-4" /> File
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => fileRef.current?.click()}>
                <Upload className="mr-2 h-4 w-4" /> Import .plan / .waypoints
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!built?.mission.length} onClick={() => download(`${fileSafe(editor.name)}.plan`, exportQgcPlan(plan), "application/json")}>
                <Download className="mr-2 h-4 w-4" /> Export QGroundControl .plan
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!built?.mission.length} onClick={() => download(`${fileSafe(editor.name)}.waypoints`, exportWpl(plan), "text/plain")}>
                <Download className="mr-2 h-4 w-4" /> Export ArduPilot .waypoints
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={!hasMission}
                onClick={async () => {
                  if (!confirmDiscard() || editor.missionId == null) return;
                  const copy = await duplicateMutation.mutateAsync({ id: editor.missionId });
                  utils.missions.list.invalidate();
                  setMissionId(copy.mission.id);
                }}
              >
                <Copy className="mr-2 h-4 w-4" /> Duplicate mission
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!hasMission}
                className="text-destructive"
                onClick={async () => {
                  if (editor.missionId == null || !window.confirm(`Delete "${editor.name}"? This cannot be undone.`)) return;
                  await deleteMutation.mutateAsync({ id: editor.missionId });
                  utils.missions.list.invalidate();
                  setMissionId(null);
                }}
              >
                <Trash2 className="mr-2 h-4 w-4" /> Delete mission
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <input
            ref={fileRef}
            type="file"
            accept=".plan,.waypoints,.wpl,.txt,application/json,text/plain"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void onImportFile(file);
            }}
          />
        </div>
      </div>

      <div className="flex min-h-0 flex-1">
        {/* Map */}
        <div className="relative min-w-0 flex-1">
          <MissionMap
            plan={plan}
            mode={mode}
            selected={selected}
            errorKeys={errorKeys}
            draft={draft}
            area={area}
            drone={drone}
            droneStale={stale}
            fitSignal={fitSignal}
            onReady={(m) => (mapRef.current = m)}
            onMapClick={onMapClick}
            onCloseDraft={onCloseDraft}
            onSelect={onSelect}
            onMove={onMove}
          />
          <div className="absolute bottom-6 left-3 z-[1000] flex flex-col gap-1">
            <Button size="icon" variant="secondary" className="h-8 w-8 shadow" title="Fit the mission" onClick={() => setFitSignal((n) => n + 1)}>
              <Maximize className="h-4 w-4" />
            </Button>
            <Button
              size="icon"
              variant="secondary"
              className="h-8 w-8 shadow"
              title="Centre on the drone"
              disabled={!drone}
              onClick={() => drone && mapRef.current?.setView([drone.lat, drone.lng], Math.max(mapRef.current.getZoom(), 17))}
            >
              <LocateFixed className="h-4 w-4" />
            </Button>
          </div>
          {!hasMission && (
            <div className="pointer-events-none absolute inset-x-0 top-4 z-[1000] flex justify-center">
              <div className="pointer-events-auto rounded-md border bg-card/95 px-4 py-3 text-sm shadow">
                {selectedDrone ? (
                  <>
                    Open a mission above, or{" "}
                    <button className="font-medium text-primary underline" onClick={() => setNewOpen(true)}>
                      create a new one
                    </button>
                    .
                  </>
                ) : (
                  "Register a drone in Drone Configuration to plan missions."
                )}
              </div>
            </div>
          )}
        </div>

        {/* Side panel */}
        <aside className="flex w-[380px] shrink-0 flex-col border-l bg-card">
          <Tabs value={tab} onValueChange={(v) => changeTab(v as Tab)} className="flex min-h-0 flex-1 flex-col">
            <TabsList className="m-2 grid grid-cols-4">
              <TabsTrigger value="plan">Plan</TabsTrigger>
              <TabsTrigger value="fence">Fence</TabsTrigger>
              <TabsTrigger value="rally">Rally</TabsTrigger>
              <TabsTrigger value="fly" className="relative">
                Fly
                {validation.errors.length > 0 && hasMission && <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-destructive" />}
              </TabsTrigger>
            </TabsList>
            <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-4">
              {!hasMission ? (
                <p className="pt-4 text-sm text-muted-foreground">No mission open.</p>
              ) : (
                <>
                  <TabsContent value="plan" className="mt-0 space-y-4">
                    <PlanPanel
                      plan={plan}
                      stats={stats}
                      selected={selected}
                      errorKeys={errorKeys}
                      onSelect={onSelect}
                      editPlan={editor.editPlan}
                      adding={mode === "waypoint"}
                      onToggleAdding={() => setMode(mode === "waypoint" ? "none" : "waypoint")}
                    />
                    <PatternsPanel
                      plan={plan}
                      area={area}
                      drawingArea={mode === "area"}
                      onDrawArea={() => {
                        setDraft([]);
                        setMode(mode === "area" ? "none" : "area");
                      }}
                      onClearArea={() => setArea(null)}
                      getMapCenter={getMapCenter}
                      selectedWaypoint={selected?.kind === "waypoint" ? plan.waypoints[selected.index] : undefined}
                      editPlan={editor.editPlan}
                    />
                  </TabsContent>
                  <TabsContent value="fence" className="mt-0">
                    <FencePanel
                      plan={plan}
                      mode={mode}
                      setMode={(m) => {
                        setDraft([]);
                        setMode(m);
                      }}
                      newInclusion={newInclusion}
                      setNewInclusion={setNewInclusion}
                      selected={selected}
                      errorKeys={errorKeys}
                      onSelect={onSelect}
                      editPlan={editor.editPlan}
                    />
                  </TabsContent>
                  <TabsContent value="rally" className="mt-0">
                    <RallyPanel
                      plan={plan}
                      adding={mode === "rally"}
                      onToggleAdding={() => setMode(mode === "rally" ? "none" : "rally")}
                      selected={selected}
                      onSelect={onSelect}
                      editPlan={editor.editPlan}
                    />
                  </TabsContent>
                  <TabsContent value="fly" className="mt-0">
                    <FlyPanel
                      status={detail?.mission.status ?? null}
                      inSync={!!detail?.inSync && !editor.dirty}
                      dirty={editor.dirty}
                      errors={validation.errors}
                      warnings={validation.warnings}
                      lastError={detail?.mission.lastError ?? null}
                      activeJob={activeJob as JobRow | null}
                      jobs={(jobsQuery.data?.jobs ?? []) as JobRow[]}
                      drone={drone}
                      droneStale={stale}
                      busy={busy}
                      onIssue={(t) => {
                        setSelected(t);
                        const p =
                          t.kind === "waypoint" ? plan.waypoints[t.index] : t.kind === "rally" ? plan.rally[t.index] : null;
                        if (p) mapRef.current?.setView([p.lat, p.lng], Math.max(mapRef.current.getZoom(), 17));
                      }}
                      onUpload={() => void upload()}
                      onArm={() => editor.missionId && armMutation.mutate({ id: editor.missionId })}
                      onStart={() => editor.missionId && startMutation.mutate({ id: editor.missionId })}
                      onPause={() => selectedDrone && pauseMutation.mutate({ droneId: selectedDrone, missionId: editor.missionId ?? undefined })}
                      onRtl={() =>
                        selectedDrone &&
                        rtlMutation.mutate(
                          { droneId: selectedDrone, missionId: editor.missionId ?? undefined },
                          { onSuccess: (r) => r.cancelled > 0 && toast.info(`RTL sent; cancelled ${r.cancelled} queued request(s)`) }
                        )
                      }
                      onSetStatus={(status) => editor.missionId && statusMutation.mutate({ id: editor.missionId, status })}
                    />
                  </TabsContent>
                </>
              )}
            </div>
          </Tabs>
        </aside>
      </div>

      <Dialog open={newOpen} onOpenChange={setNewOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New mission</DialogTitle>
            <DialogDescription>For drone {selectedDrone}. Takeoff, speed and return-to-launch are added automatically.</DialogDescription>
          </DialogHeader>
          <Input autoFocus placeholder="Mission name" value={newName} maxLength={120} onChange={(e) => setNewName(e.target.value)} />
          <DialogFooter>
            <Button variant="outline" onClick={() => setNewOpen(false)}>
              Cancel
            </Button>
            <Button
              disabled={!newName.trim() || createMutation.isPending}
              onClick={async () => {
                const created = await createMission(newName.trim());
                if (created) {
                  setNewOpen(false);
                  setNewName("");
                  setTab("plan");
                  setMode("waypoint");
                }
              }}
            >
              Create
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <TemplatesDialog open={templatesOpen} onOpenChange={setTemplatesOpen} plan={plan} getMapCenter={getMapCenter} editPlan={editor.editPlan} />
    </div>
  );
}
