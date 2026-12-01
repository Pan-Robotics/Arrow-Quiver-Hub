#!/usr/bin/env python3
"""
Quiver Mission Planner service (companion computer).

Executes the Hub's Mission Planner jobs on the flight controller via the
legacy MAVSDK 3.17.4 API:

  upload_mission  write the Hub-compiled mission, fence and rally items to the
                  FC's three mission stores, then read the mission back and
                  confirm the FC holds exactly what was sent
  arm_vehicle     arm (the FC's pre-arm checks still apply)
  start_mission   re-read the FC mission, refuse if it is not the plan the
                  operator is starting, then switch to AUTO
  pause_mission   hold position (priority)
  rtl             return to launch (priority; cancels an upload in progress)

The Hub compiles every MAVLink item (shared/mission/plan.ts on the Hub); this
service only bounds-checks them, numbers them and writes them. Flight actions
expire on the Hub within seconds and are never retried, so a command that sat
in a queue cannot fire late.

Concurrency: Pause and RTL are claimed and executed as soon as they are seen,
even while a mission upload is running. Other jobs run one at a time and are
only claimed when the service is idle, so they stay visible as pending.

Configuration (shared INSTALL_DIR/.env via companion_config):
    HUB_URL, DRONE_ID, API_KEY   Hub identity
    MISSION_FC_CONNECTION        MAVSDK address for this service (default:
                                 FC_CONNECTION). Must be a MAVLink link no
                                 other process holds open (a serial port can
                                 be opened by one process only).
    MISSION_POLL_INTERVAL        seconds between job polls (default 1)

Usage:
    python3 mission_planner.py            # run as the service
    python3 mission_planner.py --check    # offline config/dependency check
"""

import argparse
import asyncio
import logging
import math
import platform
import signal
import sys
import time
import warnings
from collections import deque
from typing import Any, Dict, List, Optional, Tuple

from companion_config import load_environment

aiohttp = System = MissionItem = None
try:
    import aiohttp
except Exception:  # pragma: no cover - reported by --check / startup
    pass
try:
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", FutureWarning)
        from mavsdk import System
        from mavsdk.mission_raw import MissionItem
except Exception:  # pragma: no cover - reported by --check / startup
    pass

CONFIG_ERROR = False
try:
    CONFIG = load_environment()
except (OSError, ValueError):
    CONFIG = {}
    CONFIG_ERROR = True

logger = logging.getLogger("mission_planner")


def mavsdk_identity(prefix, default_port, default_sysid):
    """gRPC port and MAVLink system ID of this service's own mavsdk_server.

    Every companion service runs its own mavsdk_server. They must not share a
    gRPC port (gRPC sets SO_REUSEPORT, so a second server silently splits the
    first one's calls) and, behind the MAVLink router, each needs its own
    system ID so the FC addresses command acks to the service that sent them.
    """
    def number(key, default, low, high):
        try:
            value = int(str(CONFIG.get(key, "") or default).strip())
        except ValueError:
            return default
        return value if low <= value <= high else default
    return {
        "port": number(prefix + "_MAVSDK_PORT", default_port, 1024, 65535),
        "sysid": number(prefix + "_MAVSDK_SYSID", default_sysid, 1, 255),
    }

# ── Protocol constants ────────────────────────────────────────────────────────

HANDLED_JOB_TYPES = ("upload_mission", "arm_vehicle", "start_mission", "pause_mission", "rtl")
FLIGHT_ACTIONS = ("arm_vehicle", "start_mission", "pause_mission", "rtl")
STATUS_TEXT_KEEP = 30       # recent FC status texts kept for failure reports
STATUS_TEXT_REPORT = 3      # at most this many appended to one error
STATUS_TEXT_GRACE = 0.5     # seconds to wait for the FC's reason after a refusal
PRIORITY_JOB_TYPES = ("rtl", "pause_mission")

MAV_MISSION_TYPE_MISSION = 0
MAV_MISSION_TYPE_FENCE = 1
MAV_MISSION_TYPE_RALLY = 2

# Commands the Hub may send per store; anything else is refused.
MISSION_COMMANDS = {16, 17, 19, 20, 21, 22, 82, 178}
FENCE_COMMANDS = {5001, 5002, 5003, 5004}
RALLY_COMMANDS = {5100}
MAX_ITEMS = {"mission": 800, "fence": 2000, "rally": 20}

