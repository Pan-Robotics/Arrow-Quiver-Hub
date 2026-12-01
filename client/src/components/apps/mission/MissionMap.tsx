/**
 * The Mission Planner map: plain Leaflet (like the Hub's MapView), one layer
 * group per concern so a telemetry update never redraws hundreds of waypoint
 * markers. All callbacks go through refs, so the map is created exactly once.
 */
import { useEffect, useRef } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { MAV_CMD, type LatLng, type MissionPlan } from "@shared/mission";
import type { LiveDrone } from "./useLiveDrone";

export type Target = { kind: "waypoint" | "fence" | "rally"; index: number };
export type MapMode = "none" | "waypoint" | "fence-polygon" | "fence-circle" | "rally" | "area";

export const targetKey = (t: { kind: string; index?: number }) => `${t.kind}:${t.index ?? ""}`;

interface MissionMapProps {
  plan: MissionPlan;
  mode: MapMode;
  selected: Target | null;
  /** targetKey()s of items with blocking validation errors. */
  errorKeys: Set<string>;
  /** Vertices of a polygon being drawn (fence or pattern area). */
  draft: LatLng[];
  /** Pattern area preview. */
  area: LatLng[] | null;
  drone: LiveDrone | null;
  droneStale: boolean;
  /** Change this value to fit the view to the plan. */
  fitSignal: number;
  onReady?: (map: L.Map) => void;
  onMapClick: (point: LatLng) => void;
  onCloseDraft: () => void;
  onSelect: (target: Target) => void;
  /** A marker was dragged; `vertex` is set for polygon fence vertices. */
  onMove: (target: Target, point: LatLng, vertex?: number) => void;
}

const COLORS = {
  path: "#3b82f6",
  waypoint: "#2563eb",
  selected: "#f59e0b",
  error: "#dc2626",
  land: "#7c3aed",
  inclusion: "#16a34a",
  exclusion: "#dc2626",
  rally: "#d97706",
  area: "#0ea5e9",
};

function badge(label: string, background: string, ring: string | null, size = 24) {
  return L.divIcon({
    className: "",
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
    html: `<div style="width:${size}px;height:${size}px;border-radius:50%;background:${background};color:#fff;
      display:flex;align-items:center;justify-content:center;font:600 10px/1 system-ui,sans-serif;
      border:2px solid ${ring ?? "#fff"};box-shadow:0 1px 4px rgba(0,0,0,.45)">${label}</div>`,
  });
}

function rallyIcon(label: string, selected: boolean) {
  return L.divIcon({
    className: "",
    iconSize: [26, 26],
    iconAnchor: [13, 26],
    html: `<div style="width:26px;height:26px;border-radius:6px 6px 6px 0;background:${COLORS.rally};color:#fff;
      display:flex;align-items:center;justify-content:center;font:600 10px/1 system-ui,sans-serif;
      border:2px solid ${selected ? COLORS.selected : "#fff"};box-shadow:0 1px 4px rgba(0,0,0,.45)">${label}</div>`,
  });
}

function handleIcon(color: string) {
  return L.divIcon({
    className: "",
    iconSize: [12, 12],
    iconAnchor: [6, 6],
    html: `<div style="width:12px;height:12px;border-radius:50%;background:#fff;border:2px solid ${color}"></div>`,
  });
}

function droneIcon(heading: number, color: string) {
  return L.divIcon({
    className: "",
    iconSize: [38, 38],
    iconAnchor: [19, 19],
    html: `<div style="width:38px;height:38px;transform:rotate(${heading}deg)">
      <svg width="38" height="38" viewBox="0 0 38 38" xmlns="http://www.w3.org/2000/svg">
        <g stroke="${color}" stroke-width="2" fill="none" stroke-linecap="round">
          <line x1="19" y1="19" x2="8" y2="8"/><line x1="19" y1="19" x2="30" y2="8"/>
          <line x1="19" y1="19" x2="8" y2="30"/><line x1="19" y1="19" x2="30" y2="30"/>
          <circle cx="8" cy="8" r="4"/><circle cx="30" cy="8" r="4"/><circle cx="8" cy="30" r="4"/><circle cx="30" cy="30" r="4"/>
        </g>
        <circle cx="19" cy="19" r="5" fill="${color}" stroke="#fff" stroke-width="1.5"/>
        <polygon points="19,2 15,11 23,11" fill="${color}" stroke="#fff" stroke-width="1"/>
      </svg></div>`,
  });
}

