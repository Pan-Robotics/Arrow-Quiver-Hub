import { useState } from "react";
import { PenLine, Sparkles, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  LIMITS,
  generateOrbit,
  generatePerimeter,
  generateSpiral,
  generateSurvey,
  polygonArea,
  type LatLng,
  type MissionPlan,
  type PlanWaypoint,
} from "@shared/mission";
import { NumberField } from "./fields";

type PatternKind = "survey" | "perimeter" | "orbit" | "spiral";

interface PatternsPanelProps {
  plan: MissionPlan;
  /** Area drawn on the map for survey / perimeter. */
  area: LatLng[] | null;
  drawingArea: boolean;
  onDrawArea: () => void;
  onClearArea: () => void;
  /** Current map centre, for orbit / spiral. */
  getMapCenter: () => LatLng | null;
  selectedWaypoint: PlanWaypoint | undefined;
  editPlan: (update: (plan: MissionPlan) => MissionPlan) => void;
}

export function PatternsPanel({ plan, area, drawingArea, onDrawArea, onClearArea, getMapCenter, selectedWaypoint, editPlan }: PatternsPanelProps) {
  const [kind, setKind] = useState<PatternKind>("survey");
  const [areaSource, setAreaSource] = useState<string>("drawn");
  const [centerSource, setCenterSource] = useState<"map" | "selected">("map");
  const [altitude, setAltitude] = useState<number | null>(plan.settings.defaultAltitude);
  const [spacing, setSpacing] = useState<number | null>(20);
  const [angle, setAngle] = useState<number | null>(0);
  const [overshoot, setOvershoot] = useState<number | null>(0);
  const [crosshatch, setCrosshatch] = useState(false);
  const [laps, setLaps] = useState<number | null>(1);
  const [inset, setInset] = useState<number | null>(0);
  const [radius, setRadius] = useState<number | null>(50);
  const [innerRadius, setInnerRadius] = useState<number | null>(0);
  const [turns, setTurns] = useState<number | null>(3);
  const [clockwise, setClockwise] = useState(true);
  const [replace, setReplace] = useState(false);

  const fencePolygons = plan.fences.map((f, i) => ({ f, i })).filter(({ f }) => f.kind === "polygon" && f.vertices.length >= 3);
  const polygon: LatLng[] | null = areaSource === "drawn" ? area : (plan.fences[Number(areaSource)]?.vertices ?? null);
  const needsArea = kind === "survey" || kind === "perimeter";

  const center = (): LatLng | null =>
    centerSource === "selected" && selectedWaypoint ? [selectedWaypoint.lat, selectedWaypoint.lng] : getMapCenter();

  const generate = () => {
    try {
      const alt = altitude ?? plan.settings.defaultAltitude;
      let wps: PlanWaypoint[];
      if (needsArea) {
        if (!polygon || polygon.length < 3) throw new Error("Draw an area on the map first (or pick a fence polygon).");
        wps =
          kind === "survey"
            ? generateSurvey(polygon, { altitude: alt, spacing: spacing ?? 20, angleDeg: angle ?? 0, crosshatch, overshoot: overshoot ?? 0 })
            : generatePerimeter(polygon, { altitude: alt, laps: laps ?? 1, inset: inset ?? 0, clockwise });
      } else {
        const c = center();
        if (!c) throw new Error("The map is not ready yet.");
        wps =
          kind === "orbit"
            ? generateOrbit(c, { altitude: alt, radius: radius ?? 50, laps: laps ?? 1, clockwise })
            : generateSpiral(c, { altitude: alt, outerRadius: radius ?? 50, innerRadius: innerRadius ?? 0, turns: turns ?? 3, clockwise });
      }
      if (!replace && plan.waypoints.length + wps.length > LIMITS.maxWaypoints) {
        throw new Error(`That would make ${plan.waypoints.length + wps.length} waypoints (limit ${LIMITS.maxWaypoints}).`);
      }
      editPlan((p) => ({ ...p, waypoints: replace ? wps : [...p.waypoints, ...wps] }));
      toast.success(`${replace ? "Replaced the plan with" : "Added"} ${wps.length} waypoints`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <section className="space-y-3 rounded-md border p-3">
      <h3 className="flex items-center gap-1.5 text-sm font-semibold">
        <Sparkles className="h-4 w-4" /> Patterns
      </h3>
      <Select value={kind} onValueChange={(v) => setKind(v as PatternKind)}>
        <SelectTrigger className="h-8">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="survey">Survey (lawnmower over an area)</SelectItem>
          <SelectItem value="perimeter">Perimeter (fly an area's outline)</SelectItem>
          <SelectItem value="orbit">Orbit (circle a point)</SelectItem>
          <SelectItem value="spiral">Spiral (around a point)</SelectItem>
        </SelectContent>
      </Select>

      {needsArea ? (
        <div className="space-y-2">
          <Label className="text-xs text-muted-foreground">Area</Label>
          <div className="flex gap-2">
            <Select value={areaSource} onValueChange={setAreaSource}>
              <SelectTrigger className="h-8 flex-1">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="drawn">Drawn on the map</SelectItem>
                {fencePolygons.map(({ i }) => (
                  <SelectItem key={i} value={String(i)}>
                    Fence {i + 1}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {areaSource === "drawn" && (
              <Button size="sm" variant={drawingArea ? "default" : "outline"} className="h-8" onClick={onDrawArea}>
                <PenLine className="mr-1 h-3.5 w-3.5" />
                {drawingArea ? "Drawing…" : area ? "Redraw" : "Draw"}
              </Button>
            )}
            {areaSource === "drawn" && area && (
              <Button size="icon" variant="ghost" className="h-8 w-8" aria-label="Clear area" onClick={onClearArea}>
                <X className="h-4 w-4" />
              </Button>
            )}
          </div>
          {drawingArea && <p className="text-xs text-muted-foreground">Click the map to add corners; click the first corner to finish.</p>}
          {polygon && polygon.length >= 3 && (
            <p className="text-xs text-muted-foreground">
              Area: {Math.round(polygonArea(polygon)).toLocaleString()} m² ({(polygonArea(polygon) / 10_000).toFixed(2)} ha)
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Centre</Label>
          <Select value={centerSource} onValueChange={(v) => setCenterSource(v as "map" | "selected")}>
            <SelectTrigger className="h-8">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="map">Map centre</SelectItem>
              <SelectItem value="selected" disabled={!selectedWaypoint}>
                Selected waypoint
              </SelectItem>
            </SelectContent>
          </Select>
        </div>
      )}

      <div className="grid grid-cols-2 gap-2">
        <NumberField label="Altitude" unit="m" value={altitude} min={LIMITS.minAltitude} max={LIMITS.maxAltitude} onChange={setAltitude} />
        {kind === "survey" && (
          <>
            <NumberField label="Line spacing" unit="m" value={spacing} min={1} max={1000} onChange={setSpacing} />
            <NumberField label="Line bearing" unit="°" value={angle} min={-360} max={360} onChange={setAngle} />
            <NumberField label="Overshoot" unit="m" value={overshoot} min={0} max={200} onChange={setOvershoot} />
          </>
        )}
        {(kind === "perimeter" || kind === "orbit") && <NumberField label="Laps" value={laps} min={1} max={20} onChange={setLaps} />}
        {kind === "perimeter" && <NumberField label="Inset" unit="m" value={inset} min={-500} max={500} onChange={setInset} />}
        {(kind === "orbit" || kind === "spiral") && (
          <NumberField label={kind === "spiral" ? "Outer radius" : "Radius"} unit="m" value={radius} min={1} max={5000} onChange={setRadius} />
        )}
        {kind === "spiral" && (
          <>
            <NumberField label="Inner radius" unit="m" value={innerRadius} min={0} max={5000} onChange={setInnerRadius} />
            <NumberField label="Turns" value={turns} min={1} max={50} onChange={setTurns} />
          </>
        )}
      </div>

      <div className="flex flex-wrap gap-x-4 gap-y-2 text-xs">
        {kind === "survey" ? (
          <label className="flex items-center gap-2">
            <Switch checked={crosshatch} onCheckedChange={setCrosshatch} /> Crosshatch
          </label>
        ) : (
          <label className="flex items-center gap-2">
            <Switch checked={clockwise} onCheckedChange={setClockwise} /> Clockwise
          </label>
        )}
        <label className="flex items-center gap-2">
          <Switch checked={replace} onCheckedChange={setReplace} /> Replace existing waypoints
        </label>
      </div>
      <Button size="sm" className="w-full" onClick={generate}>
        Generate
      </Button>
    </section>
  );
}