FC_CONNECT_TIMEOUT = 20.0
FC_CHECK_TIMEOUT = 3.0
MAX_ERROR_LENGTH = 500


# ── Item validation and conversion ────────────────────────────────────────────

def _finite(value: Any, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f"{name} must be a finite number")
    return float(value)


def validate_items(items: Any, store: str) -> List[Dict[str, Any]]:
    """Bounds-check Hub-compiled items for one store; returns normalised dicts."""
    allowed = {"mission": MISSION_COMMANDS, "fence": FENCE_COMMANDS, "rally": RALLY_COMMANDS}[store]
    if not isinstance(items, list):
        raise ValueError(f"{store} items must be a list")
    if len(items) > MAX_ITEMS[store]:
        raise ValueError(f"too many {store} items ({len(items)})")
    out = []
    for index, raw in enumerate(items):
        where = f"{store} item {index}"
        if not isinstance(raw, dict):
            raise ValueError(f"{where} is not an object")
        command = raw.get("command")
        if not isinstance(command, int) or isinstance(command, bool) or command not in allowed:
            raise ValueError(f"{where}: command {command!r} is not allowed in the {store} store")
        frame = raw.get("frame")
        if not isinstance(frame, int) or isinstance(frame, bool) or not 0 <= frame <= 20:
            raise ValueError(f"{where}: invalid frame {frame!r}")
        x, y = raw.get("x"), raw.get("y")
        for axis, value, limit in (("x", x, 900_000_000), ("y", y, 1_800_000_000)):
            if not isinstance(value, int) or isinstance(value, bool) or abs(value) > limit:
                raise ValueError(f"{where}: {axis} must be an integer degE7 coordinate")
        z = _finite(raw.get("z"), f"{where} z")
        if not -1000 <= z <= 10000:
            raise ValueError(f"{where}: altitude {z} out of range")
        params = [_finite(raw.get(f"param{i}"), f"{where} param{i}") for i in range(1, 5)]
        autocontinue = raw.get("autocontinue", 1)
        out.append({
            "command": command, "frame": frame, "x": x, "y": y, "z": z,
            "param1": params[0], "param2": params[1], "param3": params[2], "param4": params[3],
            "autocontinue": 0 if autocontinue == 0 else 1,
        })
    return out


def to_mavsdk_items(items: List[Dict[str, Any]], mission_type: int) -> list:
    """Number items and wrap them as mavsdk.mission_raw.MissionItem."""
    return [
        MissionItem(
            i,
            item["frame"],
            item["command"],
            1 if (i == 0 and mission_type == MAV_MISSION_TYPE_MISSION) else 0,
            item["autocontinue"],
            item["param1"],
            item["param2"],
            item["param3"],
            item["param4"],
            item["x"],
            item["y"],
            item["z"],
            mission_type,
        )
        for i, item in enumerate(items)
    ]


def compare_mission(expected: List[Dict[str, Any]], actual: list) -> Optional[str]:
    """None when the FC mission matches `expected`, else the first difference.

    Item 0 is ArduPilot's home position (the FC replaces it), so it is skipped.
    Commands and positions are compared; parameters the FC may normalise are not.
    """
    if len(actual) != len(expected):
        return f"the FC holds {len(actual)} mission items, expected {len(expected)}"
    for i in range(1, len(expected)):
        e, a = expected[i], actual[i]
        if int(a.command) != e["command"]:
            return f"item {i} is command {a.command}, expected {e['command']}"
        if abs(int(a.x) - e["x"]) > 1 or abs(int(a.y) - e["y"]) > 1:
            return f"item {i} position differs"
        if abs(float(a.z) - e["z"]) > 0.05:
            return f"item {i} altitude is {a.z:.2f} m, expected {e['z']:.2f} m"
    return None


def _short(error: BaseException) -> str:
    text = f"{type(error).__name__}: {error}".strip()
    return text if len(text) <= MAX_ERROR_LENGTH else text[: MAX_ERROR_LENGTH - 1] + "…"


# ── Hub client ────────────────────────────────────────────────────────────────

