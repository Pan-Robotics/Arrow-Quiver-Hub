/**
 * Companion Mission Planner service (companion_scripts/mission_planner.py),
 * exercised against stub MAVSDK / Hub objects: no FC, sockets or HTTP.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const companionDirectory = path.join(repositoryRoot, "companion_scripts");
const servicePath = path.join(companionDirectory, "mission_planner.py");
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function writeStub(root: string, relativePath: string, content: string) {
  const destination = path.join(root, relativePath);
  mkdirSync(path.dirname(destination), { recursive: true });
  writeFileSync(destination, content, "utf8");
}

function createStubs() {
  const root = mkdtempSync(path.join(tmpdir(), "quiver-mission-stubs-"));
  temporaryDirectories.push(root);
  writeStub(root, "companion_config.py", "import os\n\ndef load_environment():\n    return dict(os.environ)\n\ndef validate_configuration(values, require_identity=True):\n    pass\n");
  writeStub(root, "installer_support.py", "def sdk_preflight():\n    pass\n");
  writeStub(root, "aiohttp/__init__.py", "class ClientTimeout:\n    def __init__(self, total=None): pass\n");
  writeStub(root, "mavsdk/__init__.py", "class System:\n    def __init__(self, **kwargs):\n        self.kwargs = kwargs\n");
  writeStub(
    root,
    "mavsdk/mission_raw.py",
    `class MissionItem:
    def __init__(self, seq, frame, command, current, autocontinue, param1, param2, param3, param4, x, y, z, mission_type):
        self.seq, self.frame, self.command, self.current, self.autocontinue = seq, frame, command, current, autocontinue
        self.param1, self.param2, self.param3, self.param4 = param1, param2, param3, param4
        self.x, self.y, self.z, self.mission_type = x, y, z, mission_type
`
  );
  return root;
}

/** Fakes for the FC and the Hub, plus a loader for the service module. */
const PRELUDE = `
import asyncio, importlib.util, json, os
spec = importlib.util.spec_from_file_location('mission_planner', os.environ['SERVICE_PATH'])
mp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mp)

def item(command, x=0, y=0, z=0.0, frame=3, p1=0.0):
    return {'command': command, 'frame': frame, 'param1': p1, 'param2': 0, 'param3': 0, 'param4': 0, 'x': x, 'y': y, 'z': z, 'autocontinue': 1}

MISSION = [item(16, 297600000, -953700000, 0, frame=0), item(22, z=30), item(16, 297605000, -953700000, 30, p1=2), item(20, frame=2)]
FENCE = [item(5003, 297600000, -953700000, frame=0, p1=500)]
RALLY = [item(5100, 297601000, -953701000, 25)]

class State:
    def __init__(self, ok): self.is_connected = ok

class Core:
    def __init__(self): self.connected = True
    async def connection_state(self):
        yield State(self.connected)
        while not self.connected:
            await asyncio.sleep(10)

class Raw:
    def __init__(self):
        self.calls, self.stores, self.download_override, self.upload_delay = [], {0: [], 1: [], 2: []}, None, 0
    async def _store(self, name, kind, items):
        self.calls.append((name, [(i.seq, i.current, i.mission_type, i.command) for i in items]))
        await asyncio.sleep(self.upload_delay)
        self.stores[kind] = items
    async def upload_mission(self, items): await self._store('upload_mission', 0, items)
    async def upload_geofence(self, items):
        if getattr(self, 'mavlink1', False):  # MAVSDK on a MAVLink 1 link
            raise RuntimeError("UNSUPPORTED: 'Unsupported'; origin: upload_geofence()")
        await self._store('upload_geofence', 1, items)
    async def upload_rally_points(self, items): await self._store('upload_rally_points', 2, items)
    async def download_mission(self):
        return self.download_override if self.download_override is not None else self.stores[0]
    async def start_mission(self): self.calls.append(('start_mission',))
    async def pause_mission(self): raise RuntimeError('not supported')
    async def cancel_mission_upload(self): self.calls.append(('cancel_mission_upload',))

class Action:
    def __init__(self): self.calls = []
    async def arm(self): self.calls.append('arm')
    async def hold(self): self.calls.append('hold')
    async def return_to_launch(self): self.calls.append('rtl')

class Telemetry:
    def __init__(self): self.is_armed = True
    async def armed(self):
        yield self.is_armed

class Drone:
    def __init__(self):
        self.core, self.mission_raw, self.action, self.telemetry = Core(), Raw(), Action(), Telemetry()

class Hub:
    def __init__(self, jobs=()):
        self.jobs, self.acked, self.completed, self.ack_ok = list(jobs), [], [], True
    async def pending_jobs(self): return [j for j in self.jobs if j['id'] not in self.acked]
    async def acknowledge(self, job_id, locked_by):
        if self.ack_ok: self.acked.append(job_id)
        return self.ack_ok
    async def complete(self, job_id, success, error):
        self.completed.append({'id': job_id, 'success': success, 'error': error})
        return True
    async def close(self): pass

def job(job_id, kind, payload=None, timeout=30):
    return {'id': job_id, 'type': kind, 'payload': payload or {}, 'timeoutSeconds': timeout}

def service(jobs=()):
    drone, hub = Drone(), Hub(jobs)
    return mp.MissionPlannerService(hub, 'udp://:14541', 0.5, drone=drone), drone, hub
`;

