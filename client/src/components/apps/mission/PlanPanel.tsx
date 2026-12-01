import { useState } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, MousePointerClick, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import {
  LIMITS,
  MAV_CMD,
  WAYPOINT_COMMANDS,
  WAYPOINT_COMMAND_LABELS,
  formatDistance,
  formatDuration,
  type MissionPlan,
  type PlanStats,
  type PlanWaypoint,
  type WaypointCommand,
} from "@shared/mission";
import { NumberField } from "./fields";
import type { Target } from "./MissionMap";

interface PlanPanelProps {
  plan: MissionPlan;
  stats: PlanStats;
  selected: Target | null;
  errorKeys: Set<string>;
  onSelect: (target: Target | null) => void;
  editPlan: (update: (plan: MissionPlan) => MissionPlan, key?: string) => void;
  adding: boolean;
  onToggleAdding: () => void;
}

const SHORT: Record<WaypointCommand, string> = {
  [MAV_CMD.NAV_WAYPOINT]: "WP",
  [MAV_CMD.NAV_SPLINE_WAYPOINT]: "Spline",
  [MAV_CMD.NAV_LOITER_TIME]: "Loiter",
  [MAV_CMD.NAV_LOITER_UNLIM]: "Loiter ∞",
  [MAV_CMD.NAV_LAND]: "Land",
};

