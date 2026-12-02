/**
 * Logs & OTA: diagnostics report every installed Quiver unit (and only those),
 * and remote log streaming is limited to Quiver units.
 */
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const suite = resolve("companion_scripts");

function python(body: string) {
  const root = mkdtempSync(join(tmpdir(), "quiver-ota-services-"));
  const config = join(root, "settings.conf");
  writeFileSync(config, "FC_IP=10.20.0.51\n");
  try {
    const result = spawnSync("python3", ["-c", `import sys, asyncio, json, types
sys.path.insert(0, ${JSON.stringify(suite)})
import logs_ota_service as ota
${body}`], { encoding: "utf8", timeout: 15000, env: { PATH: process.env.PATH ?? "", QUIVER_ENV_FILE: config } });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1) ?? "null");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("Logs & OTA companion service lists", () => {
  it("reports the state of each installed Quiver unit and omits units that are not installed", () => {
    const out = python(`
installed = {"quiver-hub-client": "active", "mavlink-router": "active", "mission-planner": "failed",
             "telemetry-forwarder": "activating", "logs-ota": "active"}
calls = []
def fake_run(argv, **kwargs):
    calls.append(argv[:3])
    unit = argv[2].removesuffix(".service")
    out = ("LoadState=loaded\\nActiveState=" + installed[unit]) if unit in installed else "LoadState=not-found\\nActiveState=inactive"
    return types.SimpleNamespace(stdout=out + "\\n", returncode=0)
ota.subprocess.run = fake_run
diag = ota.DiagnosticsCollector().collect()
print(json.dumps({"services": diag["services"], "queried": sorted({c[2] for c in calls if c[:2] == ["systemctl", "show"]})}))
`);
    expect(out.services).toEqual({
      "quiver-hub-client": "active", "mavlink-router": "active", "telemetry-forwarder": "activating",
      "logs-ota": "active", "mission-planner": "failed",
    });
    for (const unit of ["hublink", "go2rtc", "siyi-camera", "camera-stream", "mission-planner", "mavlink-router"]) {
      expect(out.queried).toContain(`${unit}.service`);
    }
  });

  it("streams journals of Quiver units only (with or without .service), never an arbitrary unit", () => {
    const out = python(`
started = []
async def fake_exec(*argv, **kwargs):
    started.append(list(argv))
    raise RuntimeError("stop after spawn")      # the argv is what matters here
ota.asyncio.create_subprocess_exec = fake_exec
streamer = ota.RemoteLogStreamer(sio_client=None, drone_id="d")
async def main():
    for service in ("mission-planner", "mavlink-router.service", "ssh", "../etc", "", "systemd-journald"):
        try:
            await streamer.start_stream(service, 10)
        except Exception:
            pass
asyncio.run(main())
print(json.dumps({"units": [a[a.index("-u") + 1] for a in started]}))
`);
    expect(out.units).toEqual(["mission-planner", "mavlink-router"]);
  });
});
