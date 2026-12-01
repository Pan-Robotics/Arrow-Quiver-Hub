import { Circle, Hexagon, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { LIMITS, polygonArea, type MissionPlan } from "@shared/mission";
import { NumberField } from "./fields";
import type { MapMode, Target } from "./MissionMap";

interface FencePanelProps {
  plan: MissionPlan;
  mode: MapMode;
  setMode: (mode: MapMode) => void;
  newInclusion: boolean;
  setNewInclusion: (inclusion: boolean) => void;
  selected: Target | null;
  errorKeys: Set<string>;
  onSelect: (target: Target | null) => void;
  editPlan: (update: (plan: MissionPlan) => MissionPlan, key?: string) => void;
}

export function FencePanel({ plan, mode, setMode, newInclusion, setNewInclusion, selected, errorKeys, onSelect, editPlan }: FencePanelProps) {
  const updateFence = (index: number, patch: Partial<MissionPlan["fences"][number]>, key?: string) =>
    editPlan((p) => ({ ...p, fences: p.fences.map((f, i) => (i === index ? { ...f, ...patch } : f)) }), key && `${key}:${index}`);

  return (
    <div className="space-y-4">
      <section className="space-y-2">
        <h3 className="text-sm font-semibold">Draw a fence</h3>
        <div className="flex items-center justify-between rounded-md border px-3 py-2 text-sm">
          <span>{newInclusion ? "Inclusion: stay inside" : "Exclusion: keep out"}</span>
          <Switch checked={newInclusion} onCheckedChange={setNewInclusion} aria-label="Inclusion fence" />
        </div>
        <div className="grid grid-cols-2 gap-2">
          <Button size="sm" variant={mode === "fence-polygon" ? "default" : "outline"} onClick={() => setMode(mode === "fence-polygon" ? "none" : "fence-polygon")}>
            <Hexagon className="mr-1 h-4 w-4" /> Polygon
          </Button>
          <Button size="sm" variant={mode === "fence-circle" ? "default" : "outline"} onClick={() => setMode(mode === "fence-circle" ? "none" : "fence-circle")}>
            <Circle className="mr-1 h-4 w-4" /> Circle
          </Button>
        </div>
        {mode === "fence-polygon" && <p className="text-xs text-muted-foreground">Click the map to add corners; click the first corner to finish. Esc cancels.</p>}
        {mode === "fence-circle" && <p className="text-xs text-muted-foreground">Click the map to place the centre; adjust the radius below.</p>}
      </section>

      <section className="space-y-2">
        <h3 className="text-sm font-semibold">Fences ({plan.fences.length})</h3>
        {plan.fences.length === 0 && <p className="text-xs text-muted-foreground">No fences. The FC keeps whatever fence it already holds.</p>}
        {plan.fences.map((f, i) => {
          const isSelected = selected?.kind === "fence" && selected.index === i;
          return (
            <div
              key={i}
              className={cn("space-y-2 rounded-md border p-2 text-xs", isSelected && "border-amber-500", errorKeys.has(`fence:${i}`) && "border-destructive")}
              onClick={() => onSelect({ kind: "fence", index: i })}
            >
              <div className="flex items-center gap-2">
                <span className={cn("h-2.5 w-2.5 rounded-full", f.inclusion ? "bg-green-600" : "bg-red-600")} />
                <span className="flex-1 font-medium">
                  Fence {i + 1}: {f.kind === "polygon" ? `polygon, ${f.vertices.length} points` : "circle"}
                  {f.kind === "polygon" && f.vertices.length >= 3 && ` · ${(polygonArea(f.vertices) / 10_000).toFixed(2)} ha`}
                </span>
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-6 w-6"
                  aria-label="Delete fence"
                  onClick={(e) => {
                    e.stopPropagation();
                    editPlan((p) => ({ ...p, fences: p.fences.filter((_, j) => j !== i) }));
                    onSelect(null);
                  }}
                >
                  <Trash2 className="h-3 w-3" />
                </Button>
              </div>
              <div className="flex items-end gap-3">
                <label className="flex items-center gap-2">
                  <Switch checked={f.inclusion} onCheckedChange={(v) => updateFence(i, { inclusion: v })} />
                  {f.inclusion ? "Inclusion" : "Exclusion"}
                </label>
                {f.kind === "circle" && (
                  <NumberField
                    label="Radius"
                    unit="m"
                    className="w-28"
                    value={f.radius}
                    min={1}
                    max={LIMITS.maxCircleRadius}
                    onChange={(v) => v != null && updateFence(i, { radius: v }, "radius")}
                  />
                )}
              </div>
            </div>
          );
        })}
        {selected?.kind === "fence" && <p className="text-xs text-muted-foreground">Drag the white handles on the map to reshape the selected fence.</p>}
      </section>

      <p className="rounded-md bg-muted/50 p-2 text-xs text-muted-foreground">
        Fences are written to the FC's fence store on upload. The FC only enforces them when the fence is enabled (FENCE_ENABLE or an RC
        switch), and the breach action is the FC's FENCE_ACTION parameter, not a per-fence setting.
      </p>
    </div>
  );
}

interface RallyPanelProps {
  plan: MissionPlan;
  adding: boolean;
  onToggleAdding: () => void;
  selected: Target | null;
  onSelect: (target: Target | null) => void;
  editPlan: (update: (plan: MissionPlan) => MissionPlan, key?: string) => void;
}

export function RallyPanel({ plan, adding, onToggleAdding, selected, onSelect, editPlan }: RallyPanelProps) {
  return (
    <div className="space-y-4">
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">
            Rally points ({plan.rally.length}/{LIMITS.maxRally})
          </h3>
          <Button size="sm" variant={adding ? "default" : "outline"} className="h-7" onClick={onToggleAdding}>
            {adding ? "Adding: click the map" : "Add on map"}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          On RTL the FC flies to the nearest rally point instead of home (when RALLY_INCL_HOME / distance rules allow).
        </p>
        {plan.rally.map((r, i) => (
          <div
            key={i}
            className={cn("flex items-end gap-2 rounded-md border p-2", selected?.kind === "rally" && selected.index === i && "border-amber-500")}
            onClick={() => onSelect({ kind: "rally", index: i })}
          >
            <span className="pb-2 text-xs font-semibold">R{i + 1}</span>
            <NumberField
              label="Altitude"
              unit="m"
              className="w-24"
              value={r.alt}
              min={LIMITS.minAltitude}
              max={LIMITS.maxAltitude}
              onChange={(v) => v != null && editPlan((p) => ({ ...p, rally: p.rally.map((x, j) => (j === i ? { ...x, alt: v } : x)) }), `rally-alt:${i}`)}
            />
            <span className="flex-1 pb-2 font-mono text-[11px] text-muted-foreground">
              {r.lat.toFixed(6)}, {r.lng.toFixed(6)}
            </span>
            <Button
              size="icon"
              variant="ghost"
              className="mb-1 h-6 w-6"
              aria-label="Delete rally point"
              onClick={(e) => {
                e.stopPropagation();
                editPlan((p) => ({ ...p, rally: p.rally.filter((_, j) => j !== i) }));
                onSelect(null);
              }}
            >
              <Trash2 className="h-3 w-3" />
            </Button>
          </div>
        ))}
      </section>
    </div>
  );
}
