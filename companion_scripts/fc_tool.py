#!/usr/bin/env python3
"""
Quiver FC maintenance tool (companion computer).

Bench and field maintenance of the ArduPilot flight controller from the Pi,
through the companion's MAVLink router (mavlink-router.service), so it never
competes with the running services for the FC link.

    python3 fc_tool.py backup [FILE]                 save every FC parameter to JSON
    python3 fc_tool.py get NAME...                   read parameters
    python3 fc_tool.py set NAME=VALUE...             write (backs up first), then read back
    python3 fc_tool.py restore FILE NAME...          write NAME(s) back from a backup file
    python3 fc_tool.py prearm                        run the FC's pre-arm checks, print its reasons
    python3 fc_tool.py reboot                        reboot the FC
    python3 fc_tool.py scripts-restart               restart Lua scripting (no reboot)
    python3 fc_tool.py scripts                       list /APM/scripts on the FC SD card
    python3 fc_tool.py upload-script FILE.lua        copy a Lua script to /APM/scripts, verify, restart scripting
    python3 fc_tool.py basic-id UA_TYPE ID_TYPE ID   send the Remote ID BasicID (normally the GCS's job)
    python3 fc_tool.py bench-start                   before a props-off session: note hover thrust, pause hover learning
    python3 fc_tool.py bench-end                     after it: put hover thrust and hover learning back

Props-off arming spins nothing, so with MOT_HOVER_LEARN=2 the FC "learns" and
saves a hover throttle at its ceiling (seen: 0.6875 against a flight value near
0.29); the next real flight then starts badly tuned. bench-start records
MOT_THST_HOVER and MOT_HOVER_LEARN in ~/fc-param-backups/bench-session.json and
sets MOT_HOVER_LEARN=0; bench-end restores both and reports any drift.

Writes (set, restore, reboot, scripts-restart, upload-script) refuse while the
vehicle is armed. Parameter writes are saved by ArduPilot immediately; some
(e.g. NET_Pn_*) take effect only after `reboot`.

Fences, rally points, MAVLink FTP and BasicID need MAVLink 2 on the FC port
(NET_Pn_PROTOCOL / SERIALn_PROTOCOL = 2).

Configuration (shared INSTALL_DIR/.env via companion_config):
    MAVLINK_ROUTER_LISTEN   router address (default 127.0.0.1:14550)
    FC_TOOL_MAVSDK_PORT     this tool's mavsdk_server gRPC port (default 50060)
    FC_TOOL_MAVSDK_SYSID    this tool's MAVLink system ID (default 248)
"""

import argparse
import asyncio
import json
import os
import socket
import struct
import sys
import time
import warnings
from pathlib import Path

try:
    from companion_config import load_environment
    CONFIG = load_environment()
except Exception:  # usable outside an installed suite too
    CONFIG = dict(os.environ)

DEFAULT_BACKUP_DIR = Path.home() / "fc-param-backups"
SCRIPTS_DIR = "/APM/scripts"
RAW_SYSID = 249              # raw MAVLink frames (commands MAVSDK does not expose)
RAW_COMPID = 190

# MAVLink CRC_EXTRA for the messages this tool builds by hand.
CRC_EXTRA = {76: 152, 12900: 114}
MSG_COMMAND_LONG, MSG_COMMAND_ACK, MSG_STATUSTEXT, MSG_BASIC_ID = 76, 77, 253, 12900
MAV_CMD_RUN_PREARM_CHECKS, MAV_CMD_SCRIPTING = 401, 42701
SCRIPTING_CMD_STOP_AND_RESTART = 3
BENCH_PARAMS = ("MOT_HOVER_LEARN", "MOT_THST_HOVER")
BENCH_SESSION = DEFAULT_BACKUP_DIR / "bench-session.json"
MAV_RESULT = {0: "accepted", 1: "temporarily rejected", 2: "denied", 3: "unsupported", 4: "failed", 5: "in progress"}


def router_address():
    listen = (CONFIG.get("MAVLINK_ROUTER_LISTEN") or "127.0.0.1:14550").strip()
    host, _, port = listen.rpartition(":")
    return ("127.0.0.1" if host in ("", "0.0.0.0") else host, int(port))


def number(key, default):
    try:
        return int(str(CONFIG.get(key) or default))
    except ValueError:
        return default


# ── Raw MAVLink 2 (pre-arm, scripting, BasicID) ───────────────────────────────