class HubClient:
    """tRPC job-queue client (same procedures as the other companion services)."""

    def __init__(self, hub_url: str, drone_id: str, api_key: str, session=None) -> None:
        self.hub_url = hub_url.rstrip("/")
        self.drone_id = drone_id
        self.api_key = api_key
        self._session = session

    async def _ensure(self):
        if self._session is None:
            self._session = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=10))
        return self._session

    async def close(self) -> None:
        if self._session is not None:
            await self._session.close()
            self._session = None

    async def _query(self, procedure: str, data: dict) -> Optional[dict]:
        import json
        session = await self._ensure()
        url = f"{self.hub_url}/api/trpc/{procedure}"
        async with session.get(url, params={"input": json.dumps({"json": data})}) as resp:
            resp.raise_for_status()
            body = await resp.json()
        return ((body or {}).get("result") or {}).get("data", {}).get("json")

    async def _mutation(self, procedure: str, data: dict) -> Optional[dict]:
        session = await self._ensure()
        url = f"{self.hub_url}/api/trpc/{procedure}"
        async with session.post(url, json={"json": data}) as resp:
            resp.raise_for_status()
            body = await resp.json()
        return ((body or {}).get("result") or {}).get("data", {}).get("json")

    def _identity(self) -> dict:
        return {"apiKey": self.api_key, "droneId": self.drone_id}

    async def pending_jobs(self) -> List[dict]:
        result = await self._query("droneJobs.getPendingJobs", self._identity())
        jobs = (result or {}).get("jobs") or []
        return [j for j in jobs if isinstance(j, dict)]

    async def acknowledge(self, job_id: int, locked_by: str) -> bool:
        result = await self._mutation("droneJobs.acknowledgeJob", {**self._identity(), "jobId": job_id, "lockedBy": locked_by})
        return bool(result and result.get("success"))

    async def complete(self, job_id: int, success: bool, error: Optional[str]) -> bool:
        """Report a result, retrying briefly: the Hub must learn what the FC did."""
        data = {**self._identity(), "jobId": job_id, "success": success}
        if error:
            data["errorMessage"] = error
        delay = 0.5
        for attempt in range(4):
            try:
                await self._mutation("droneJobs.completeJob", data)
                return True
            except Exception as exc:
                logger.warning("Reporting job %s result failed (%s); attempt %d", job_id, type(exc).__name__, attempt + 1)
                await asyncio.sleep(delay)
                delay *= 2
        return False


# ── Service ───────────────────────────────────────────────────────────────────

