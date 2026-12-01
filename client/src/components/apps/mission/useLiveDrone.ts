/**
 * Live vehicle state for the map overlay, pushed over the Hub's Socket.IO
 * telemetry stream (the same feed the Telemetry app uses), instead of polling.
 */
import { useEffect, useState } from "react";
import { io } from "socket.io-client";

export interface LiveDrone {
  lat: number;
  lng: number;
  /** Metres above home. */
  alt: number | null;
  heading: number | null;
  inAir: boolean;
  battery: number | null;
  satellites: number | null;
  /** ms since epoch when the last sample arrived. */
  receivedAt: number;
}

/** Samples older than this are drawn as stale. */
export const LIVE_STALE_MS = 5000;

export function useLiveDrone(droneId: string | null) {
  const [drone, setDrone] = useState<LiveDrone | null>(null);
  const [connected, setConnected] = useState(false);
  const [, setTick] = useState(0);

  useEffect(() => {
    setDrone(null);
    if (!droneId) return;
    const socket = io({ path: "/socket.io/", transports: ["websocket", "polling"] });
    socket.on("connect", () => {
      setConnected(true);
      socket.emit("subscribe", droneId);
    });
    socket.on("disconnect", () => setConnected(false));
    socket.on("telemetry", (data: { drone_id: string; telemetry: any }) => {
      if (data?.drone_id !== droneId) return;
      const t = data.telemetry ?? {};
      const pos = t.position;
      if (!pos || typeof pos.latitude_deg !== "number" || typeof pos.longitude_deg !== "number") return;
      if (pos.latitude_deg === 0 && pos.longitude_deg === 0) return; // no fix yet
      setDrone({
        lat: pos.latitude_deg,
        lng: pos.longitude_deg,
        alt: typeof pos.relative_altitude_m === "number" ? pos.relative_altitude_m : null,
        heading: typeof t.attitude?.yaw_deg === "number" ? t.attitude.yaw_deg : null,
        inAir: Boolean(t.in_air),
        battery: typeof t.battery_fc?.remaining_percent === "number" ? t.battery_fc.remaining_percent : null,
        satellites: typeof t.gps?.num_satellites === "number" ? t.gps.num_satellites : null,
        receivedAt: Date.now(),
      });
    });
    return () => {
      socket.emit("unsubscribe", droneId);
      socket.disconnect();
      setConnected(false);
    };
  }, [droneId]);

  // Re-render once a second so "stale" is noticed without new samples.
  useEffect(() => {
    if (!drone) return;
    const timer = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [drone]);

  const stale = drone ? Date.now() - drone.receivedAt > LIVE_STALE_MS : true;
  return { drone, stale, connected };
}
