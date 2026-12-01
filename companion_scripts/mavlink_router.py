#!/usr/bin/env python3
"""
Quiver MAVLink router (companion computer).

One link to the flight controller, any number of local MAVLink clients.

The FC usually offers few MAVLink endpoints: a serial port can be opened by one
process, and ArduPilot's network TCP server (NET_Pn_TYPE=4) accepts only a
couple of clients. The companion runs several MAVSDK services (telemetry
forwarder, logs/OTA, mission planner), each of which needs its own link. This
router holds the single upstream link and serves every service over UDP on the
loopback interface:

    FC  <── tcp / serial ──>  mavlink-router  <── udp 127.0.0.1:14550 ──>  services

Services connect as UDP clients (MAVSDK ``udpout://127.0.0.1:14550``). A client
is learned from the first datagram it sends (MAVSDK sends a heartbeat every
second) and forgotten after CLIENT_TIMEOUT seconds of silence. Every datagram
from a client goes to the FC. Frames from the FC go to every live client,
except replies addressed to one system (command acks, mission protocol, MAVLink
FTP): those go only to the client(s) using that system ID. A MAVLink 1 command
ack has no target fields, so it goes to the oldest client still waiting on that
command (sent within PENDING_COMMAND_SECONDS; the FC answers in order), or to
everyone if no one is. Give each service
its own MAVSDK system ID (<SERVICE>_MAVSDK_SYSID; the services default to 245,
246 and 247) so its acks reach it alone.

The upstream byte stream is split on MAVLink v1/v2 frame boundaries so each UDP
datagram carries whole frames. Frames are not decoded or CRC-checked: the
MAVSDK instances on both ends validate them.

Configuration (shared INSTALL_DIR/.env via companion_config):
    MAVLINK_ROUTER_UPSTREAM   FC link: tcp://HOST:PORT (also tcpout://), or
                              serial:///dev/ttyX:BAUD. Required.
    MAVLINK_ROUTER_LISTEN     UDP address the services use (default
                              127.0.0.1:14550). 0.0.0.0:14550 also serves a
                              ground station on the drone subnet.

Usage:
    python3 mavlink_router.py            # run as the service
    python3 mavlink_router.py --check    # offline configuration check
"""

import argparse
import asyncio
import logging
import os
import signal
import sys
import time
from typing import Dict, List, Optional, Tuple

from companion_config import load_environment

CONFIG_ERROR = False
try:
    CONFIG = load_environment()
except (OSError, ValueError):
    CONFIG = {}
    CONFIG_ERROR = True

logger = logging.getLogger("mavlink_router")

DEFAULT_LISTEN = "127.0.0.1:14550"
CLIENT_TIMEOUT = 15.0
STATS_INTERVAL = 60.0
MAX_BUFFER = 64 * 1024
BAUD_RATES = (9600, 19200, 38400, 57600, 115200, 230400, 460800, 500000, 921600, 1000000, 1500000, 2000000)

MAVLINK_V1 = 0xFE
MAVLINK_V2 = 0xFD


# ── Framing ───────────────────────────────────────────────────────────────────

class FrameSplitter:
    """Split a MAVLink byte stream into whole v1/v2 frames (no CRC check)."""

    def __init__(self) -> None:
        self.buffer = bytearray()
        self.discarded = 0

    def feed(self, data: bytes) -> List[bytes]:
        self.buffer.extend(data)
        frames: List[bytes] = []
        buf = self.buffer
        while buf:
            if buf[0] not in (MAVLINK_V1, MAVLINK_V2):
                start = next((i for i, b in enumerate(buf) if b in (MAVLINK_V1, MAVLINK_V2)), len(buf))
                self.discarded += start
                del buf[:start]
                continue
            if buf[0] == MAVLINK_V2:
                if len(buf) < 3:
                    break
                total = 12 + buf[1] + (13 if buf[2] & 0x01 else 0)
            else:
                if len(buf) < 2:
                    break
                total = 8 + buf[1]
            if len(buf) < total:
                break
            frames.append(bytes(buf[:total]))
            del buf[:total]
        if len(buf) > MAX_BUFFER:  # cannot happen with valid frames (max 280 bytes)
            self.discarded += len(buf)
            buf.clear()
        return frames