export function MissionMap(props: MissionMapProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const layers = useRef<Record<"path" | "fences" | "rally" | "draft" | "drone", L.LayerGroup> | null>(null);
  const propsRef = useRef(props);
  propsRef.current = props;

  // Create the map once.
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;
    const map = L.map(containerRef.current, { zoomControl: true }).setView([29.7604, -95.3698], 15);
    const streets = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: "&copy; OpenStreetMap contributors",
      maxZoom: 20,
      maxNativeZoom: 19,
    }).addTo(map);
    const imagery = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
      attribution: "Imagery &copy; Esri",
      maxZoom: 20,
      maxNativeZoom: 19,
    });
    L.control.layers({ Map: streets, Satellite: imagery }, undefined, { position: "topright" }).addTo(map);
    L.control.scale({ imperial: false }).addTo(map);
    layers.current = {
      fences: L.layerGroup().addTo(map),
      path: L.layerGroup().addTo(map),
      rally: L.layerGroup().addTo(map),
      draft: L.layerGroup().addTo(map),
      drone: L.layerGroup().addTo(map),
    };
    map.on("click", (e: L.LeafletMouseEvent) => propsRef.current.onMapClick([e.latlng.lat, e.latlng.lng]));
    mapRef.current = map;
    setTimeout(() => map.invalidateSize(), 0);
    const observer = new ResizeObserver(() => map.invalidateSize());
    observer.observe(containerRef.current);
    propsRef.current.onReady?.(map);
    return () => {
      observer.disconnect();
      map.remove();
      mapRef.current = null;
      layers.current = null;
    };
  }, []);

  // Cursor reflects whether clicking the map adds something.
  useEffect(() => {
    const el = containerRef.current;
    if (el) el.style.cursor = props.mode === "none" ? "" : "crosshair";
  }, [props.mode]);

  // Waypoints and the flight path.
  useEffect(() => {
    const group = layers.current?.path;
    if (!group) return;
    group.clearLayers();
    const { plan, selected, errorKeys, mode } = props;
    const wps = plan.waypoints;
    if (wps.length === 0) return;
    const points = wps.map((w) => L.latLng(w.lat, w.lng));
    L.polyline(points, { color: COLORS.path, weight: 3, opacity: 0.9, interactive: false }).addTo(group);
    const last = wps[wps.length - 1];
    if (plan.settings.rtlAfterMission && last.command !== MAV_CMD.NAV_LAND && last.command !== MAV_CMD.NAV_LOITER_UNLIM && wps.length > 1) {
      L.polyline([points[points.length - 1], points[0]], { color: COLORS.path, weight: 2, dashArray: "6 6", opacity: 0.6, interactive: false }).addTo(group);
    }
    const draggable = mode === "waypoint";
    wps.forEach((w, i) => {
      const target: Target = { kind: "waypoint", index: i };
      const isSelected = selected?.kind === "waypoint" && selected.index === i;
      const hasError = errorKeys.has(targetKey(target));
      const fill = w.command === MAV_CMD.NAV_LAND ? COLORS.land : isSelected ? COLORS.selected : COLORS.waypoint;
      const marker = L.marker([w.lat, w.lng], {
        icon: badge(w.command === MAV_CMD.NAV_LAND ? "L" : String(i + 1), fill, hasError ? COLORS.error : null),
        draggable,
        zIndexOffset: isSelected ? 1000 : 0,
        title: w.label ?? `Waypoint ${i + 1}`,
      });
      marker.on("click", () => propsRef.current.onSelect(target));
      marker.on("dragend", () => {
        const p = marker.getLatLng();
        propsRef.current.onMove(target, [p.lat, p.lng]);
      });
      marker.addTo(group);
    });
  }, [props.plan.waypoints, props.plan.settings.rtlAfterMission, props.selected, props.errorKeys, props.mode]);

  // Fences, with drag handles on the selected one.
  useEffect(() => {
    const group = layers.current?.fences;
    if (!group) return;
    group.clearLayers();
    const { plan, selected, mode } = props;
    const interactive = mode === "none" || mode === "waypoint" || mode === "rally";
    plan.fences.forEach((f, i) => {
      const target: Target = { kind: "fence", index: i };
      const isSelected = selected?.kind === "fence" && selected.index === i;
      const color = f.inclusion ? COLORS.inclusion : COLORS.exclusion;
      const style: L.PathOptions = {
        color: isSelected ? COLORS.selected : color,
        weight: isSelected ? 3 : 2,
        fillColor: color,
        fillOpacity: f.inclusion ? 0.06 : 0.18,
        dashArray: f.inclusion ? undefined : "4 4",
        interactive,
        bubblingMouseEvents: false,
      };
      let shape: L.Path | null = null;
      if (f.kind === "polygon" && f.vertices.length >= 2) shape = L.polygon(f.vertices, style);
      if (f.kind === "circle" && f.center && f.radius) shape = L.circle(f.center, { ...style, radius: f.radius });
      if (!shape) return;
      shape.on("click", () => propsRef.current.onSelect(target));
      shape.addTo(group);
      if (!isSelected) return;
      const handles: LatLng[] = f.kind === "polygon" ? f.vertices : f.center ? [f.center] : [];
      handles.forEach((v, vi) => {
        const h = L.marker(v, { icon: handleIcon(COLORS.selected), draggable: true, zIndexOffset: 2000 });
        h.on("dragend", () => {
          const p = h.getLatLng();
          propsRef.current.onMove(target, [p.lat, p.lng], f.kind === "polygon" ? vi : undefined);
        });
        h.addTo(group);
      });
    });
  }, [props.plan.fences, props.selected, props.mode]);

  // Rally points.
  useEffect(() => {
    const group = layers.current?.rally;
    if (!group) return;
    group.clearLayers();
    const { plan, selected, mode } = props;
    plan.rally.forEach((r, i) => {
      const target: Target = { kind: "rally", index: i };
      const marker = L.marker([r.lat, r.lng], {
        icon: rallyIcon(`R${i + 1}`, selected?.kind === "rally" && selected.index === i),
        draggable: mode === "rally",
        title: r.label ?? `Rally point ${i + 1}`,
      });
      marker.on("click", () => propsRef.current.onSelect(target));
      marker.on("dragend", () => {
        const p = marker.getLatLng();
        propsRef.current.onMove(target, [p.lat, p.lng]);
      });
      marker.addTo(group);
    });
  }, [props.plan.rally, props.selected, props.mode]);

  // In-progress polygon and the pattern area.
  useEffect(() => {
    const group = layers.current?.draft;
    if (!group) return;
    group.clearLayers();
    const { draft, area } = props;
    if (area && area.length >= 3) {
      L.polygon(area, { color: COLORS.area, weight: 2, dashArray: "6 4", fillOpacity: 0.08, interactive: false }).addTo(group);
    }
    if (draft.length > 0) {
      L.polyline(draft, { color: COLORS.selected, weight: 2, dashArray: "4 4", interactive: false }).addTo(group);
      draft.forEach((v, i) => {
        const h = L.marker(v, { icon: handleIcon(i === 0 ? COLORS.inclusion : COLORS.selected), zIndexOffset: 2000 });
        if (i === 0 && draft.length >= 3) {
          h.bindTooltip("Click to close", { direction: "top" });
          h.on("click", () => propsRef.current.onCloseDraft());
        }
        h.addTo(group);
      });
    }
  }, [props.draft, props.area]);

  // Live vehicle.
  useEffect(() => {
    const group = layers.current?.drone;
    if (!group) return;
    group.clearLayers();
    const { drone, droneStale } = props;
    if (!drone) return;
    const color = droneStale ? "#94a3b8" : drone.inAir ? "#16a34a" : "#2563eb";
    L.marker([drone.lat, drone.lng], { icon: droneIcon(drone.heading ?? 0, color), interactive: false, zIndexOffset: 3000 }).addTo(group);
  }, [props.drone, props.droneStale]);

  // Fit the view to the plan (or the vehicle) when asked.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const { plan, drone } = propsRef.current;
    const pts: LatLng[] = [
      ...plan.waypoints.map((w) => [w.lat, w.lng] as LatLng),
      ...plan.rally.map((r) => [r.lat, r.lng] as LatLng),
      ...plan.fences.flatMap((f) => (f.kind === "polygon" ? f.vertices : f.center ? [f.center] : [])),
    ];
    if (pts.length > 0) map.fitBounds(L.latLngBounds(pts), { padding: [40, 40], maxZoom: 18 });
    else if (drone) map.setView([drone.lat, drone.lng], 17);
  }, [props.fitSignal]);

  return <div ref={containerRef} className="h-full w-full" />;
}