class MissionPlannerService:
    def __init__(self, hub: HubClient, fc_connection: str, poll_interval: float = 1.0, drone=None) -> None:
        self.hub = hub
        self.fc_connection = fc_connection
        self.poll_interval = poll_interval
        self.companion_id = f"mission_planner@{platform.node()}"
        self.drone = drone
        self._connected = False
        self.stop_event = asyncio.Event()
        self._active: Dict[int, asyncio.Task] = {}
        self._worker: Optional[asyncio.Task] = None
        self._upload_task: Optional[asyncio.Task] = None
        # Recent FC STATUSTEXT (e.g. "PreArm: ..."): a refused command's only explanation.
        self._status_texts: deque = deque(maxlen=STATUS_TEXT_KEEP)
        self._status_task: Optional[asyncio.Task] = None
        self.handlers = {
            "upload_mission": self.handle_upload,
            "arm_vehicle": self.handle_arm,
            "start_mission": self.handle_start,
            "pause_mission": self.handle_pause,
            "rtl": self.handle_rtl,
        }

    # ── FC link ───────────────────────────────────────────────────────────

    async def connect_fc(self) -> None:
        """Create the MAVSDK system once; mavsdk_server keeps reconnecting by itself."""
        if self.drone is None:
            self.drone = System(**mavsdk_identity("MISSION", 50053, 247))
            logger.info("Connecting to the flight controller at %s", self.fc_connection)
            await self.drone.connect(system_address=self.fc_connection)
        if self._status_task is None and hasattr(getattr(self.drone, "telemetry", None), "status_text"):
            self._status_task = asyncio.ensure_future(self._collect_status_text())
        await self.wait_connected(FC_CONNECT_TIMEOUT)

    async def _collect_status_text(self) -> None:
        while not self.stop_event.is_set():
            try:
                async for status in self.drone.telemetry.status_text():
                    text = str(getattr(status, "text", "") or "").strip()
                    if text:
                        self._status_texts.append((time.monotonic(), text))
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.debug("status_text stream ended (%s); resubscribing", type(exc).__name__)
            await asyncio.sleep(2)

    def fc_messages_since(self, since: float) -> List[str]:
        """Distinct FC status texts received since *since* (monotonic), newest last."""
        texts: List[str] = []
        for stamp, text in self._status_texts:
            if stamp >= since and text not in texts:
                texts.append(text)
        return texts[-STATUS_TEXT_REPORT:]

    async def wait_connected(self, timeout: float) -> bool:
        async def first_connected():
            async for state in self.drone.core.connection_state():
                if state.is_connected:
                    return True
            return False
        try:
            self._connected = await asyncio.wait_for(first_connected(), timeout)
        except asyncio.TimeoutError:
            self._connected = False
        return self._connected

    async def is_armed(self) -> bool:
        async def first():
            async for armed in self.drone.telemetry.armed():
                return bool(armed)
            return False
        try:
            return await asyncio.wait_for(first(), FC_CHECK_TIMEOUT)
        except asyncio.TimeoutError:
            return False

    async def require_fc(self) -> None:
        if self.drone is None or not await self.wait_connected(FC_CHECK_TIMEOUT):
            raise RuntimeError(f"no heartbeat from the flight controller on {self.fc_connection}")

    # ── Handlers: return (success, error) ─────────────────────────────────

    async def handle_upload(self, job: dict) -> Tuple[bool, Optional[str]]:
        payload = job.get("payload") or {}
        try:
            mission = validate_items(payload.get("mission"), "mission")
            fence = validate_items(payload.get("fence") or [], "fence")
            rally = validate_items(payload.get("rally") or [], "rally")
        except ValueError as exc:
            return False, f"Refused the plan: {exc}"
        if len(mission) < 2:
            return False, "Refused the plan: no mission items"
        await self.require_fc()
        name = payload.get("missionName") or f"mission {payload.get('missionId')}"
        logger.info("Uploading '%s': %d mission, %d fence, %d rally items", name, len(mission), len(fence), len(rally))
        raw = self.drone.mission_raw
        self._upload_task = asyncio.current_task()
        try:
            # Fence and rally first: if the FC refuses them, its mission is
            # still the previous one rather than a new mission without its fence.
            # Empty fence / rally lists leave the FC's existing stores untouched.
            for label, items, upload, kind in (("fence", fence, raw.upload_geofence, MAV_MISSION_TYPE_FENCE),
                                               ("rally points", rally, raw.upload_rally_points, MAV_MISSION_TYPE_RALLY)):
                if not items:
                    continue
                try:
                    await upload(to_mavsdk_items(items, kind))
                except Exception as exc:
                    if "UNSUPPORTED" not in str(exc).upper():
                        raise
                    return False, (
                        f"The FC link cannot carry the {label} (MAVSDK: unsupported). Fences and rally points "
                        "need MAVLink 2 on the FC port this companion uses (ArduPilot NET_Pn_PROTOCOL or "
                        "SERIALn_PROTOCOL = 2), or upload the plan without them. The FC's mission was not changed.")
            await raw.upload_mission(to_mavsdk_items(mission, MAV_MISSION_TYPE_MISSION))
            downloaded = await raw.download_mission()
        finally:
            self._upload_task = None
        mismatch = compare_mission(mission, list(downloaded))
        if mismatch:
            return False, f"Upload not confirmed: {mismatch}"
        logger.info("Upload confirmed: the FC holds %d mission items", len(mission))
        return True, None

    async def handle_arm(self, job: dict) -> Tuple[bool, Optional[str]]:
        await self.require_fc()
        await self.drone.action.arm()
        logger.info("Armed")
        return True, None

    async def handle_start(self, job: dict) -> Tuple[bool, Optional[str]]:
        payload = job.get("payload") or {}
        try:
            expected = validate_items(payload.get("expectedMission"), "mission")
        except ValueError as exc:
            return False, f"Refused to start: {exc}"
        await self.require_fc()
        # Never leave a disarmed vehicle in AUTO: a later arm would launch the mission.
        if not await self.is_armed():
            return False, "Refused to start: the vehicle is not armed. Arm it first (then start within DISARM_DELAY)."
        mismatch = compare_mission(expected, list(await self.drone.mission_raw.download_mission()))
        if mismatch:
            return False, f"Refused to start: the FC mission is not this plan ({mismatch}). Upload it again."
        await self.drone.mission_raw.start_mission()
        logger.info("Mission started")
        return True, None

    async def handle_pause(self, job: dict) -> Tuple[bool, Optional[str]]:
        await self.require_fc()
        try:
            await self.drone.mission_raw.pause_mission()
        except Exception as exc:
            logger.warning("pause_mission failed (%s); falling back to action.hold()", type(exc).__name__)
            await self.drone.action.hold()
        logger.info("Holding position")
        return True, None

    async def handle_rtl(self, job: dict) -> Tuple[bool, Optional[str]]:
        upload = self._upload_task
        if upload is not None and not upload.done():
            logger.warning("RTL requested during an upload: cancelling the upload")
            try:
                await self.drone.mission_raw.cancel_mission_upload()
            except Exception as exc:
                logger.warning("cancel_mission_upload failed (%s)", type(exc).__name__)
        await self.require_fc()
        await self.drone.action.return_to_launch()
        logger.info("Returning to launch")
        return True, None

    # ── Job execution ─────────────────────────────────────────────────────

    async def run_job(self, job: dict) -> None:
        job_id, job_type = job["id"], job["type"]
        # Report before the Hub's reaper gives up on the job.
        budget = max(5.0, float(job.get("timeoutSeconds") or 30) - 3.0)
        started = time.monotonic()
        try:
            success, error = await asyncio.wait_for(self.handlers[job_type](job), budget)
        except asyncio.TimeoutError:
            success, error = False, f"No result from the flight controller within {budget:.0f}s"
        except asyncio.CancelledError:
            success, error = False, "Interrupted: the mission service is stopping"
        except Exception as exc:
            success, error = False, _short(exc)
        if not success and job_type in FLIGHT_ACTIONS:
            # Let the FC's explanation (sent with or just after its refusal) arrive.
            await asyncio.sleep(STATUS_TEXT_GRACE)
            messages = self.fc_messages_since(started - 1.0)
            if messages:
                error = f"{error} | FC: {'; '.join(messages)}"
                if len(error) > MAX_ERROR_LENGTH:
                    error = error[: MAX_ERROR_LENGTH - 1] + "…"
        if success:
            logger.info("Job %s (%s) done", job_id, job_type)
        else:
            logger.error("Job %s (%s) failed: %s", job_id, job_type, error)
        await self.hub.complete(job_id, success, error)

    def _track(self, job: dict) -> asyncio.Task:
        task = asyncio.ensure_future(self.run_job(job))
        self._active[job["id"]] = task
        task.add_done_callback(lambda _t, jid=job["id"]: self._active.pop(jid, None))
        return task

    def _busy(self) -> bool:
        return self._worker is not None and not self._worker.done()

    async def poll_once(self) -> None:
        jobs = [j for j in await self.hub.pending_jobs() if j.get("type") in HANDLED_JOB_TYPES and isinstance(j.get("id"), int)]
        for job in jobs:
            if job["id"] in self._active:
                continue
            priority = job["type"] in PRIORITY_JOB_TYPES
            if not priority and self._busy():
                continue  # one non-priority job at a time; leave it pending
            if not await self.hub.acknowledge(job["id"], self.companion_id):
                continue  # expired, or claimed by another companion
            logger.info("Job %s: %s", job["id"], job["type"])
            task = self._track(job)
            if not priority:
                self._worker = task

    async def run(self) -> None:
        try:
            await self.connect_fc()
        except Exception as exc:
            logger.warning("Flight controller connection failed (%s); jobs will report it", type(exc).__name__)
        if not self._connected:
            logger.warning("No heartbeat yet on %s; jobs fail until the FC is reachable", self.fc_connection)
        backoff = self.poll_interval
        while not self.stop_event.is_set():
            try:
                await self.poll_once()
                backoff = self.poll_interval
            except Exception as exc:
                logger.warning("Job poll failed (%s); retrying in %.0fs", type(exc).__name__, backoff)
                backoff = min(backoff * 2, 30.0)
            try:
                await asyncio.wait_for(self.stop_event.wait(), backoff)
            except asyncio.TimeoutError:
                pass
        await self.shutdown()

    async def shutdown(self) -> None:
        tasks = list(self._active.values())
        if tasks:
            # Let in-flight actions report; uploads are cut short after a grace period.
            done, pending = await asyncio.wait(tasks, timeout=10)
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)
        if self._status_task is not None:
            self._status_task.cancel()
            await asyncio.gather(self._status_task, return_exceptions=True)
        await self.hub.close()