# Replies the FC addresses to one client: msgid -> payload offset of
# target_system. Each MAVSDK instance matches these by message, not by target,
# so a broadcast reply would be taken by (or confuse) another service.
TARGETED_REPLIES = {
    77: 8,    # COMMAND_ACK (target_system is an extension field)
    39: 32,   # MISSION_ITEM
    40: 2,    # MISSION_REQUEST
    44: 2,    # MISSION_COUNT
    47: 0,    # MISSION_ACK
    51: 2,    # MISSION_REQUEST_INT
    73: 32,   # MISSION_ITEM_INT
    110: 1,   # FILE_TRANSFER_PROTOCOL (MAVLink FTP: log download)
}


def frame_header(frame: bytes) -> Tuple[int, int, int]:
    """(sysid, msgid, payload offset) of one whole frame."""
    if frame[0] == MAVLINK_V2:
        return frame[5], frame[7] | (frame[8] << 8) | (frame[9] << 16), 10
    return frame[3], frame[5], 6


COMMAND_ACK = 77
COMMANDS = (75, 76)        # COMMAND_INT, COMMAND_LONG: command id (uint16) at payload offset 28
MAV_RESULT_IN_PROGRESS = 5
PENDING_COMMAND_SECONDS = 10.0


def payload_u16(frame: bytes, offset: int) -> int:
    """uint16 payload field; bytes past a trimmed MAVLink 2 payload read as 0."""
    _, _, start = frame_header(frame)
    length = frame[1]
    low = frame[start + offset] if offset < length else 0
    high = frame[start + offset + 1] if offset + 1 < length else 0
    return low | (high << 8)


def target_system(frame: bytes) -> int:
    """target_system of a targeted reply, or 0 (broadcast).

    MAVLink 2 trims trailing zero bytes from the payload, so an offset past the
    payload length means the field is 0."""
    _, msgid, start = frame_header(frame)
    offset = TARGETED_REPLIES.get(msgid)
    if offset is None or offset >= frame[1]:
        return 0
    return frame[start + offset]


# ── Addresses ─────────────────────────────────────────────────────────────────

def parse_host_port(text: str, what: str) -> Tuple[str, int]:
    host, sep, port = text.strip().rpartition(":")
    if not sep or not host or not port.isdigit() or not 0 < int(port) < 65536:
        raise ValueError(f"{what} must be HOST:PORT, got {text!r}")
    return host.strip("[]"), int(port)


def parse_upstream(address: str) -> Dict[str, object]:
    """tcp://h:p, tcpout://h:p -> tcp; serial:///dev/x:baud -> serial."""
    address = (address or "").strip()
    if not address:
        raise ValueError("MAVLINK_ROUTER_UPSTREAM is empty (set the FC link, e.g. tcp://<FC_IP>:5760)")
    scheme, sep, rest = address.partition("://")
    scheme = scheme.lower()
    if not sep:
        raise ValueError(f"MAVLINK_ROUTER_UPSTREAM needs a scheme: {address!r}")
    if scheme in ("tcp", "tcpout"):
        host, port = parse_host_port(rest, "MAVLINK_ROUTER_UPSTREAM")
        return {"kind": "tcp", "host": host, "port": port}
    if scheme == "serial":
        device, sep, baud = rest.rpartition(":")
        if not sep or not device.startswith("/") or not baud.isdigit():
            raise ValueError(f"serial upstream must be serial:///dev/DEVICE:BAUD, got {address!r}")
        if int(baud) not in BAUD_RATES:
            raise ValueError(f"unsupported serial baud {baud} (use one of {', '.join(map(str, BAUD_RATES))})")
        return {"kind": "serial", "device": device, "baud": int(baud)}
    raise ValueError(f"unsupported upstream scheme {scheme!r} (tcp://, tcpout:// or serial://)")