def x25(data, crc=0xFFFF):
    for b in data:
        t = b ^ (crc & 0xFF)
        t = (t ^ (t << 4)) & 0xFF
        crc = ((crc >> 8) ^ (t << 8) ^ (t << 3) ^ (t >> 4)) & 0xFFFF
    return crc


def mavlink2_frame(msgid, payload, seq=0, sysid=RAW_SYSID, compid=RAW_COMPID):
    """One MAVLink 2 frame (unsigned) with trailing zero bytes trimmed."""
    while len(payload) > 1 and payload[-1] == 0:
        payload = payload[:-1]
    header = bytes([len(payload), 0, 0, seq & 0xFF, sysid, compid]) + struct.pack("<I", msgid)[:3]
    crc = x25(bytes([CRC_EXTRA[msgid]]), x25(header + payload))
    return b"\xFD" + header + payload + struct.pack("<H", crc)


def command_long(command, *params, target=(1, 1)):
    values = (list(params) + [0.0] * 7)[:7]
    return struct.pack("<7fHBBB", *values, command, target[0], target[1], 0)


def split_frames(datagram):
    """(msgid, payload) for each MAVLink 1/2 frame in a datagram."""
    out, i = [], 0
    while i < len(datagram):
        if datagram[i] == 0xFD and i + 10 <= len(datagram):
            plen = datagram[i + 1]
            msgid = datagram[i + 7] | datagram[i + 8] << 8 | datagram[i + 9] << 16
            out.append((msgid, datagram[i + 10:i + 10 + plen]))
            i += 12 + plen + (13 if datagram[i + 2] & 1 else 0)
        elif datagram[i] == 0xFE and i + 6 <= len(datagram):
            plen = datagram[i + 1]
            out.append((datagram[i + 5], datagram[i + 6:i + 6 + plen]))
            i += 8 + plen
        else:
            i += 1
    return out


def status_texts(frames):
    """Reassemble STATUSTEXT chunks (id, chunk_seq) into whole messages."""
    texts, parts = [], {}
    for msgid, payload in frames:
        if msgid != MSG_STATUSTEXT:
            continue
        payload = payload.ljust(54, b"\x00")
        text_id, chunk = payload[51] | payload[52] << 8, payload[53]
        piece = payload[1:51].split(b"\x00")[0].decode(errors="replace")
        if text_id == 0:
            texts.append(piece)
        else:
            parts.setdefault(text_id, {})[chunk] = piece
    texts += ["".join(p[k] for k in sorted(p)) for p in parts.values()]
    unique = []
    for t in texts:
        if t and t not in unique:
            unique.append(t)
    return unique


class RawLink:
    def __init__(self, seconds=4.0):
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.settimeout(0.2)
        self.router = router_address()
        self.seq = 0
        self.seconds = seconds

    def send(self, msgid, payload):
        self.sock.sendto(mavlink2_frame(msgid, payload, self.seq), self.router)
        self.seq += 1

    def collect(self, seconds=None):
        frames, end = [], time.time() + (self.seconds if seconds is None else seconds)
        while time.time() < end:
            try:
                data, _ = self.sock.recvfrom(4096)
            except socket.timeout:
                continue
            frames += split_frames(data)
        return frames

    def command(self, command, *params, seconds=None):
        self.send(MSG_COMMAND_LONG, command_long(command, *params))
        frames = self.collect(seconds)
        result = None
        for msgid, payload in frames:
            if msgid == MSG_COMMAND_ACK and len(payload) >= 2 and (payload[0] | payload[1] << 8) == command:
                result = payload[2] if len(payload) > 2 else 0
        return result, frames


# ── MAVSDK (parameters, FTP, reboot) ──────────────────────────────────────────

async def connect():
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        from mavsdk import System
    host, port = router_address()
    drone = System(port=number("FC_TOOL_MAVSDK_PORT", 50060), sysid=number("FC_TOOL_MAVSDK_SYSID", 248))
    await drone.connect(system_address=f"udpout://{host}:{port}")

    async def first():
        async for state in drone.core.connection_state():
            if state.is_connected:
                return
    await asyncio.wait_for(first(), 30)
    return drone


async def require_disarmed(drone):
    armed = await asyncio.wait_for(drone.telemetry.armed().__anext__(), 8)
    if armed:
        raise SystemExit("Refused: the vehicle is armed.")


async def get_param(drone, name):
    try:
        return await asyncio.wait_for(drone.param.get_param_int(name), 8)
    except Exception:
        return await asyncio.wait_for(drone.param.get_param_float(name), 8)