# ── Entry point ───────────────────────────────────────────────────────────────

def runtime_preflight() -> None:
    from installer_support import sdk_preflight
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", FutureWarning)
        sdk_preflight()
    if aiohttp is None or System is None or MissionItem is None:
        raise ValueError("aiohttp and legacy MAVSDK 3.17.4 (mission_raw) are required")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Quiver Mission Planner companion service")
    parser.add_argument("--hub-url", default=CONFIG.get("HUB_URL", ""), help="Hub base URL (default: HUB_URL)")
    parser.add_argument("--drone-id", default=CONFIG.get("DRONE_ID", ""), help="Drone ID (default: DRONE_ID)")
    parser.add_argument("--api-key", default=CONFIG.get("API_KEY", ""), help="Per-drone API key (default: API_KEY)")
    parser.add_argument(
        "--fc-connection",
        default=CONFIG.get("MISSION_FC_CONNECTION", "").strip() or CONFIG.get("FC_CONNECTION", "serial:///dev/ttyAMA1:921600"),
        help="MAVSDK address of a MAVLink link no other process holds (default: MISSION_FC_CONNECTION, else FC_CONNECTION)",
    )
    parser.add_argument("--poll-interval", default=CONFIG.get("MISSION_POLL_INTERVAL", "1"),
                        help="Seconds between job polls, 0.5-30 (default: MISSION_POLL_INTERVAL or 1)")
    parser.add_argument("--check", action="store_true", help="Validate configuration and dependencies offline, then exit")
    parser.add_argument("--debug", action="store_true", help="Verbose logging")
    return parser