function runPython(code: string, env: Record<string, string> = {}) {
  const stubs = createStubs();
  return spawnSync("python3", ["-c", PRELUDE + code], {
    cwd: stubs,
    encoding: "utf8",
    timeout: 20_000,
    env: {
      ...process.env,
      ...env,
      SERVICE_PATH: servicePath,
      PYTHONPATH: `${stubs}${path.delimiter}${process.env.PYTHONPATH ?? ""}`,
    },
  });
}

function lastJson(stdout: string) {
  return JSON.parse(stdout.trim().split("\n").at(-1) ?? "null");
}

describe("mission_planner.py item validation", () => {
  it("accepts Hub-compiled items and refuses anything outside each store's command set or bounds", () => {
    const result = runPython(`
out = {'ok': len(mp.validate_items(MISSION, 'mission'))}
cases = {
  'fence_cmd_in_mission': (FENCE, 'mission'),
  'mission_cmd_in_rally': (MISSION, 'rally'),
  'servo': ([item(183)], 'mission'),
  'bool_cmd': ([dict(item(16), command=True)], 'mission'),
  'float_x': ([dict(item(16), x=1.5)], 'mission'),
  'lat_range': ([dict(item(16), x=950000000)], 'mission'),
  'nan_z': ([dict(item(16), z=float('nan'))], 'mission'),
  'not_list': ({}, 'mission'),
  'too_many': ([item(5100)] * 21, 'rally'),
}
for name, (items, store) in cases.items():
    try:
        mp.validate_items(items, store); out[name] = 'accepted'
    except ValueError as e:
        out[name] = 'refused'
print(json.dumps(out))
`);
    expect(result.status, result.stderr).toBe(0);
    const out = lastJson(result.stdout);
    expect(out.ok).toBe(4);
    for (const [name, verdict] of Object.entries(out)) if (name !== "ok") expect(verdict, name).toBe("refused");
  });

  it("compares the FC mission ignoring ArduPilot's home slot", () => {
    const result = runPython(`
items = mp.to_mavsdk_items(mp.validate_items(MISSION, 'mission'), 0)
home_moved = mp.to_mavsdk_items([dict(MISSION[0], x=1, y=2)] + MISSION[1:], 0)
alt_changed = mp.to_mavsdk_items(MISSION[:2] + [dict(MISSION[2], z=31.0)] + MISSION[3:], 0)
print(json.dumps({
  'same': mp.compare_mission(MISSION, items),
  'home': mp.compare_mission(MISSION, home_moved),
  'short': mp.compare_mission(MISSION, items[:3]),
  'alt': mp.compare_mission(MISSION, alt_changed),
  'seq': [(i.seq, i.current, i.mission_type) for i in items],
}))
`);
    expect(result.status, result.stderr).toBe(0);
    const out = lastJson(result.stdout);
    expect(out.same).toBeNull();
    expect(out.home).toBeNull();
    expect(out.short).toMatch(/holds 3 mission items, expected 4/);
    expect(out.alt).toMatch(/item 2 altitude/);
    expect(out.seq).toEqual([[0, 1, 0], [1, 0, 0], [2, 0, 0], [3, 0, 0]]);
  });
});

