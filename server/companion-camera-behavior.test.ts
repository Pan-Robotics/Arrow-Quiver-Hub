import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const suite = resolve("companion_scripts");

function runPython(source: string) {
  const result = spawnSync("python3", ["-c", source], {
    cwd: suite,
    encoding: "utf8",
    timeout: 15_000,
    env: {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: "1",
    },
  });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

describe("companion camera runtime behavior", () => {
  it("normalizes endpoint and Hub URLs and builds current direct Funnel argv", () => {
    const output = runPython(`
import json
import camera_stream_service as stream

calls = []
class Result:
    returncode = 0
    stderr = ""
def fake_run(argv, **kwargs):
    calls.append(argv)
    return Result()
stream.subprocess.run = fake_run

url, host, port = stream.normalize_go2rtc_api_url("http://[::1]:2999")
print(json.dumps({
    "endpoint": [url, host, port],
    "hub": [
        stream.normalize_hub_rest_url("wss://hub.example/ws"),
        stream.normalize_hub_rest_url("https://hub.example/news"),
        stream.normalize_hub_rest_url("https://hub.example/socket.io/"),
    ],
    "funnel_ok": stream.setup_tailscale_funnel(2999, 8443),
    "funnel_bad": stream.setup_tailscale_funnel(2999, 22),
    "argv": calls,
}))
`);

    expect(output.endpoint).toEqual(["http://[::1]:2999", "::1", 2999]);
    expect(output.hub).toEqual([
      "https://hub.example",
      "https://hub.example/news",
      "https://hub.example/socket.io",
    ]);
    expect(output.funnel_ok).toBe(true);
    expect(output.funnel_bad).toBe(false);
    expect(output.argv).toEqual([[
      "tailscale",
      "funnel",
      "--bg",
      "--https=8443",
      "http://127.0.0.1:2999",
    ]]);
  });

  it("derives a URL-only go2rtc override and does not restart an external service", () => {
    const output = runPython(`
import asyncio
import json
import camera_stream_service as stream

service = stream.WebRTCStreamingService(
    go2rtc_api="http://127.0.0.1:2999",
    skip_funnel_setup=True,
)
service.go2rtc_external = True
starts = []
checks = []
def unexpected_start():
    starts.append("start")
    return True
def health():
    checks.append("health")
    if len(checks) >= 3:
        service.stop()
    return True
service._start_go2rtc = unexpected_start
service._check_stream_health = health
service._detect_webrtc_url = lambda: "http://public.invalid/api/webrtc?src=camera"
service._register_stream_with_hub = lambda url: None
service._unregister_stream_from_hub = lambda: None
service._stop_go2rtc = lambda: starts.append("stop")
asyncio.run(service.run())
print(json.dumps({
    "api": service.go2rtc_api,
    "host": service.api_host,
    "port": service.api_port,
    "starts": starts,
    "checks": len(checks),
    "status": service.get_status(),
}))
`);

    expect(output.api).toBe("http://127.0.0.1:2999");
    expect(output.host).toBe("127.0.0.1");
    expect(output.port).toBe(2999);
    // No local start/restart attempt is made. Cleanup invokes the service's
    // no-op external stop seam exactly once in this stubbed test.
    expect(output.starts).toEqual(["stop"]);
    expect(output.checks).toBe(3);
    expect((output.status as Record<string, unknown>).go2rtc_external).toBe(true);
    expect((output.status as Record<string, unknown>).go2rtc_running).toBe(true);
  });

  it("adapts the current UI command envelope and rejects malformed params before control", () => {
    const output = runPython(`
import asyncio
import json
from siyi_camera_controller import CameraWebSocketBridge, CameraStatus, GimbalAttitude

class Camera:
    def __init__(self):
        self.calls = []
    async def rotate_gimbal(self, yaw, pitch): self.calls.append(("rotate", yaw, pitch)); return True
    async def set_gimbal_angles(self, yaw, pitch): self.calls.append(("angles", yaw, pitch)); return GimbalAttitude(yaw, pitch, 0, 0, 0, 0)
    async def center_gimbal(self): self.calls.append(("center",)); return True
    async def nadir_gimbal(self): self.calls.append(("nadir",)); return True
    async def zoom(self, direction): self.calls.append(("zoom", direction)); return 2.0
    async def set_zoom(self, level): self.calls.append(("set_zoom", level)); return True
    async def capture_photo(self): self.calls.append(("photo",)); return True
    async def start_recording(self): self.calls.append(("record",)); return True
    async def stop_recording(self): self.calls.append(("stop_record",)); return True
    async def auto_focus(self, x, y): self.calls.append(("focus", x, y)); return True
    async def get_gimbal_attitude(self): return None
    async def get_camera_status(self): return CameraStatus(False, False, True)

async def main():
    bridge = CameraWebSocketBridge("https://hub.invalid", "drone-1", "key")
    bridge.camera = Camera()
    bridge.fc_gimbal = None  # GIMBAL_CONTROL=sdk: pointing goes straight to the camera
    commands = [
        {"droneId": "drone-1", "command": {"type": "rotate", "yawSpeed": 50, "pitchSpeed": -20}},
        {"droneId": "drone-1", "command": {"type": "setAngles", "yaw": 1.5, "pitch": -2}},
        {"droneId": "drone-1", "command": {"type": "center"}},
        {"droneId": "drone-1", "command": {"type": "nadir"}},
        {"droneId": "drone-1", "command": {"type": "zoom", "level": 4.1}},
        {"droneId": "drone-1", "command": {"type": "photo"}},
        {"droneId": "drone-1", "command": {"type": "recordToggle"}},
    ]
    results = [await bridge.handle_command(command) for command in commands]
    invalid = await bridge.handle_command({"command": {"type": "rotate", "yawSpeed": "fast", "pitchSpeed": 0}})
    print(json.dumps({"results": results, "invalid": invalid, "calls": bridge.camera.calls}))
asyncio.run(main())
`);

    expect((output.results as Array<Record<string, unknown>>).every(result => result.success === true)).toBe(true);
    expect(output.calls).toEqual([
      ["rotate", 50, -20],
      ["angles", 1.5, -2],
      ["center"],
      ["nadir"],
      ["set_zoom", 4.1],
      ["photo"],
      ["record"],
    ]);
    expect(output.invalid).toMatchObject({ success: false, error: "invalid_params" });
  });

  it("uses documented status offsets, decimal tenths, transmission failure, framed CRC validation, and zero-velocity cleanup", () => {
    const output = runPython(`
import asyncio
import json
from siyi_camera_controller import SIYICameraController, CmdId

class Probe(SIYICameraController):
    def __init__(self):
        super().__init__()
        self.sent = []
    async def _send_command(self, cmd_id, data=b"", expect_response=True, timeout=2.0):
        self.sent.append((int(cmd_id), list(data), expect_response))
        if cmd_id == CmdId.CAMERA_INFO:
            return bytes([0, 1, 0, 2])
        if cmd_id == CmdId.ABSOLUTE_ZOOM:
            return b"ok"
        return None

class StopProbe(SIYICameraController):
    def __init__(self):
        super().__init__()
        self.connected = True
        self.calls = []
    async def rotate_gimbal(self, yaw, pitch):
        self.calls.append((yaw, pitch))
        return True

async def main():
    probe = Probe()
    status = await probe.get_camera_status()
    zoom = await probe.set_zoom(4.1)
    photo = await probe.capture_photo()
    record = await probe.start_recording()

    frame_source = SIYICameraController()
    valid = frame_source._build_frame(CmdId.GIMBAL_ROTATION, b"\\x01")
    broken = valid[:-1] + bytes([valid[-1] ^ 0xFF])
    parser = SIYICameraController()
    parser._receive_buffer.extend(valid[:4])
    partial = parser._take_next_frame()
    parser._receive_buffer.extend(valid[4:] + broken)
    extracted = parser._take_next_frame()
    parsed = parser._parse_response(extracted)
    broken_frame = parser._take_next_frame()
    try:
        parser._parse_response(broken_frame)
        crc_rejected = False
    except ValueError:
        crc_rejected = True

    stopper = StopProbe()
    await stopper.disconnect(stop_motion=True)
    print(json.dumps({
        "status": status.__dict__ if status else None,
        "zoom": zoom,
        "photo": photo,
        "record": record,
        "sent": probe.sent,
        "partial": partial is None,
        "parsed": [int(parsed[0]), list(parsed[1])],
        "crc_rejected": crc_rejected,
        "stop_calls": stopper.calls,
        "disconnected": not stopper.connected and stopper.socket is None,
    }))
asyncio.run(main())
`);

    expect(output.status).toEqual({ hdr_enabled: true, recording: false, tf_card_present: false });
    expect(output.zoom).toBe(true);
    expect(output.photo).toBe(false);
    expect(output.record).toBe(false);
    expect(output.sent).toContainEqual([15, [4, 1], true]);
    expect(output.partial).toBe(true);
    expect(output.parsed).toEqual([7, [1]]);
    expect(output.crc_rejected).toBe(true);
    expect(output.stop_calls).toEqual([[0, 0]]);
    expect(output.disconnected).toBe(true);
  });

  it("supervises the camera link independently of the Hub: heartbeats, and reconnects after the camera drops it", () => {
    const output = runPython(`
import asyncio, json
from siyi_camera_controller import CameraWebSocketBridge

class FakeCamera:
    def __init__(self):
        self.connected, self.events = False, []
    async def connect(self):
        self.events.append("connect"); self.connected = True; return True
    async def send_heartbeat(self):
        self.events.append("heartbeat")
        if self.events.count("heartbeat") == 2:   # the camera closes the TCP link
            self.connected = False
        return True

async def main():
    bridge = CameraWebSocketBridge("http://127.0.0.1:1", "drone", "key")
    bridge.camera = FakeCamera()
    bridge.running = True
    task = asyncio.create_task(bridge._camera_supervisor(interval=0.01, retry_after=0.05))
    await asyncio.sleep(0.4)
    bridge.running = False
    task.cancel()
    try: await task
    except asyncio.CancelledError: pass
    events = bridge.camera.events
    print(json.dumps({"connects": events.count("connect"), "first": events[:3],
                      "heartbeats_after_reconnect": events[events.index("connect", 1):].count("heartbeat")}))
asyncio.run(main())
`);
    expect(output.first).toEqual(["connect", "heartbeat", "heartbeat"]);
    expect(output.connects).toBe(2);
    expect(output.heartbeats_after_reconnect as number).toBeGreaterThan(0);
  });

  it("accepts the camera's reply for the awaited command whatever its sequence number, skipping other commands", () => {
    const output = runPython(`
import asyncio, json, struct
from siyi_camera_controller import SIYICameraController, crc16_ccitt

def reply(cmd, seq, payload=b"\\x01\\x02"):
    body = b"\\x55\\x66\\x02" + struct.pack("<H", len(payload)) + struct.pack("<H", seq) + bytes([cmd]) + payload
    return body + struct.pack("<H", crc16_ccitt(body))

async def main():
    camera = SIYICameraController()
    camera.socket = object()
    # an unrelated reply first, then the awaited command with the camera's own counter (5, not 0)
    camera._receive_buffer.extend(reply(0x0A, 4, b"\\x09") + reply(0x0D, 5))
    payload = await asyncio.wait_for(camera._receive_response(0x0D, 0), 1)
    print(json.dumps({"payload": payload.hex()}))
asyncio.run(main())
`);
    expect(output).toEqual({ payload: "0102" });
  });

  it("talks UDP by default: confirms the camera on connect, skips the TCP heartbeat, reconnects after repeated silence", () => {
    const output = runPython(`
import asyncio, json, socket, struct
from siyi_camera_controller import SIYICameraController, crc16_ccitt

def reply(cmd, seq, payload=b"\\x01\\x02\\x03\\x04"):
    body = b"\\x55\\x66\\x02" + struct.pack("<H", len(payload)) + struct.pack("<H", seq) + bytes([cmd]) + payload
    return body + struct.pack("<H", crc16_ccitt(body))

import threading
async def main():
    fake = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); fake.bind(("127.0.0.1", 0)); fake.settimeout(0.2)
    answering = {"on": True, "seen": [], "stop": False}
    def fake_camera():
        while not answering["stop"]:
            try: data, addr = fake.recvfrom(512)
            except socket.timeout: continue
            answering["seen"].append(data[7])
            answering.setdefault("ctrl", []).append(data[2])
            if answering["on"] and data[2] == 0x01:   # like the A8 mini: only CTRL 0x01 requests are answered
                fake.sendto(reply(data[7], 40 + len(answering["seen"])), addr)
    threading.Thread(target=fake_camera, daemon=True).start()

    camera = SIYICameraController("127.0.0.1", fake.getsockname()[1])
    connected = await camera.connect()
    heartbeat_sent = await camera.send_heartbeat()
    attitude = await camera._send_command(0x0D, timeout=0.5)
    answering["on"] = False
    for _ in range(3):
        await camera._send_command(0x0D, timeout=0.1)
    answering["stop"] = True
    print(json.dumps({
        "transport": camera.transport, "connected": connected, "heartbeat_ok": heartbeat_sent,
        "requests": answering["seen"][:2], "attitude": attitude.hex() if attitude else None,
        "dropped_after_silence": not camera.connected,
        "request_ctrl": sorted(set(answering["ctrl"])),
    }))
asyncio.run(main())
`);
    expect(output).toEqual({
      transport: "udp", connected: true, heartbeat_ok: true,
      requests: [1, 13], // firmware-version probe on connect (no heartbeat frame), then the attitude request
      attitude: "01020304", dropped_after_silence: true,
      request_ctrl: [1],
    });
  });

  it("points the gimbal through the FC's mount manager when the FC owns it (GIMBAL_CONTROL=fc)", () => {
    const output = runPython(`
import asyncio, json, math, socket, struct, threading
import fc_tool
from siyi_camera_controller import CameraWebSocketBridge, FcGimbal

router = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); router.bind(("127.0.0.1", 0)); router.settimeout(0.2)
seen, state = [], {"stop": False, "deny": False}
def fake_fc():
    while not state["stop"]:
        try: data, addr = router.recvfrom(512)
        except socket.timeout: continue
        for msgid, payload in fc_tool.split_frames(data):
            payload = payload.ljust(33, b"\\x00")
            p = struct.unpack("<7f", payload[:28]); command = struct.unpack("<H", payload[28:30])[0]
            seen.append({"sysid": data[5], "command": command,
                         "pitch": None if math.isnan(p[0]) else p[0], "yaw": None if math.isnan(p[1]) else p[1],
                         "pitch_rate": None if math.isnan(p[2]) else p[2], "yaw_rate": None if math.isnan(p[3]) else p[3]})
            result = 2 if state["deny"] else 0
            ack = bytes([0xFD, 3, 0, 0, 0, 1, 1, 77, 0, 0]) + struct.pack("<HB", command, result) + b"\\x00\\x00"
            router.sendto(ack, addr)
threading.Thread(target=fake_fc, daemon=True).start()

async def main():
    bridge = CameraWebSocketBridge("http://127.0.0.1:1", "drone", "key")
    bridge.fc_gimbal = FcGimbal(router=router.getsockname(), sysid=251, max_rate_dps=90)
    results = []
    for command in ({"type": "setAngles", "yaw": 10, "pitch": -45}, {"type": "rotate", "yawSpeed": 50, "pitchSpeed": -20},
                    {"type": "center"}, {"type": "nadir"}):
        results.append(await bridge.handle_command({"command": command}))
    state["deny"] = True
    denied = await bridge.handle_command({"command": {"type": "center"}})
    state["stop"] = True
    print(json.dumps({"results": [[r["action"], r["success"], r.get("via")] for r in results],
                      "seen": seen[:4], "denied": [denied["success"], denied.get("message")]}))
asyncio.run(main())
`);
    expect(output.results).toEqual([
      ["set_angles", true, "flight_controller"], ["rotate", true, "flight_controller"],
      ["center", true, "flight_controller"], ["nadir", true, "flight_controller"],
    ]);
    expect(output.seen).toEqual([
      { sysid: 251, command: 1000, pitch: -45, yaw: 10, pitch_rate: null, yaw_rate: null },
      { sysid: 251, command: 1000, pitch: null, yaw: null, pitch_rate: -18, yaw_rate: 45 },
      { sysid: 251, command: 1000, pitch: 0, yaw: 0, pitch_rate: null, yaw_rate: null },
      { sysid: 251, command: 1000, pitch: -90, yaw: 0, pitch_rate: null, yaw_rate: null },
    ]);
    expect(output.denied).toEqual([false, "flight controller: denied"]);
  });

  it("parses a reply captured from an A8 mini, which uses CTRL 0x02, and still rejects other CTRL values", () => {
    const output = runPython(`
import json
from siyi_camera_controller import SIYICameraController
parser = SIYICameraController()
captured = bytes.fromhex("5566020800010001020300720404007" + "3b47e")  # firmware version reply, 2026-12-01
cmd, payload = parser._parse_response(captured)
bad = bytearray(captured); bad[2] = 0x07
try:
    parser._parse_response(bytes(bad)); rejected = False
except ValueError:
    rejected = True
print(json.dumps({"cmd": cmd, "payload": payload.hex(), "rejected": rejected}))
`);
    expect(output).toEqual({ cmd: 1, payload: "0203007204040073", rejected: true });
  });
});
