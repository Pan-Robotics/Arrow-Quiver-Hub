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

describe("telemetry_forwarder.py pack voltage (cells 11-14)", () => {
  it("sums BATTERY_STATUS voltages and voltages_ext, which MAVSDK leaves out", () => {
    const result = spawnSync("python3", ["-c", `
import asyncio, json, struct, types
import telemetry_forwarder as tf

def status(bid, cells, ext=(0, 0, 0, 0)):
    p = bytearray(struct.pack('<iih10HhBBBb', 0, 0, 0, *cells, 0, bid, 0, 0, 60))
    p += struct.pack('<iB4HBI', 0, 0, *ext, 0, 0)
    while p and p[-1] == 0:
        p.pop()                                   # MAVLink 2 trims trailing zeros
    return b'\\xFD' + bytes([len(p), 0, 0, 0, 1, 1, 147, 0, 0]) + bytes(p) + b'\\x00\\x00'

fourteen = status(0, [3720] * 10, [3720] * 4)    # 14S, the Houston pack
pack_total = status(1, [52100] + [0xFFFF] * 9)   # no cell data: total in the first entry
print(json.dumps([tf.battery_status_pack_voltage(tf.mavlink_frames(f)[0][1]) for f in (fourteen, pack_total)]))
print(json.dumps([tf.router_udp_address('udpout://127.0.0.1:14550'), tf.router_udp_address('tcp://192.168.144.51:5760')]))

NS = types.SimpleNamespace
class Telemetry:
    async def battery(self):
        yield NS(id=0, voltage_v=37.2, remaining_percent=60.0)

async def main():
    behind_router = tf.TelemetryForwarder(web_server_url='http://127.0.0.1:9', api_key='k', drone_id='d', mavlink_url='udpout://127.0.0.1:14550')
    behind_router.battery_status.feed(fourteen)
    await behind_router.collect_battery_fc(NS(telemetry=Telemetry()))
    direct = tf.TelemetryForwarder(web_server_url='http://127.0.0.1:9', api_key='k', drone_id='d', mavlink_url='tcp://192.168.144.51:5760')
    await direct.collect_battery_fc(NS(telemetry=Telemetry()))
    print(json.dumps([behind_router.telemetry_data['battery_fc']['voltage_v'], direct.battery_status, direct.telemetry_data['battery_fc']['voltage_v']]))
asyncio.run(main())
`], {
      cwd: companionDirectory,
      encoding: "utf8",
      timeout: 20_000,
      env: { ...process.env, QUIVER_ENV_FILE: path.join(companionDirectory, "companion-config.example") },
    });
    expect(result.status, result.stderr).toBe(0);
    const lines = result.stdout.trim().split(/\r?\n/);
    expect(lines.slice(-3)).toEqual([
      "[[0, 52.08], [1, 52.1]]",
      '[["127.0.0.1", 14550], null]',
      "[52.08, null, 37.2]",
    ]);
  });
});