async def set_param(drone, name, value):
    if isinstance(value, float):
        await asyncio.wait_for(drone.param.set_param_float(name, value), 10)
    else:
        await asyncio.wait_for(drone.param.set_param_int(name, value), 10)


def parse_value(text):
    return float(text) if any(c in text for c in ".eE") else int(text)


async def backup(drone, path=None):
    params = await asyncio.wait_for(drone.param.get_all_params(), 180)
    data = {p.name: {"type": "int", "value": p.value} for p in params.int_params}
    data.update({p.name: {"type": "float", "value": p.value} for p in params.float_params})
    if path is None:
        DEFAULT_BACKUP_DIR.mkdir(parents=True, exist_ok=True)
        path = DEFAULT_BACKUP_DIR / time.strftime("fc-params-%Y%m%d-%H%M%S.json")
    path = Path(path)
    path.write_text(json.dumps({"taken": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "count": len(data), "params": data},
                               indent=1, sort_keys=True) + "\n", encoding="utf-8")
    print(f"Backed up {len(data)} parameters to {path}")
    return path


async def cmd_set(drone, pairs):
    await require_disarmed(drone)
    await backup(drone)
    for pair in pairs:
        name, _, value = pair.partition("=")
        if not name or not value:
            raise SystemExit(f"Expected NAME=VALUE, got {pair!r}")
        before = await get_param(drone, name)
        await set_param(drone, name, parse_value(value))
        after = await get_param(drone, name)
        print(f"{name}: {before} -> {after}")


async def cmd_restore(drone, path, names):
    await require_disarmed(drone)
    saved = json.loads(Path(path).read_text(encoding="utf-8"))["params"]
    for name in names:
        if name not in saved:
            raise SystemExit(f"{name} is not in {path}")
        entry = saved[name]
        value = int(entry["value"]) if entry["type"] == "int" else float(entry["value"])
        before = await get_param(drone, name)
        await set_param(drone, name, value)
        print(f"{name}: {before} -> {await get_param(drone, name)} (from backup)")


async def cmd_upload_script(drone, path):
    await require_disarmed(drone)
    path = Path(path)
    if path.suffix != ".lua" or not path.is_file():
        raise SystemExit(f"{path} is not a .lua file")
    async for _ in drone.ftp.upload(str(path), SCRIPTS_DIR):
        pass
    same = await asyncio.wait_for(drone.ftp.are_files_identical(str(path), f"{SCRIPTS_DIR}/{path.name}"), 60)
    print(f"Uploaded {path.name} to {SCRIPTS_DIR}; FC copy matches: {same}")
    if not same:
        raise SystemExit("The FC copy does not match; not restarting scripting.")
    raw_scripts_restart()


async def cmd_scripts(drone):
    listing = await asyncio.wait_for(drone.ftp.list_directory(SCRIPTS_DIR), 30)
    for name in sorted(getattr(listing, "files", listing)):
        print(name)


async def cmd_bench_start(drone, path=BENCH_SESSION):
    await require_disarmed(drone)
    path = Path(path)
    if path.exists():
        opened = json.loads(path.read_text(encoding="utf-8")).get("started", "?")
        raise SystemExit(f"A bench session is already open (since {opened}); run bench-end first.")
    saved = {name: await get_param(drone, name) for name in BENCH_PARAMS}
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"started": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "params": saved}, indent=1) + "\n",
                    encoding="utf-8")
    print(f"Bench session opened; saved {', '.join(f'{k}={v}' for k, v in saved.items())} to {path}")
    if saved["MOT_HOVER_LEARN"] != 0:
        await set_param(drone, "MOT_HOVER_LEARN", 0)
        print(f"MOT_HOVER_LEARN: {saved['MOT_HOVER_LEARN']} -> {await get_param(drone, 'MOT_HOVER_LEARN')} "
              "(paused for the bench; bench-end puts it back)")


