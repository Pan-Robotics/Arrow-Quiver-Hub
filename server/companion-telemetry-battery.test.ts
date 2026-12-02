/**
 * Telemetry forwarder: an FC with several battery monitors streams every
 * instance; only FC_BATTERY_ID may reach battery_fc (otherwise the Hub's
 * gauge jumps between, e.g., an ESC monitor's fixed 100% and the real BMS).
 */
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";

const companionDirectory = path.resolve(import.meta.dirname, "..", "companion_scripts");

function run(fcBatteryId: string) {
  const result = spawnSync("python3", ["-c", `
import asyncio, json, types
import telemetry_forwarder as tf

NS = types.SimpleNamespace
samples = [NS(id=0, voltage_v=52.75, remaining_percent=100.0), NS(id=1, voltage_v=53.22, remaining_percent=61.0)] * 3

class Telemetry:
    async def battery(self):
        for sample in samples:
            yield sample

async def main():
    forwarder = tf.TelemetryForwarder(web_server_url="http://127.0.0.1:9", api_key="k", drone_id="d")
    seen = []
    original = forwarder._record_fc_sample
    def record():
        seen.append(forwarder.telemetry_data["battery_fc"]["remaining_percent"]); original()
    forwarder._record_fc_sample = record
    await forwarder.collect_battery_fc(NS(telemetry=Telemetry()))
    print(json.dumps({"reported": seen, "final": forwarder.telemetry_data["battery_fc"]["voltage_v"]}))
asyncio.run(main())
`], {
    cwd: companionDirectory,
    encoding: "utf8",
    timeout: 20_000,
    env: { ...process.env, FC_BATTERY_ID: fcBatteryId, QUIVER_ENV_FILE: path.join(companionDirectory, "companion-config.example") },
  });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1) ?? "null");
}

describe("telemetry_forwarder.py FC battery instance", () => {
  it("reports only the configured instance, never alternating", () => {
    expect(run("1")).toEqual({ reported: [61, 61, 61], final: 53.22 });
  });

  it("defaults to ArduPilot's primary battery (id 0)", () => {
    expect(run("")).toEqual({ reported: [100, 100, 100], final: 52.75 });
  });
});
