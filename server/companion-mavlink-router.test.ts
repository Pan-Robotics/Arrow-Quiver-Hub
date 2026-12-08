/**
 * Companion MAVLink router (companion_scripts/mavlink_router.py): framing,
 * configuration, and a real loopback run (fake FC over TCP, two UDP clients).
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const routerPath = path.join(repositoryRoot, "companion_scripts", "mavlink_router.py");
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function stubs() {
  const root = mkdtempSync(path.join(tmpdir(), "quiver-router-stubs-"));
  temporaryDirectories.push(root);
  writeFileSync(path.join(root, "companion_config.py"), "import os\n\ndef load_environment():\n    return dict(os.environ)\n", "utf8");
  return root;
}

const PRELUDE = `
import asyncio, importlib.util, os
spec = importlib.util.spec_from_file_location('mavlink_router', os.environ['ROUTER_PATH'])
mr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mr)

def v2(payload_len, signed=False, fill=0x11):
    return bytes([0xFD, payload_len, 0x01 if signed else 0x00, 0, 7, 1, 1, 0, 0, 0]) + bytes([fill]) * payload_len + b'\\xAA\\xBB' + (bytes(13) if signed else b'')

def v1(payload_len, fill=0x22):
    return bytes([0xFE, payload_len, 7, 1, 1, 0]) + bytes([fill]) * payload_len + b'\\xAA\\xBB'
`;

function runPython(code: string, env: Record<string, string> = {}, args: string[] = []) {
  const root = stubs();
  return spawnSync("python3", args.length ? [routerPath, ...args] : ["-c", PRELUDE + code], {
    encoding: "utf8",
    timeout: 30000,
    env: { ...process.env, ROUTER_PATH: routerPath, PYTHONPATH: root, ...env },
  });
}

describe("mavlink_router.py framing", () => {
  it("splits v1, v2 and signed v2 frames, across chunk boundaries, skipping leading noise", () => {
    const result = runPython(`
s = mr.FrameSplitter()
stream = b'\\x00\\x13' + v2(9) + v1(3) + v2(20, signed=True) + v2(0)
out = []
for i in range(0, len(stream), 5):
    out += s.feed(stream[i:i + 5])
print([len(f) for f in out], s.discarded, len(s.buffer))
print(out[0] == v2(9), out[2] == v2(20, signed=True))
`);
    expect(result.stderr).toBe("");
    const [lengths, same] = result.stdout.trim().split(/\r?\n/);
    expect(lengths).toBe("[21, 11, 45, 12] 2 0");
    expect(same).toBe("True True");
  });

  it("keeps an incomplete frame buffered until the rest arrives", () => {
    const result = runPython(`
s = mr.FrameSplitter()
f = v2(30)
print(len(s.feed(f[:20])), len(s.feed(f[20:])))
`);
    expect(result.stdout.trim()).toBe("0 1");
  });
});

describe("mavlink_router.py configuration", () => {
  it("parses tcp, tcpout and serial upstreams and rejects bad ones", () => {
    const result = runPython(`
print(mr.parse_upstream('tcp://192.0.2.5:5760'))  # lines split below on \\r?\\n (Windows CI too)
print(mr.parse_upstream('tcpout://fc.local:5761'))
print(mr.parse_upstream('serial:///dev/ttyAMA0:921600'))
for bad in ['', 'udp://:14550', 'tcp://nohost', 'serial:///dev/ttyAMA0:12345', 'serial://ttyAMA0:921600', '192.0.2.5:5760']:
    try:
        mr.parse_upstream(bad); print('accepted', bad)
    except ValueError:
        print('rejected')
`);
    const lines = result.stdout.trim().split(/\r?\n/);
    expect(lines[0]).toBe("{'kind': 'tcp', 'host': '192.0.2.5', 'port': 5760}");
    expect(lines[1]).toBe("{'kind': 'tcp', 'host': 'fc.local', 'port': 5761}");
    expect(lines[2]).toBe("{'kind': 'serial', 'device': '/dev/ttyAMA0', 'baud': 921600}");
    expect(lines.slice(3)).toEqual(Array(6).fill("rejected"));
  });

  it("--check passes with an FC link and fails without one or when pointed at itself", () => {
    const ok = runPython("", { MAVLINK_ROUTER_UPSTREAM: "tcp://192.0.2.5:5760" }, ["--check"]);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("CHECK PASS: MAVLink router ready (FC tcp 192.0.2.5:5760, clients on udp 127.0.0.1:14550, ground stations tcp auto:5760)");
    const off = runPython("", { MAVLINK_ROUTER_UPSTREAM: "tcp://192.0.2.5:5760", MAVLINK_ROUTER_TCP_SERVER: "off" }, ["--check"]);
    expect(off.stdout).toContain("ground stations off");
    const clash = runPython("", { MAVLINK_ROUTER_UPSTREAM: "tcp://192.0.2.5:5760", MAVLINK_ROUTER_TCP_SERVER: "192.0.2.5:5760" }, ["--check"]);
    expect(clash.status).toBe(2);
    expect(clash.stderr).toContain("the FC's own address");
    const missing = runPython("", { MAVLINK_ROUTER_UPSTREAM: "" }, ["--check"]);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain("MAVLINK_ROUTER_UPSTREAM is empty");
    const loop = runPython("", { MAVLINK_ROUTER_UPSTREAM: "tcp://127.0.0.1:14550" }, ["--check"]);
    expect(loop.status).toBe(2);
    expect(loop.stderr).toContain("points at the router itself");
  });

  it("forgets clients that fall silent", () => {
    const result = runPython(`
now = [0.0]
r = mr.Router({'kind': 'tcp', 'host': 'x', 'port': 1}, ('127.0.0.1', 0), client_timeout=15, clock=lambda: now[0])
r.from_client(b'hb', ('127.0.0.1', 1001))
now[0] = 10; r.from_client(b'hb', ('127.0.0.1', 1002))
now[0] = 20; r.prune()
print(sorted(p for _, p in r.clients), r.stats['dropped_no_fc'])
`);
    expect(result.stdout.trim()).toBe("[1002] 2");
  });
});

describe("mavlink_router.py targeted replies", () => {
  it("sends acks, mission and FTP replies only to the addressed system and broadcasts the rest", () => {
    const result = runPython(`
def frame(sysid, msgid, payload):
    return bytes([0xFD, len(payload), 0, 0, 0, sysid, 1, msgid & 0xFF, (msgid >> 8) & 0xFF, 0]) + bytes(payload) + b'\\x00\\x00'

class Udp:
    def __init__(self): self.sent = []
    def sendto(self, data, addr): self.sent.append((addr[1], data[7]))

r = mr.Router({'kind': 'tcp', 'host': 'x', 'port': 1}, ('127.0.0.1', 0))
r.udp = Udp()
heartbeat = lambda sysid: frame(sysid, 0, [0] * 9)
r.from_client(heartbeat(245), ('127.0.0.1', 1))   # telemetry
r.from_client(heartbeat(246), ('127.0.0.1', 2))   # logs-ota
r.from_client(heartbeat(247), ('127.0.0.1', 3))   # mission

ack_to_mission = frame(1, 77, [0x10, 0x02, 0, 0, 0, 0, 0, 0, 247, 190])
ack_untargeted = frame(1, 77, [0x10, 0x02, 0])          # trimmed: target 0 -> broadcast
mission_request = frame(1, 51, [3, 0, 247, 190, 0])
ftp_to_logs = frame(1, 110, [0, 246, 190] + [0] * 10)
ack_to_unknown = frame(1, 77, [0x10, 0x02, 0, 0, 0, 0, 0, 0, 255, 190])
attitude = frame(1, 30, [1] * 28)

def recipients(f):
    r.udp.sent.clear(); r.from_fc(f); return sorted(port for port, _ in r.udp.sent)

print(recipients(ack_to_mission), recipients(mission_request), recipients(ftp_to_logs))
print(recipients(ack_untargeted), recipients(ack_to_unknown), recipients(attitude))
print(r.client_sysids[('127.0.0.1', 3)], mr.target_system(ack_to_mission), mr.target_system(attitude))
`);
    expect(result.stderr).toBe("");
    expect(result.stdout.trim().split(/\r?\n/)).toEqual([
      "[3] [3] [2]",
      "[1, 2, 3] [1, 2, 3] [1, 2, 3]",
      "247 247 0",
    ]);
  });
});

describe("mavlink_router.py MAVLink 1 command acks", () => {
  it("returns an untargeted ack to the client that sent that command, and broadcasts one nobody awaits", () => {
    const result = runPython(`
def v1frame(sysid, msgid, payload):
    return bytes([0xFE, len(payload), 0, sysid, 190, msgid]) + bytes(payload) + b'\\x00\\x00'

class Udp:
    def __init__(self): self.sent = []
    def sendto(self, data, addr): self.sent.append(addr[1])

now = [0.0]
r = mr.Router({'kind': 'tcp', 'host': 'x', 'port': 1}, ('127.0.0.1', 0), clock=lambda: now[0])
r.udp = Udp()
for port, sysid in ((1, 245), (2, 246), (3, 247)):
    r.from_client(v1frame(sysid, 0, [0] * 9), ('127.0.0.1', port))
arm = 400
command_long = lambda sysid: v1frame(sysid, 76, [0] * 28 + [arm & 0xFF, arm >> 8, 1, 1, 0])
r.from_client(command_long(247), ('127.0.0.1', 3))      # mission planner arms
ack = v1frame(1, 77, [arm & 0xFF, arm >> 8, 0])          # MAVLink 1 ack: no target fields

def recipients(f):
    r.udp.sent.clear(); r.from_fc(f); return sorted(r.udp.sent)

print(recipients(ack))
print(recipients(ack))                                   # answered already: nobody waiting
print(recipients(v1frame(1, 77, [0x00, 0x02, 0])))       # ack for an unsent command (512)

# Two services repeating the same command: acks go back in request order.
request = lambda sysid: v1frame(sysid, 76, [0] * 28 + [0x00, 0x02, 1, 1, 0])
ack512 = lambda result: v1frame(1, 77, [0x00, 0x02, result])
r.from_client(request(246), ('127.0.0.1', 2))
r.from_client(request(247), ('127.0.0.1', 3))
print(recipients(ack512(5)), recipients(ack512(0)), recipients(ack512(0)))  # in-progress keeps the wait
r.from_client(request(246), ('127.0.0.1', 2))
now[0] = 11.0                                            # expired
print(recipients(ack512(0)))
`);
    expect(result.stderr).toBe("");
    expect(result.stdout.trim().split(/\r?\n/)).toEqual(["[3]", "[1, 2, 3]", "[1, 2, 3]", "[2] [2] [3]", "[1, 2, 3]"]);
  });
});

describe("mavlink_router.py loopback run", () => {
  it("fans FC frames out to every UDP client and forwards client datagrams to the FC", () => {
    const result = runPython(`
import socket

async def main():
    to_fc = []
    fc_writers = []
    async def fc(reader, writer):
        fc_writers.append(writer)
        while True:
            data = await reader.read(4096)
            if not data: break
            to_fc.append(data)
    server = await asyncio.start_server(fc, '127.0.0.1', 0)
    fc_port = server.sockets[0].getsockname()[1]
    probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); probe.bind(('127.0.0.1', 0))
    listen_port = probe.getsockname()[1]; probe.close()
    router = mr.Router({'kind': 'tcp', 'host': '127.0.0.1', 'port': fc_port}, ('127.0.0.1', listen_port))
    task = asyncio.ensure_future(router.run())
    for _ in range(100):
        if fc_writers and router.write_upstream: break
        await asyncio.sleep(0.02)
    clients = []
    for _ in range(2):
        c = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); c.bind(('127.0.0.1', 0)); c.setblocking(False)
        c.sendto(v2(9, fill=0x55), ('127.0.0.1', listen_port))
        clients.append(c)
    await asyncio.sleep(0.2)
    stream = v2(9) + v1(3)
    fc_writers[0].write(stream[:7]); await fc_writers[0].drain(); await asyncio.sleep(0.05)
    fc_writers[0].write(stream[7:]); await fc_writers[0].drain(); await asyncio.sleep(0.3)
    got = []
    for c in clients:
        frames = []
        while True:
            try: frames.append(c.recv(4096))
            except BlockingIOError: break
        got.append(frames)
    print('clients', len(router.clients))
    print('fanout', [[len(f) for f in frames] for frames in got])
    print('to_fc', b''.join(to_fc) == v2(9, fill=0x55) * 2)
    router.stopping.set(); await task
    server.close()

asyncio.run(asyncio.wait_for(main(), 15))
`);
    expect(result.stderr).toBe("");
    const lines = result.stdout.trim().split(/\r?\n/);
    expect(lines).toEqual(["clients 2", "fanout [[21, 11], [21, 11]]", "to_fc True"]);
  });
});

describe("mavlink_router.py TCP ground stations", () => {
  it("serves Mission Planner over TCP alongside the UDP services, with its own replies", () => {
    const result = runPython(`
import socket

def frame(sysid, msgid, payload):
    return bytes([0xFD, len(payload), 0, 0, 0, sysid, 1, msgid & 0xFF, (msgid >> 8) & 0xFF, 0]) + bytes(payload) + b'\\x00\\x00'

async def main():
    to_fc, fc_writers = [], []
    async def fc(reader, writer):
        fc_writers.append(writer)
        while True:
            data = await reader.read(4096)
            if not data: break
            to_fc.append(data)
    server = await asyncio.start_server(fc, '127.0.0.1', 0)
    fc_port = server.sockets[0].getsockname()[1]
    probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); probe.bind(('127.0.0.1', 0))
    listen_port = probe.getsockname()[1]; probe.close()
    router = mr.Router({'kind': 'tcp', 'host': '127.0.0.1', 'port': fc_port}, ('127.0.0.1', listen_port), tcp_server=('auto', 0))
    task = asyncio.ensure_future(router.run())
    for _ in range(100):
        if fc_writers and router.write_upstream and router.tcp_bound: break
        await asyncio.sleep(0.02)
    print('bound', router.tcp_bound[0])
    udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); udp.bind(('127.0.0.1', 0)); udp.setblocking(False)
    udp.sendto(frame(245, 0, [0] * 9), ('127.0.0.1', listen_port))
    reader, writer = await asyncio.open_connection(*router.tcp_bound)
    hb = frame(255, 0, [1] * 9)
    writer.write(hb[:5]); await writer.drain(); await asyncio.sleep(0.05)
    writer.write(hb[5:]); await writer.drain(); await asyncio.sleep(0.2)
    print('systems', sorted(router.client_sysids.values()))
    att = frame(1, 30, [1] * 28)
    ack255 = frame(1, 77, [0x10, 0x02, 0, 0, 0, 0, 0, 0, 255, 190])
    ack245 = frame(1, 77, [0x10, 0x02, 0, 0, 0, 0, 0, 0, 245, 190])
    fc_writers[0].write(att + ack255 + ack245); await fc_writers[0].drain(); await asyncio.sleep(0.3)
    tcp_got = await asyncio.wait_for(reader.read(4096), 2)
    udp_got = []
    while True:
        try: udp_got.append(udp.recv(4096))
        except BlockingIOError: break
    print('tcp', tcp_got == att + ack255, 'udp', udp_got == [att, ack245], 'fc', hb in b''.join(to_fc))
    writer.close(); await asyncio.sleep(0.2)
    print('after close', len(router.clients), len(router.tcp_writers))
    router.stopping.set(); await task
    server.close()

asyncio.run(asyncio.wait_for(main(), 15))
print(mr.parse_tcp_server('off'), mr.parse_tcp_server('auto:5760'), mr.local_address_toward('127.0.0.1'))
`);
    expect(result.stderr).toBe("");
    expect(result.stdout.trim().split(/\r?\n/)).toEqual([
      "bound 127.0.0.1",
      "systems [245, 255]",
      "tcp True udp True fc True",
      "after close 1 0",
      "None ('auto', 5760) 127.0.0.1",
    ]);
  });
});