async def cmd_bench_end(drone, path=BENCH_SESSION):
    await require_disarmed(drone)
    path = Path(path)
    if not path.exists():
        raise SystemExit(f"No open bench session ({path} not found).")
    saved = json.loads(path.read_text(encoding="utf-8"))["params"]
    hover_now = await get_param(drone, "MOT_THST_HOVER")
    if abs(float(hover_now) - float(saved["MOT_THST_HOVER"])) > 1e-4:
        print(f"MOT_THST_HOVER drifted during the session: {saved['MOT_THST_HOVER']} -> {hover_now}; restoring")
        await set_param(drone, "MOT_THST_HOVER", float(saved["MOT_THST_HOVER"]))
    for name in BENCH_PARAMS:
        value = saved[name]
        value = float(value) if name == "MOT_THST_HOVER" else int(value)
        if await get_param(drone, name) != value:
            await set_param(drone, name, value)
        print(f"{name} = {await get_param(drone, name)} (as before the session)")
    path.unlink()
    print("Bench session closed. Check for a leftover mission, fence or rally points before flight.")


def raw_scripts_restart():
    result, _ = RawLink(3).command(MAV_CMD_SCRIPTING, SCRIPTING_CMD_STOP_AND_RESTART)
    print("Scripting restart:", MAV_RESULT.get(result, "no reply"))


def raw_prearm():
    result, frames = RawLink(4).command(MAV_CMD_RUN_PREARM_CHECKS)
    texts = [t for t in status_texts(frames) if t.lower().startswith(("prearm", "arm:", "lua", "odid"))]
    print("Pre-arm check:", MAV_RESULT.get(result, "no reply"))
    for text in texts:
        print("  " + text)
    if result == 0 and not texts:
        print("  no failures reported")


def raw_basic_id(ua_type, id_type, uas_id):
    ident = uas_id.encode()[:20]
    payload = bytes([0, 0]) + bytes(20) + bytes([id_type, ua_type]) + ident.ljust(20, b"\x00")
    link = RawLink()
    for _ in range(3):
        link.send(MSG_BASIC_ID, payload)
        time.sleep(0.3)
    print(f"Sent Remote ID BasicID (UA type {ua_type}, ID type {id_type}, ID {uas_id}). The FC keeps it until it reboots.")


async def run_mavsdk(args):
    drone = await connect()
    if args.command == "backup":
        await backup(drone, args.file)
    elif args.command == "get":
        for name in args.names:
            print(f"{name} = {await get_param(drone, name)}")
    elif args.command == "set":
        await cmd_set(drone, args.pairs)
    elif args.command == "restore":
        await cmd_restore(drone, args.file, args.names)
    elif args.command == "reboot":
        await require_disarmed(drone)
        await asyncio.wait_for(drone.action.reboot(), 10)
        print("Reboot accepted; the FC is back in about 30 s.")
    elif args.command == "scripts":
        await cmd_scripts(drone)
    elif args.command == "upload-script":
        await cmd_upload_script(drone, args.file)
    elif args.command == "scripts-restart":
        await require_disarmed(drone)
        raw_scripts_restart()
    elif args.command == "bench-start":
        await cmd_bench_start(drone)
    elif args.command == "bench-end":
        await cmd_bench_end(drone)


def main(argv=None):
    parser = argparse.ArgumentParser(description="Quiver FC maintenance tool (via the companion's MAVLink router)")
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("backup", help="save every FC parameter to JSON"); p.add_argument("file", nargs="?")
    p = sub.add_parser("get", help="read parameters"); p.add_argument("names", nargs="+")
    p = sub.add_parser("set", help="write NAME=VALUE (backs up first)"); p.add_argument("pairs", nargs="+")
    p = sub.add_parser("restore", help="write NAMEs back from a backup"); p.add_argument("file"); p.add_argument("names", nargs="+")
    sub.add_parser("prearm", help="run the FC's pre-arm checks")
    sub.add_parser("reboot", help="reboot the FC (disarmed only)")
    sub.add_parser("scripts-restart", help="restart Lua scripting")
    sub.add_parser("scripts", help="list /APM/scripts")
    p = sub.add_parser("upload-script", help="copy a Lua script to /APM/scripts"); p.add_argument("file")
    p = sub.add_parser("basic-id", help="send the Remote ID BasicID")
    p.add_argument("ua_type", type=int); p.add_argument("id_type", type=int); p.add_argument("uas_id")
    sub.add_parser("bench-start", help="before a props-off session: save hover thrust, pause hover learning")
    sub.add_parser("bench-end", help="after a props-off session: restore hover thrust and hover learning")
    args = parser.parse_args(argv)

    if args.command == "prearm":
        raw_prearm()
    elif args.command == "basic-id":
        raw_basic_id(args.ua_type, args.id_type, args.uas_id)
    else:
        asyncio.run(asyncio.wait_for(run_mavsdk(args), 300))
    return 0


if __name__ == "__main__":
    sys.exit(main())