def is_router_address(address: str, listen: Tuple[str, int]) -> bool:
    """True when a service link already points at this router."""
    _, _, rest = (address or "").partition("://")
    try:
        host, port = parse_host_port(rest, "address")
    except ValueError:
        return False
    return port == listen[1] and host in ("127.0.0.1", "localhost", listen[0])


# ── Router ────────────────────────────────────────────────────────────────────

class ClientEndpoint(asyncio.DatagramProtocol):
    def __init__(self, router: "Router") -> None:
        self.router = router

    def connection_made(self, transport) -> None:  # type: ignore[override]
        self.router.udp = transport

    def datagram_received(self, data: bytes, addr) -> None:  # type: ignore[override]
        self.router.from_client(data, addr)


class Router:
    def __init__(self, upstream: Dict[str, object], listen: Tuple[str, int],
                 client_timeout: float = CLIENT_TIMEOUT, clock=time.monotonic) -> None:
        self.upstream = upstream
        self.listen = listen
        self.client_timeout = client_timeout
        self.clock = clock
        self.clients: Dict[Tuple, float] = {}
        self.client_sysids: Dict[Tuple, int] = {}
        # command id -> [(client, time sent), ...] oldest first. MAVLink 1 acks
        # carry no target; the FC answers one link's commands in order, so the
        # next ack for a command belongs to its oldest unanswered sender.
        self.pending_commands: Dict[int, List[Tuple[Tuple, float]]] = {}
        self.udp: Optional[asyncio.DatagramTransport] = None
        self.write_upstream = None  # callable(bytes) while the FC link is up
        self.splitter = FrameSplitter()
        self.stats = {"fc_frames": 0, "targeted": 0, "client_datagrams": 0, "dropped_no_fc": 0}
        self.stopping = asyncio.Event()

    # client -> FC
    def from_client(self, data: bytes, addr) -> None:
        if addr not in self.clients:
            logger.info("Client joined: %s:%s (%d active)", addr[0], addr[1], len(self.clients) + 1)
        self.clients[addr] = self.clock()
        self.stats["client_datagrams"] += 1
        for frame in FrameSplitter().feed(data):
            sysid, msgid, _ = frame_header(frame)
            if self.client_sysids.get(addr) != sysid:
                self.client_sysids[addr] = sysid
                logger.info("Client %s:%s is MAVLink system %d", addr[0], addr[1], sysid)
            if msgid in COMMANDS:
                self.pending_commands.setdefault(payload_u16(frame, 28), []).append((addr, self.clock()))
        if self.write_upstream is None:
            self.stats["dropped_no_fc"] += 1
            return
        try:
            self.write_upstream(data)
        except Exception as exc:  # link is being torn down; the reader reconnects
            logger.debug("Upstream write failed: %s", exc)

    # FC -> clients
    def from_fc(self, data: bytes) -> None:
        frames = self.splitter.feed(data)
        if not frames:
            return
        self.stats["fc_frames"] += len(frames)
        self.prune()
        if self.udp is None:
            return
        everyone = list(self.clients)
        for frame in frames:
            recipients = everyone
            addressed: List[Tuple] = []
            target = target_system(frame)
            if target:
                addressed = [addr for addr in everyone if self.client_sysids.get(addr) == target]
            elif frame_header(frame)[1] == COMMAND_ACK:
                in_progress = frame[1] > 2 and frame[frame_header(frame)[2] + 2] == MAV_RESULT_IN_PROGRESS
                addressed = self.waiting_for(payload_u16(frame, 0), consume=not in_progress)
            if addressed:
                recipients = addressed
                self.stats["targeted"] += 1
            for addr in recipients:
                try:
                    self.udp.sendto(frame, addr)
                except Exception as exc:
                    logger.debug("Send to %s failed: %s", addr, exc)

    def waiting_for(self, command: int, consume: bool = True) -> List[Tuple]:
        """The oldest live client still waiting on this command (sent within
        PENDING_COMMAND_SECONDS); consumed unless the ack is IN_PROGRESS."""
        queue = self.pending_commands.get(command)
        if not queue:
            return []
        now = self.clock()
        queue[:] = [(addr, sent) for addr, sent in queue
                    if now - sent <= PENDING_COMMAND_SECONDS and addr in self.clients]
        if not queue:
            del self.pending_commands[command]
            return []
        addr = queue[0][0]
        if consume:
            queue.pop(0)
        return [addr]

    def prune(self) -> None:
        now = self.clock()
        for addr, seen in list(self.clients.items()):
            if now - seen > self.client_timeout:
                del self.clients[addr]
                self.client_sysids.pop(addr, None)
                logger.info("Client left: %s:%s (silent %.0fs; %d active)", addr[0], addr[1], now - seen, len(self.clients))

    # upstream links
    async def run_tcp(self) -> None:
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(self.upstream["host"], self.upstream["port"]), 10)
        logger.info("FC link up: tcp %s:%s", self.upstream["host"], self.upstream["port"])
        self.splitter = FrameSplitter()
        self.write_upstream = writer.write
        try:
            while not self.stopping.is_set():
                data = await reader.read(4096)
                if not data:
                    raise ConnectionError("FC closed the TCP link")
                self.from_fc(data)
        finally:
            self.write_upstream = None
            writer.close()

    async def run_serial(self) -> None:
        import termios
        device, baud = str(self.upstream["device"]), int(self.upstream["baud"])
        fd = os.open(device, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
        try:
            attrs = termios.tcgetattr(fd)
            speed = getattr(termios, f"B{baud}")
            attrs[0] = 0                                     # iflag: raw
            attrs[1] = 0                                     # oflag: raw
            attrs[2] = termios.CS8 | termios.CREAD | termios.CLOCAL
            attrs[3] = 0                                     # lflag: no echo/canonical
            attrs[4] = attrs[5] = speed
            attrs[6][termios.VMIN] = 0
            attrs[6][termios.VTIME] = 0
            termios.tcsetattr(fd, termios.TCSANOW, attrs)
            termios.tcflush(fd, termios.TCIOFLUSH)
            loop = asyncio.get_running_loop()
            closed = loop.create_future()

            def readable() -> None:
                try:
                    data = os.read(fd, 4096)
                except BlockingIOError:
                    return
                except OSError as exc:
                    if not closed.done():
                        closed.set_exception(exc)
                    return
                if data:
                    self.from_fc(data)

            def write(data: bytes) -> None:
                view = memoryview(data)
                while view:
                    try:
                        view = view[os.write(fd, view):]
                    except BlockingIOError:
                        return  # serial TX full: drop the rest rather than block the loop

            logger.info("FC link up: serial %s @ %d", device, baud)
            self.splitter = FrameSplitter()
            self.write_upstream = write
            loop.add_reader(fd, readable)
            try:
                stop = asyncio.ensure_future(self.stopping.wait())
                await asyncio.wait([closed, stop], return_when=asyncio.FIRST_COMPLETED)
                stop.cancel()
                if closed.done():
                    closed.result()
            finally:
                loop.remove_reader(fd)
                self.write_upstream = None
        finally:
            os.close(fd)

    async def upstream_loop(self) -> None:
        delay = 1.0
        while not self.stopping.is_set():
            started = time.monotonic()
            try:
                await (self.run_tcp() if self.upstream["kind"] == "tcp" else self.run_serial())
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning("FC link down: %s; retrying in %.0fs", exc or type(exc).__name__, delay)
            if self.stopping.is_set():
                break
            delay = 1.0 if time.monotonic() - started > 30 else min(delay * 2, 10.0)
            try:
                await asyncio.wait_for(self.stopping.wait(), delay)
            except asyncio.TimeoutError:
                pass

    async def stats_loop(self) -> None:
        while not self.stopping.is_set():
            try:
                await asyncio.wait_for(self.stopping.wait(), STATS_INTERVAL)
            except asyncio.TimeoutError:
                pass
            self.prune()
            logger.info("STATUS FC=%s clients=%d systems=%s fc_frames=%d targeted=%d client_datagrams=%d dropped_no_fc=%d discarded_bytes=%d",
                        "up" if self.write_upstream else "down", len(self.clients),
                        sorted(set(self.client_sysids.values())), self.stats["fc_frames"], self.stats["targeted"],
                        self.stats["client_datagrams"], self.stats["dropped_no_fc"], self.splitter.discarded)

    async def run(self) -> None:
        loop = asyncio.get_running_loop()
        await loop.create_datagram_endpoint(lambda: ClientEndpoint(self), local_addr=self.listen)
        logger.info("Serving MAVLink clients on udp %s:%d (services connect with udpout://%s:%d)",
                    self.listen[0], self.listen[1], "127.0.0.1" if self.listen[0] == "0.0.0.0" else self.listen[0], self.listen[1])
        tasks = [asyncio.ensure_future(self.upstream_loop()), asyncio.ensure_future(self.stats_loop())]
        try:
            await self.stopping.wait()
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            if self.udp:
                self.udp.close()


def settings(args) -> Tuple[Dict[str, object], Tuple[str, int]]:
    upstream = parse_upstream(args.upstream)
    listen = parse_host_port(args.listen or DEFAULT_LISTEN, "MAVLINK_ROUTER_LISTEN")
    if upstream["kind"] == "tcp" and is_router_address(args.upstream, listen):
        raise ValueError("MAVLINK_ROUTER_UPSTREAM points at the router itself; set it to the FC link")
    return upstream, listen


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Quiver MAVLink router: one FC link, many local MAVLink clients")
    parser.add_argument("--upstream", default=CONFIG.get("MAVLINK_ROUTER_UPSTREAM", ""),
                        help="FC link: tcp://HOST:PORT or serial:///dev/ttyX:BAUD (default: MAVLINK_ROUTER_UPSTREAM)")
    parser.add_argument("--listen", default=CONFIG.get("MAVLINK_ROUTER_LISTEN", "") or DEFAULT_LISTEN,
                        help="UDP HOST:PORT for local clients (default: MAVLINK_ROUTER_LISTEN or 127.0.0.1:14550)")
    parser.add_argument("--check", action="store_true", help="validate the configuration and exit")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s - %(name)s - %(levelname)s - %(message)s")
    if CONFIG_ERROR:
        print("CHECK FAIL: the companion configuration could not be loaded", file=sys.stderr)
        return 2
    try:
        upstream, listen = settings(args)
    except ValueError as exc:
        print(f"CHECK FAIL: {exc}", file=sys.stderr)
        return 2
    link = f"tcp {upstream['host']}:{upstream['port']}" if upstream["kind"] == "tcp" else f"serial {upstream['device']} @ {upstream['baud']}"
    if args.check:
        print(f"CHECK PASS: MAVLink router ready (FC {link}, clients on udp {listen[0]}:{listen[1]}); offline only")
        return 0
    router = Router(upstream, listen)
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, router.stopping.set)
        except (NotImplementedError, RuntimeError):
            pass
    logger.info("Quiver MAVLink router: FC %s", link)
    try:
        loop.run_until_complete(router.run())
    except OSError as exc:
        logger.error("Cannot serve on udp %s:%d: %s", listen[0], listen[1], exc)
        return 1
    finally:
        loop.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