export function PlanPanel({ plan, stats, selected, errorKeys, onSelect, editPlan, adding, onToggleAdding }: PlanPanelProps) {
  const { settings, waypoints } = plan;
  const selectedIndex = selected?.kind === "waypoint" ? selected.index : -1;
  const selectedWp = selectedIndex >= 0 ? waypoints[selectedIndex] : undefined;
  const [bulkAlt, setBulkAlt] = useState<number | null>(null);

  const setSettings = (patch: Partial<MissionPlan["settings"]>, key: string) =>
    editPlan((p) => ({ ...p, settings: { ...p.settings, ...patch } }), key);
  const updateWp = (index: number, patch: Partial<PlanWaypoint>, key: string) =>
    editPlan((p) => ({ ...p, waypoints: p.waypoints.map((w, i) => (i === index ? { ...w, ...patch } : w)) }), `${key}:${index}`);
  const move = (index: number, delta: number) => {
    const to = index + delta;
    if (to < 0 || to >= waypoints.length) return;
    editPlan((p) => {
      const next = [...p.waypoints];
      [next[index], next[to]] = [next[to], next[index]];
      return { ...p, waypoints: next };
    });
    onSelect({ kind: "waypoint", index: to });
  };
  const remove = (index: number) => {
    editPlan((p) => ({ ...p, waypoints: p.waypoints.filter((_, i) => i !== index) }));
    onSelect(waypoints.length > 1 ? { kind: "waypoint", index: Math.min(index, waypoints.length - 2) } : null);
  };

  return (
    <div className="space-y-4">
      {/* Mission settings */}
      <section className="space-y-2">
        <h3 className="text-sm font-semibold">Mission</h3>
        <div className="grid grid-cols-2 gap-2">
          <NumberField
            label="Default altitude"
            unit="m"
            value={settings.defaultAltitude}
            min={LIMITS.minAltitude}
            max={LIMITS.maxAltitude}
            onChange={(v) => v != null && setSettings({ defaultAltitude: v }, "defaultAltitude")}
          />
          <NumberField
            label="Speed"
            unit="m/s, 0 = FC"
            value={settings.defaultSpeed}
            min={0}
            max={LIMITS.maxSpeed}
            onChange={(v) => v != null && setSettings({ defaultSpeed: v }, "defaultSpeed")}
          />
        </div>
        <div className="flex items-center justify-between rounded-md border px-3 py-2">
          <Label htmlFor="rtl-after" className="text-sm">
            Return to launch at the end
          </Label>
          <Switch id="rtl-after" checked={settings.rtlAfterMission} onCheckedChange={(v) => setSettings({ rtlAfterMission: v }, "rtl")} />
        </div>
        <div className="grid grid-cols-3 gap-2 text-center text-xs">
          <Stat label="Waypoints" value={String(stats.waypointCount)} />
          <Stat label="Distance" value={formatDistance(stats.distanceM)} />
          <Stat label="Est. time" value={formatDuration(stats.durationS)} />
        </div>
      </section>

      {/* Waypoint list */}
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">Waypoints</h3>
          <Button size="sm" variant={adding ? "default" : "outline"} onClick={onToggleAdding} className="h-7">
            <MousePointerClick className="mr-1 h-3.5 w-3.5" />
            {adding ? "Adding: click the map" : "Add on map"}
          </Button>
        </div>
        {waypoints.length === 0 ? (
          <p className="rounded-md border border-dashed p-3 text-xs text-muted-foreground">
            Turn on <b>Add on map</b> and click the map to place waypoints, or generate a pattern below. Takeoff, speed and
            return-to-launch are added automatically.
          </p>
        ) : (
          <div className="max-h-64 overflow-y-auto rounded-md border">
            {waypoints.map((w, i) => {
              const isSelected = i === selectedIndex;
              const hasError = errorKeys.has(`waypoint:${i}`);
              return (
                <div
                  key={i}
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelect({ kind: "waypoint", index: i })}
                  onKeyDown={(e) => e.key === "Enter" && onSelect({ kind: "waypoint", index: i })}
                  className={cn(
                    "flex items-center gap-2 border-b px-2 py-1 text-xs last:border-b-0 hover:bg-muted/50",
                    isSelected && "bg-amber-500/10",
                    hasError && "text-destructive"
                  )}
                >
                  <span className="w-6 text-right font-mono">{i + 1}</span>
                  <span className="w-14 truncate">{SHORT[w.command] ?? w.command}</span>
                  <span className="w-16 font-mono">
                    {w.command === MAV_CMD.NAV_LAND ? "—" : `${w.alt} m`}
                    {w.frame === "terrain" ? " T" : ""}
                  </span>
                  <span className="flex-1 truncate text-muted-foreground">{w.label ?? (w.holdTime ? `hold ${w.holdTime}s` : "")}</span>
                  <Button size="icon" variant="ghost" className="h-6 w-6" aria-label="Move up" onClick={(e) => (e.stopPropagation(), move(i, -1))}>
                    <ArrowUp className="h-3 w-3" />
                  </Button>
                  <Button size="icon" variant="ghost" className="h-6 w-6" aria-label="Move down" onClick={(e) => (e.stopPropagation(), move(i, 1))}>
                    <ArrowDown className="h-3 w-3" />
                  </Button>
                  <Button size="icon" variant="ghost" className="h-6 w-6" aria-label="Delete" onClick={(e) => (e.stopPropagation(), remove(i))}>
                    <Trash2 className="h-3 w-3" />
                  </Button>
                </div>
              );
            })}
          </div>
        )}
        {waypoints.length > 1 && (
          <div className="flex flex-wrap items-end gap-2">
            <NumberField label="Set all altitudes" unit="m" value={bulkAlt} optional min={LIMITS.minAltitude} max={LIMITS.maxAltitude} onChange={setBulkAlt} className="w-32" />
            <Button
              size="sm"
              variant="outline"
              className="h-8"
              disabled={bulkAlt == null}
              onClick={() => editPlan((p) => ({ ...p, waypoints: p.waypoints.map((w) => (w.command === MAV_CMD.NAV_LAND ? w : { ...w, alt: bulkAlt! })) }))}
            >
              Apply
            </Button>
            <Button size="sm" variant="outline" className="h-8" onClick={() => editPlan((p) => ({ ...p, waypoints: [...p.waypoints].reverse() }))}>
              <ArrowUpDown className="mr-1 h-3.5 w-3.5" />
              Reverse
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="h-8 text-destructive"
              onClick={() => {
                editPlan((p) => ({ ...p, waypoints: [] }));
                onSelect(null);
              }}
            >
              Clear
            </Button>
          </div>
        )}
      </section>

      {/* Selected waypoint */}
      {selectedWp && (
        <section className="space-y-2 rounded-md border p-3">
          <h3 className="text-sm font-semibold">Waypoint {selectedIndex + 1}</h3>
          <div className="space-y-1">
            <Label className="text-xs text-muted-foreground">Command</Label>
            <Select value={String(selectedWp.command)} onValueChange={(v) => updateWp(selectedIndex, { command: Number(v) as WaypointCommand }, "command")}>
              <SelectTrigger className="h-8">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {WAYPOINT_COMMANDS.map((c) => (
                  <SelectItem key={c} value={String(c)}>
                    {WAYPOINT_COMMAND_LABELS[c]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <NumberField label="Latitude" value={selectedWp.lat} min={-90} max={90} decimals={7} onChange={(v) => v != null && updateWp(selectedIndex, { lat: v }, "lat")} />
            <NumberField label="Longitude" value={selectedWp.lng} min={-180} max={180} decimals={7} onChange={(v) => v != null && updateWp(selectedIndex, { lng: v }, "lng")} />
            {selectedWp.command !== MAV_CMD.NAV_LAND && (
              <NumberField label="Altitude" unit="m" value={selectedWp.alt} min={LIMITS.minAltitude} max={LIMITS.maxAltitude} onChange={(v) => v != null && updateWp(selectedIndex, { alt: v }, "alt")} />
            )}
            {selectedWp.command !== MAV_CMD.NAV_LAND && (
              <div className="space-y-1">
                <Label className="text-xs text-muted-foreground">Altitude reference</Label>
                <Select value={selectedWp.frame} onValueChange={(v) => updateWp(selectedIndex, { frame: v as PlanWaypoint["frame"] }, "frame")}>
                  <SelectTrigger className="h-8">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="relative">Above home</SelectItem>
                    <SelectItem value="terrain">Above terrain</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}
            {(selectedWp.command === MAV_CMD.NAV_WAYPOINT ||
              selectedWp.command === MAV_CMD.NAV_SPLINE_WAYPOINT ||
              selectedWp.command === MAV_CMD.NAV_LOITER_TIME) && (
              <NumberField
                label={selectedWp.command === MAV_CMD.NAV_LOITER_TIME ? "Loiter time" : "Hold time"}
                unit="s"
                value={selectedWp.holdTime}
                min={0}
                max={LIMITS.maxHoldTime}
                onChange={(v) => v != null && updateWp(selectedIndex, { holdTime: v }, "hold")}
              />
            )}
            <NumberField
              label="Speed to here"
              unit="m/s"
              value={selectedWp.speed}
              optional
              placeholder="mission speed"
              min={0.1}
              max={LIMITS.maxSpeed}
              onChange={(v) => updateWp(selectedIndex, { speed: v }, "speed")}
            />
          </div>
          <div className="space-y-1">
            <Label className="text-xs text-muted-foreground">Label</Label>
            <Input
              className="h-8"
              value={selectedWp.label ?? ""}
              maxLength={120}
              onChange={(e) => updateWp(selectedIndex, { label: e.target.value || null }, "label")}
            />
          </div>
        </section>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md bg-muted/50 px-2 py-1.5">
      <div className="text-muted-foreground">{label}</div>
      <div className="font-mono text-sm">{value}</div>
    </div>
  );
}