describe("mission_planner.py FC refusal reasons", () => {
  it("appends the FC's recent status texts to a refused flight action, but not to an upload", () => {
    const result = runPython(`
import time
async def main():
    svc, drone, hub = service()
    async def refuse(): raise RuntimeError("FAILED: 'Failed'; origin: arm()")
    drone.action.arm = refuse
    mp.STATUS_TEXT_GRACE = 0
    now = time.monotonic()
    svc._status_texts.extend([(now - 60, 'PreArm: stale message'), (now, 'PreArm: GPS 1: Bad fix'),
                              (now, 'PreArm: Fence requires position'), (now, 'PreArm: GPS 1: Bad fix')])
    await svc.run_job(job(1, 'arm_vehicle'))
    await svc.run_job(job(2, 'upload_mission', {'mission': [item(183)]}))
    print(json.dumps(hub.completed))
asyncio.run(main())
`);
    expect(result.status, result.stderr).toBe(0);
    const [arm, upload] = lastJson(result.stdout);
    expect(arm.success).toBe(false);
    expect(arm.error).toBe("RuntimeError: FAILED: 'Failed'; origin: arm() | FC: PreArm: GPS 1: Bad fix; PreArm: Fence requires position");
    expect(upload.error).not.toContain("FC:");
  });
});

describe("mission_planner.py job handlers", () => {
  it("uploads to the three FC stores, verifies the read-back, and leaves empty stores untouched", () => {
    const result = runPython(`
async def main():
    svc, drone, hub = service()
    ok = await svc.handle_upload(job(1, 'upload_mission', {'mission': MISSION, 'fence': FENCE, 'rally': RALLY}))
    calls = list(drone.mission_raw.calls)
    drone.mission_raw.calls.clear()
    only_mission = await svc.handle_upload(job(2, 'upload_mission', {'mission': MISSION, 'fence': [], 'rally': []}))
    second = [c[0] for c in drone.mission_raw.calls]
    drone.mission_raw.download_override = drone.mission_raw.stores[0][:2]
    partial = await svc.handle_upload(job(3, 'upload_mission', {'mission': MISSION}))
    refused = await svc.handle_upload(job(4, 'upload_mission', {'mission': [item(183)]}))
    # A MAVLink 1 FC link: the fence is refused before the mission store is touched.
    drone.mission_raw.download_override = None
    drone.mission_raw.mavlink1 = True
    drone.mission_raw.calls.clear()
    before = list(drone.mission_raw.stores[0])
    v1 = await svc.handle_upload(job(5, 'upload_mission', {'mission': MISSION, 'fence': FENCE}))
    v1_untouched = drone.mission_raw.stores[0] == before and not drone.mission_raw.calls
    print(json.dumps({'ok': ok, 'calls': calls, 'second': second, 'only_mission': only_mission,
                      'partial': partial, 'refused': refused, 'v1': v1, 'v1_untouched': v1_untouched}))
asyncio.run(main())
`);
    expect(result.status, result.stderr).toBe(0);
    const out = lastJson(result.stdout);
    expect(out.ok).toEqual([true, null]);
    expect(out.calls).toEqual([
      ["upload_geofence", [[0, 0, 1, 5003]]],
      ["upload_rally_points", [[0, 0, 2, 5100]]],
      ["upload_mission", [[0, 1, 0, 16], [1, 0, 0, 22], [2, 0, 0, 16], [3, 0, 0, 20]]],
    ]);
    expect(out.v1[0]).toBe(false);
    expect(out.v1[1]).toMatch(/cannot carry the fence.*MAVLink 2.*mission was not changed/);
    expect(out.v1_untouched).toBe(true);
    expect(out.only_mission).toEqual([true, null]);
    expect(out.second.filter((c: string) => c.startsWith("upload"))).toEqual(["upload_mission"]);
    expect(out.partial[0]).toBe(false);
    expect(out.partial[1]).toMatch(/Upload not confirmed/);
    expect(out.refused[1]).toMatch(/Refused the plan/);
  });

  it("starts only an armed vehicle holding the expected plan", () => {
    const result = runPython(`
async def main():
    svc, drone, hub = service()
    await svc.handle_upload(job(1, 'upload_mission', {'mission': MISSION}))
    drone.telemetry.is_armed = False
    disarmed = await svc.handle_start(job(2, 'start_mission', {'expectedMission': MISSION}))
    drone.telemetry.is_armed = True
    other = MISSION[:2] + [dict(MISSION[2], x=MISSION[2]['x'] + 500)] + MISSION[3:]
    wrong = await svc.handle_start(job(3, 'start_mission', {'expectedMission': other}))
    started = await svc.handle_start(job(4, 'start_mission', {'expectedMission': MISSION}))
    print(json.dumps({'disarmed': disarmed, 'wrong': wrong, 'started': started, 'calls': [c[0] for c in drone.mission_raw.calls]}))
asyncio.run(main())
`);
    expect(result.status, result.stderr).toBe(0);
    const out = lastJson(result.stdout);
    expect(out.disarmed[1]).toMatch(/not armed/);
    expect(out.wrong[1]).toMatch(/not this plan/);
    expect(out.started).toEqual([true, null]);
    expect(out.calls.filter((c: string) => c === "start_mission")).toHaveLength(1);
  });

  it("falls back to hold for pause, and fails fast without an FC heartbeat", () => {
    const result = runPython(`
mp.FC_CHECK_TIMEOUT = 0.2
async def main():
    svc, drone, hub = service()
    paused = await svc.handle_pause(job(1, 'pause_mission'))
    drone.core.connected = False
    try:
        await svc.handle_arm(job(2, 'arm_vehicle'))
        no_fc = 'armed'
    except RuntimeError as e:
        no_fc = str(e)
    print(json.dumps({'paused': paused, 'actions': drone.action.calls, 'no_fc': no_fc}))
asyncio.run(main())
`);
    expect(result.status, result.stderr).toBe(0);
    const out = lastJson(result.stdout);
    expect(out.paused).toEqual([true, null]);
    expect(out.actions).toEqual(["hold"]);
    expect(out.no_fc).toMatch(/no heartbeat/);
  });
});