def main(argv: Optional[List[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    logging.basicConfig(
        level=logging.DEBUG if args.debug else logging.INFO,
        format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
    )
    if CONFIG_ERROR:
        print("CHECK FAIL: the companion .env could not be read", file=sys.stderr)
        return 2
    try:
        poll = float(args.poll_interval)
    except ValueError:
        poll = float("nan")
    if not math.isfinite(poll) or not 0.5 <= poll <= 30:
        print("CHECK FAIL: MISSION_POLL_INTERVAL must be 0.5-30 seconds", file=sys.stderr)
        return 2
    from companion_config import validate_configuration
    try:
        validate_configuration({**CONFIG, "HUB_URL": args.hub_url, "DRONE_ID": args.drone_id, "API_KEY": args.api_key})
        if not args.fc_connection.strip():
            raise ValueError("MISSION_FC_CONNECTION / FC_CONNECTION is empty")
        runtime_preflight()
    except Exception as exc:
        print(f"CHECK FAIL: {exc}", file=sys.stderr)
        return 2
    if args.check:
        print(f"CHECK PASS: mission service ready (FC link {args.fc_connection}, poll {poll:g}s); offline only")
        return 0

    service = MissionPlannerService(HubClient(args.hub_url, args.drone_id, args.api_key), args.fc_connection, poll)
    logger.info("Quiver Mission Planner: drone %s, Hub %s, FC %s, poll %gs", args.drone_id, args.hub_url, args.fc_connection, poll)

    async def runner():
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGTERM, signal.SIGINT):
            try:
                loop.add_signal_handler(sig, service.stop_event.set)
            except (NotImplementedError, RuntimeError):  # pragma: no cover - non-POSIX
                signal.signal(sig, lambda *_: service.stop_event.set())
        await service.run()

    asyncio.run(runner())
    logger.info("Mission Planner stopped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