describe("mission_planner.py scheduling", () => {
  it("runs RTL immediately during a long upload, cancels the upload, and reports both", () => {
    const result = runPython(`
async def main():
    upload = job(1, 'upload_mission', {'mission': MISSION}, timeout=60)
    svc, drone, hub = service([upload])
    drone.mission_raw.upload_delay = 0.5
    await svc.poll_once()
    await asyncio.sleep(0.05)
    hub.jobs += [job(2, 'arm_vehicle'), job(3, 'rtl')]
    await svc.poll_once()   # rtl claimed although busy; arm is left pending
    await asyncio.sleep(0.05)
    rtl_done_early = any(c['id'] == 3 for c in hub.completed)
    await asyncio.gather(*list(svc._active.values()))
    print(json.dumps({'acked': hub.acked, 'rtl_done_early': rtl_done_early, 'actions': drone.action.calls,
                      'raw': [c[0] for c in drone.mission_raw.calls], 'completed': hub.completed}))
asyncio.run(main())
`);
    expect(result.status, result.stderr).toBe(0);
    const out = lastJson(result.stdout);
    expect(out.acked).toEqual([1, 3]);
    expect(out.rtl_done_early).toBe(true);
    expect(out.actions).toEqual(["rtl"]);
    expect(out.raw).toContain("cancel_mission_upload");
    expect(out.completed.find((c: any) => c.id === 3)).toMatchObject({ success: true });
    expect(out.completed.find((c: any) => c.id === 1)).toBeDefined();
  });

  it("skips jobs it cannot claim and reports a handler that overruns its time budget", () => {
    const result = runPython(`
async def main():
    svc, drone, hub = service([job(1, 'arm_vehicle'), job(2, 'some_other_service_job')])
    hub.ack_ok = False
    await svc.poll_once()
    unclaimed = list(svc._active)
    hub.ack_ok = True
    async def slow(_job):
        await asyncio.sleep(30)
    svc.handlers['arm_vehicle'] = slow
    await svc.run_job(job(5, 'arm_vehicle', timeout=1))
    print(json.dumps({'unclaimed': unclaimed, 'acked': hub.acked, 'completed': hub.completed}))
asyncio.run(main())
`);
    expect(result.status, result.stderr).toBe(0);
    const out = lastJson(result.stdout);
    expect(out.unclaimed).toEqual([]);
    expect(out.acked).toEqual([]);
    expect(out.completed).toEqual([{ id: 5, success: false, error: expect.stringMatching(/No result from the flight controller/) }]);
  });

  it("refuses to start with an invalid poll interval", () => {
    const result = runPython(`
import sys
code = mp.main(['--poll-interval', '0.1', '--hub-url', 'https://hub.example', '--drone-id', 'd', '--api-key', 'k'])
print(json.dumps({'code': code}))
`);
    expect(result.status, result.stderr).toBe(0);
    expect(lastJson(result.stdout).code).toBe(2);
    expect(result.stderr).toContain("MISSION_POLL_INTERVAL");
  });
});
