#!/usr/bin/env python3
"""
Quiver Hub – Logs & OTA Service (Companion Computer)

Runs on the Raspberry Pi companion computer and provides:
  1. FC log sync       – background sync .BIN files from FC via ArduPilot net_webserver HTTP
  2. FC log serving    – serve locally-cached logs to Hub for user download
  3. OTA firmware flash – download .abin/.apj from Hub → transfer to FC via:
     (a) Approach C: FC pulls from companion HTTP server (~650 KB/s)
     (b) HTTP PUT to FC web server (~650 KB/s)
     (c) MAVFTP (~5 KB/s, last resort)
  4. System diagnostics – CPU, memory, disk, temp, services → report to Hub
  5. Remote log stream  – journalctl -f → Socket.IO to browser

Architecture:
  Pi ←HTTP→ FC (ArduPilot net_webserver on port 8080 for log download)
  Pi ←MAVSDK→ FC (serial/Ethernet for firmware flash + arm state)
  Pi ←REST/WS→ Hub (REST API + Socket.IO for real-time progress)

FC Log Pipeline (new — avoids blocking MAVLink/TCP):
  1. FCLogSyncer runs a background loop while drone is DISARMED
  2. Parses HTML directory listing from GET http://<fc_ip>:8080/mnt/APM/LOGS/
  3. Downloads new .BIN files via HTTP to local store (/var/lib/quiver/fc_logs/)
  4. Maintains a JSON manifest for incremental sync (If-Modified-Since)
  5. scan_fc_logs job → reads from local manifest (instant, no FC access)
  6. download_fc_log job → reads from local store → uploads to Hub storage

Job types handled (polled from Hub droneJobs queue):
  - scan_fc_logs     → list locally-cached logs from manifest
  - download_fc_log  → serve a cached .BIN file from local store → Hub storage
  - flash_firmware   → upload .abin to FC and monitor flash stages

Usage:
    python3 logs_ota_service.py \\
        --hub-url http://<hub-host>:3000 \\
        --drone-id quiver_001 \\
        --api-key YOUR_API_KEY \\
        --fc-connection serial:///dev/ttyAMA1:921600

Dependencies:
    python3 -m pip install --break-system-packages mavsdk aiohttp python-socketio[asyncio_client] psutil requests
"""

import argparse
import asyncio
import base64
import hashlib
import ipaddress
import json
import logging
import os
import platform
import re
import signal
import subprocess
import sys
import tempfile
import time
import threading
import zlib
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote
from companion_config import load_environment


# Load all files before configuration constants or parser defaults are defined.
CONFIG = load_environment()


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

def _configured_port(key, fallback):
    try:
        port = int(CONFIG.get(key, str(fallback)))
    except (ValueError, TypeError):
        raise SystemExit(f"{key} must be an integer from 1 to 65535") from None
    if not 1 <= port <= 65535:
        raise SystemExit(f"{key} must be from 1 to 65535")
    return port

# Optional imports with graceful fallback
try:
    import requests
except ImportError:
    requests = None

try:
    import psutil
except ImportError:
    psutil = None

try:
    import socketio
except ImportError:
    socketio = None

try:
    from mavsdk import System
    from mavsdk.ftp import FtpResult
except ImportError:
    System = None
    FtpResult = None

try:
    from aiohttp import web as aiohttp_web
except ImportError:
    aiohttp_web = None
    logging.getLogger("logs_ota").warning(
        "aiohttp not installed — Approach C (fast HTTP pull) disabled. "
        "Install with: python3 -m pip install --break-system-packages aiohttp"
    )

# ─── Logging ────────────────────────────────────────────────────────────────

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
)
logger = logging.getLogger("logs_ota")

# Every systemd unit the companion suite can install. Diagnostics reports the
# ones present on this Pi; remote log streaming is limited to these.
QUIVER_UNITS = (
    "quiver-hub-client",
    "mavlink-router",
    "telemetry-forwarder",
    "logs-ota",
    "hublink",
    "mission-planner",
    "go2rtc",
    "siyi-camera",
    "camera-stream",
    "tailscale-funnel",
)


# ArduPilot log names are plain file names.  Do not turn FC-provided listing
# values into local paths, URLs, or symlink escape opportunities.
_FC_LOG_FILENAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*\.(?:BIN|bin|LOG|log)$")


def _safe_fc_log_filename(filename: object) -> Optional[str]:
    """Return a safe FC log basename, or ``None`` for an unsafe listing value."""
    if not isinstance(filename, str):
        return None
    if filename != Path(filename).name or not _FC_LOG_FILENAME_RE.fullmatch(filename):
        return None
    return filename


def _cache_path_under_root(cache_root: Path, filename: object, temporary: bool = False) -> Path:
    """Build a validated cache path which cannot escape the configured cache root."""
    safe_name = _safe_fc_log_filename(filename)
    if safe_name is None:
        raise ValueError("unsafe FC log filename")
    root = cache_root.resolve(strict=False)
    candidate_name = f".{safe_name}.tmp" if temporary else safe_name
    candidate = (root / candidate_name).resolve(strict=False)
    try:
        candidate.relative_to(root)
    except ValueError as error:
        raise ValueError("FC log cache path escapes configured root") from error
    return candidate


# ─── Hub REST Client ────────────────────────────────────────────────────────

class HubClient:
    """
    REST client for communicating with Quiver Hub.
    Uses the same tRPC + REST API pattern as raspberry_pi_client.py.
    """

    def __init__(self, hub_url: str, drone_id: str, api_key: str):
        self.hub_url = hub_url.rstrip("/")
        self.drone_id = drone_id
        self.api_key = api_key
        self.session = requests.Session() if requests else None

    # ── tRPC helpers ─────────────────────────────────────────────────────

    def _trpc_query(self, procedure: str, input_data: dict) -> Optional[dict]:
        """Call a tRPC query endpoint (GET)."""
        if not self.session:
            logger.error("requests library not installed")
            return None
        try:
            url = f"{self.hub_url}/api/trpc/{procedure}"
            params = {"input": json.dumps({"json": input_data})}
            resp = self.session.get(url, params=params, timeout=15)
            resp.raise_for_status()
            return resp.json().get("result", {}).get("data", {}).get("json")
        except Exception as e:
            logger.error(f"tRPC query {procedure} failed: {e}")
            return None

    def _trpc_mutation(self, procedure: str, input_data: dict) -> Optional[dict]:
        """Call a tRPC mutation endpoint (POST)."""
        if not self.session:
            logger.error("requests library not installed")
            return None
        try:
            url = f"{self.hub_url}/api/trpc/{procedure}"
            resp = self.session.post(url, json={"json": input_data}, timeout=15)
            resp.raise_for_status()
            return resp.json().get("result", {}).get("data", {}).get("json")
        except Exception as e:
            logger.error(f"tRPC mutation {procedure} failed: {e}")
            return None

    def _rest_post(self, path: str, data: dict, timeout: int = 30) -> Optional[dict]:
        """Call a REST POST endpoint."""
        if not self.session:
            logger.error("requests library not installed")
            return None
        try:
            url = f"{self.hub_url}/api/rest/{path}"
            resp = self.session.post(url, json=data, timeout=timeout)
            resp.raise_for_status()
            return resp.json()
        except Exception as e:
            logger.error(f"REST POST {path} failed: {e}")
            return None

    # ── Job polling ──────────────────────────────────────────────────────

    def get_pending_jobs(self) -> List[dict]:
        """Fetch pending jobs from the Hub."""
        result = self._trpc_query("droneJobs.getPendingJobs", {
            "droneId": self.drone_id,
            "apiKey": self.api_key,
        })
        if result:
            return result.get("jobs", [])
        return []

    def acknowledge_job(self, job_id: int, locked_by: Optional[str] = None) -> bool:
        """Acknowledge a job with mutex lock. Returns False if already locked by another companion."""
        data: dict = {
            "jobId": job_id,
            "apiKey": self.api_key,
            "droneId": self.drone_id,
        }
        if locked_by:
            data["lockedBy"] = locked_by
        result = self._trpc_mutation("droneJobs.acknowledgeJob", data)
        if result is None:
            return False
        return result.get("success", False)

    def complete_job(self, job_id: int, success: bool, error_message: Optional[str] = None) -> bool:
        data: dict = {
            "jobId": job_id,
            "apiKey": self.api_key,
            "droneId": self.drone_id,
            "success": success,
        }
        if error_message is not None:
            data["errorMessage"] = error_message
        result = self._trpc_mutation("droneJobs.completeJob", data)
        return result is not None

    # ── FC log endpoints ─────────────────────────────────────────────────

    def report_fc_log_list(self, logs: List[dict]) -> bool:
        """Report discovered FC log files to the Hub."""
        result = self._rest_post("logs/fc-list", {
            "api_key": self.api_key,
            "drone_id": self.drone_id,
            "logs": logs,
        })
        return result is not None and result.get("success", False)

    def report_fc_log_progress(self, log_id: int, status: str, progress: int,
                                error_message: Optional[str] = None) -> bool:
        """Report FC log download progress."""
        result = self._rest_post("logs/fc-progress", {
            "api_key": self.api_key,
            "drone_id": self.drone_id,
            "log_id": log_id,
            "status": status,
            "progress": progress,
            "error_message": error_message,
        })
        return result is not None and result.get("success", False)

    def upload_fc_log(self, log_id: int, filename: str,
                       content: bytes, file_size: int) -> Optional[str]:
        """Upload a downloaded FC log file to the Hub.
        
        Uses multipart/form-data (no base64 overhead, ~33% faster).
        Falls back to base64 JSON if multipart endpoint is unavailable.
        """
        url = f"{self.hub_url}/api/rest/logs/fc-upload-multipart"
        try:
            resp = requests.post(url, data={
                "api_key": self.api_key,
                "drone_id": self.drone_id,
                "log_id": str(log_id),
                "filename": filename,
                "file_size": str(file_size),
            }, files={
                "file": (filename, content, "application/octet-stream"),
            }, timeout=300)  # Large files need generous timeout
            if resp.status_code == 200:
                result = resp.json()
                if result.get("success"):
                    return result.get("url")
            elif resp.status_code == 404:
                # Multipart endpoint not available, fall back to base64
                logger.warning("Multipart upload not available, falling back to base64")
            else:
                logger.error(f"Multipart upload failed: {resp.status_code} {resp.text[:200]}")
                return None
        except requests.exceptions.RequestException as e:
            logger.warning(f"Multipart upload error, falling back to base64: {e}")

        # Fallback: base64 JSON (legacy)
        encoded = base64.b64encode(content).decode("ascii")
        result = self._rest_post("logs/fc-upload", {
            "api_key": self.api_key,
            "drone_id": self.drone_id,
            "log_id": log_id,
            "filename": filename,
            "content": encoded,
            "file_size": file_size,
        }, timeout=300)
        if result and result.get("success"):
            return result.get("url")
        return None

    # ── Firmware endpoints ───────────────────────────────────────────────

    def report_firmware_progress(self, update_id: int, status: str,
                                  progress: int, flash_stage: Optional[str] = None,
                                  error_message: Optional[str] = None,
                                  firmware_version: Optional[str] = None) -> bool:
        """Report firmware flash progress."""
        data: dict = {
            "api_key": self.api_key,
            "drone_id": self.drone_id,
            "update_id": update_id,
            "status": status,
            "progress": progress,
        }
        if flash_stage:
            data["flash_stage"] = flash_stage
        if error_message:
            data["error_message"] = error_message
        if firmware_version:
            data["firmware_version"] = firmware_version
        result = self._rest_post("firmware/progress", data)
        return result is not None and result.get("success", False)

    # ── Diagnostics ──────────────────────────────────────────────────────

    def report_diagnostics(self, diag: dict) -> bool:
        """Report system diagnostics snapshot."""
        result = self._rest_post("diagnostics/report", {
            "api_key": self.api_key,
            "drone_id": self.drone_id,
            **diag,
        })
        return result is not None and result.get("success", False)


# ─── FC Log Directory HTML Parser ──────────────────────────────────────────

class _FCLogDirParser(HTMLParser):
    """
    Parse the HTML directory listing returned by ArduPilot net_webserver.
    Extracts filename, size, and modification time from the HTML table rows.
    
    Expected HTML row format:
      <tr><td><a href="00000042.BIN">00000042.BIN</a></td><td>2026-04-16 12:34</td><td>1234567</td></tr>
    """

    def __init__(self):
        super().__init__()
        self.entries: List[Dict[str, Any]] = []
        self._in_td = False
        self._in_a = False
        self._current_href: Optional[str] = None
        self._row_cells: List[str] = []
        self._current_text = ""

    def handle_starttag(self, tag: str, attrs: list):
        if tag == "tr":
            self._row_cells = []
        elif tag == "td":
            self._in_td = True
            self._current_text = ""
        elif tag == "a" and self._in_td:
            self._in_a = True
            for name, value in attrs:
                if name == "href":
                    self._current_href = value

    def handle_endtag(self, tag: str):
        if tag == "td" and self._in_td:
            self._in_td = False
            self._row_cells.append(self._current_text.strip())
            self._current_text = ""
        elif tag == "a":
            self._in_a = False
        elif tag == "tr" and len(self._row_cells) >= 3:
            name = self._row_cells[0]
            modtime = self._row_cells[1]
            size_str = self._row_cells[2]
            # Skip header row and parent directory
            if name in ("Name", "..", ".", ""):
                self._current_href = None
                return
            # Both the displayed name and href are untrusted controller input.
            # Keep only plain log basenames before either can reach a URL or a
            # local cache path.
            safe_name = _safe_fc_log_filename(name.rstrip("/"))
            safe_href = _safe_fc_log_filename(self._current_href or name)
            if safe_name is None or safe_href is None:
                logger.warning("Ignoring unsafe FC log listing entry: %r", name)
                self._current_href = None
                return
            # Parse size
            size = 0
            if size_str and size_str != "0":
                try:
                    if size_str.upper().endswith("M"):
                        size = int(size_str[:-1]) * 1_000_000
                    else:
                        size = int(size_str)
                except ValueError:
                    pass
            self.entries.append({
                "name": safe_name,
                "size": size,
                "type": "file",
                "modtime": modtime,
                "href": safe_href,
            })
            self._current_href = None

    def handle_data(self, data: str):
        if self._in_td:
            self._current_text += data


def parse_fc_log_directory(html: str) -> List[Dict[str, Any]]:
    """Parse ArduPilot net_webserver directory listing HTML into structured entries."""
    parser = _FCLogDirParser()
    parser.feed(html)
    return parser.entries


# ─── FC Log Syncer (HTTP-based) ────────────────────────────────────────────

class FCLogSyncer:
    """
    Background syncer that downloads FC log files from the ArduPilot
    net_webserver over HTTP and stores them locally on the companion computer.
    
    This avoids blocking the MAVLink TCP connection (which MAVFTP does)
    and provides fast local access for the dashboard.
    
    Safety: Only syncs when the drone is DISARMED.
    
    Local store layout:
      {log_store_dir}/
        manifest.json          – sync state for each file
        00000042.BIN           – cached log file
        00000043.BIN
        ...
    
    Manifest entry format:
      {
        "filename": "00000042.BIN",
        "remote_size": 1234567,
        "remote_modtime": "2026-04-16 12:34",
        "local_size": 1234567,
        "synced": true,
        "synced_at": "2026-04-16T13:00:00Z",
        "sha256": "abc123..."
      }
    """

    DEFAULT_FC_WEBSERVER_URL = CONFIG.get("FC_WEBSERVER_URL", "")
    DEFAULT_LOG_STORE_DIR = CONFIG.get("LOG_STORE_DIR", "/var/lib/quiver/fc_logs")
    LOGS_PATH = "/mnt/APM/LOGS/"
    MANIFEST_FILE = "manifest.json"
    SYNC_INTERVAL = 60  # seconds between sync cycles
    DOWNLOAD_CHUNK_SIZE = 65536  # 64KB chunks for streaming download
    MAX_DOWNLOAD_ATTEMPTS = 3  # Skip file after this many failed attempts
    ARM_STATE_TIMEOUT = 5
    ARM_STATE_TIMEOUT = 5

    def __init__(self, fc_webserver_url: str = None,
                 log_store_dir: str = None,
                 mavsdk_system=None):
        self.fc_url = (fc_webserver_url or self.DEFAULT_FC_WEBSERVER_URL).rstrip("/")
        self.log_store_dir = Path(log_store_dir or self.DEFAULT_LOG_STORE_DIR).expanduser().resolve(strict=False)
        self.mavsdk_system = mavsdk_system  # For arm-state checks
        self._manifest: Dict[str, dict] = {}
        self._syncing = False
        self._last_sync_time: Optional[float] = None
        self._last_sync_error: Optional[str] = None
        self._armed = False  # Assume disarmed until we know
        self._arm_state_known = False

    def _ensure_store_dir(self):
        """Create the local store directory if it doesn't exist."""
        self.log_store_dir.mkdir(parents=True, exist_ok=True)

    def _manifest_path(self) -> Path:
        return self.log_store_dir / self.MANIFEST_FILE

    def _load_manifest(self):
        """Load the sync manifest from disk."""
        path = self._manifest_path()
        if path.exists():
            try:
                with open(path, "r") as f:
                    self._manifest = json.load(f)
                logger.debug(f"Loaded manifest: {len(self._manifest)} entries")
            except (json.JSONDecodeError, OSError) as e:
                logger.warning(f"Failed to load manifest, starting fresh: {e}")
                self._manifest = {}
        else:
            self._manifest = {}

    def _save_manifest(self):
        """Persist the sync manifest to disk."""
        try:
            with open(self._manifest_path(), "w") as f:
                json.dump(self._manifest, f, indent=2)
        except OSError as e:
            logger.error(f"Failed to save manifest: {e}")

    async def _check_arm_state(self) -> bool:
        """
        Check if the drone is armed via MAVSDK telemetry.
        Returns True if DISARMED (safe to sync), False if ARMED.
        """
        if self.mavsdk_system is None:
            logger.warning("Arm state unavailable; refusing FC log sync")
            self._arm_state_known = False
            return False
        stream = None
        try:
            stream = self.mavsdk_system.telemetry.armed()
            armed = await asyncio.wait_for(anext(stream), timeout=self.ARM_STATE_TIMEOUT)
            self._armed = armed
            self._arm_state_known = isinstance(armed, bool)
            return armed is False  # Unknown/non-boolean samples are not DISARMED
        except Exception as e:
            logger.debug(f"Arm state check failed: {e}")
            self._arm_state_known = False
            # A historical sample cannot authorize a new filesystem action.
            return False
        finally:
            close = getattr(stream, "aclose", None)
            if close:
                try:
                    await close()
                except Exception:
                    pass

    async def _fetch_directory_listing(self) -> Optional[List[Dict[str, Any]]]:
        """Fetch and parse the FC log directory listing via HTTP."""
        return await asyncio.to_thread(self._fetch_directory_listing_blocking)

    def _fetch_directory_listing_blocking(self) -> Optional[List[Dict[str, Any]]]:
        """Blocking listing transaction; invoke only through ``asyncio.to_thread``."""
        url = f"{self.fc_url}{self.LOGS_PATH}"
        try:
            if not requests:
                logger.error("requests library not installed")
                return None
            # Use a short timeout — FC webserver can be slow
            resp = requests.get(url, timeout=10)
            resp.raise_for_status()
            content_type = resp.headers.get("Content-Type", "")
            if "text/html" not in content_type:
                logger.warning(f"Unexpected content-type from FC: {content_type}")
                return None
            entries = parse_fc_log_directory(resp.text)
            # Filter to only .BIN and .log files
            log_entries = [
                e for e in entries
                if e["type"] == "file" and (
                    e["name"].upper().endswith(".BIN") or
                    e["name"].lower().endswith(".log")
                )
            ]
            logger.info(f"FC webserver: found {len(log_entries)} log file(s) "
                        f"(of {len(entries)} total entries)")
            return log_entries
        except requests.exceptions.ConnectionError:
            logger.debug(f"FC webserver not reachable at {url}")
            return None
        except requests.exceptions.Timeout:
            logger.debug(f"FC webserver timeout at {url}")
            return None
        except Exception as e:
            logger.error(f"Failed to fetch FC log directory: {e}")
            return None

    def _is_skipped(self, filename: str) -> bool:
        """Check if a file has been permanently skipped after too many failures."""
        entry = self._manifest.get(filename, {})
        return entry.get("skipped", False)

    def _record_attempt(self, filename: str, success: bool, error: str = None):
        """Record a download attempt in the manifest. Marks as skipped after MAX_DOWNLOAD_ATTEMPTS failures."""
        entry = self._manifest.setdefault(filename, {})
        attempts = entry.get("attempts", 0)
        if success:
            entry["attempts"] = 0
            entry["skipped"] = False
            entry["skip_reason"] = None
        else:
            attempts += 1
            entry["attempts"] = attempts
            entry["last_error"] = error or "unknown"
            if attempts >= self.MAX_DOWNLOAD_ATTEMPTS:
                entry["skipped"] = True
                entry["skip_reason"] = (f"Failed {attempts} times, last error: "
                                         f"{error or 'unknown'}")
                logger.warning(
                    f"Permanently skipping {filename} after {attempts} failed attempts "
                    f"(reason: {error or 'unknown'}). "
                    f"Delete the 'skipped' key in manifest.json to retry.")
            else:
                logger.info(f"Download attempt {attempts}/{self.MAX_DOWNLOAD_ATTEMPTS} "
                            f"failed for {filename}: {error or 'unknown'}")
        self._save_manifest()

    def reset_skipped(self, filename: str = None):
        """Reset skip status for a specific file or all files. Call to retry previously skipped files."""
        if filename:
            entry = self._manifest.get(filename)
            if entry:
                entry["skipped"] = False
                entry["attempts"] = 0
                entry["skip_reason"] = None
                logger.info(f"Reset skip status for {filename}")
        else:
            for fn, entry in self._manifest.items():
                if entry.get("skipped"):
                    entry["skipped"] = False
                    entry["attempts"] = 0
                    entry["skip_reason"] = None
            logger.info("Reset skip status for all files")
        self._save_manifest()

    async def _download_log_file(self, entry: Dict[str, Any]) -> bool:
        """
        Download a single log file from the FC webserver to local store.
        The blocking ``requests`` stream is in a worker thread while this
        coroutine remains able to abort when a fresh arm sample is unsafe.
        """
        filename = _safe_fc_log_filename(entry.get("name"))
        href = _safe_fc_log_filename(entry.get("href"))
        if filename is None or href is None:
            logger.error("Refusing unsafe FC log filename or href")
            return False

        try:
            local_path = _cache_path_under_root(self.log_store_dir, filename)
            tmp_path = _cache_path_under_root(self.log_store_dir, filename, temporary=True)
        except ValueError as error:
            logger.error("Refusing unsafe FC log cache operation: %s", error)
            return False

        try:
            logger.info(f"Downloading {filename} from FC webserver...")
            if not await self._check_arm_state():
                raise RuntimeError("arm state is not freshly DISARMED")

            cancelled = threading.Event()
            checkpoint_requested = threading.Event()
            checkpoint_approved = threading.Event()
            worker = asyncio.create_task(asyncio.to_thread(
                self._download_log_file_blocking, href, tmp_path, local_path,
                cancelled, checkpoint_requested, checkpoint_approved))
            while not worker.done():
                # The worker pauses before every additional 4 MiB.  The check
                # happens here, on the asyncio/MAVSDK side, rather than in a
                # worker thread, and unknown telemetry never releases it.
                if checkpoint_requested.is_set():
                    checkpoint_requested.clear()
                    if not await self._check_arm_state():
                        cancelled.set()
                    checkpoint_approved.set()
                await asyncio.sleep(0.02)
            file_size, file_hash = await worker

            logger.info(f"Downloaded {filename}: {file_size} bytes, "
                        f"SHA-256: {file_hash[:16]}...")

            # Update manifest
            self._manifest[filename] = {
                "filename": filename,
                "remote_size": entry.get("size", 0) or file_size,
                "remote_modtime": entry.get("modtime", ""),
                "local_size": file_size,
                "synced": True,
                "synced_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "sha256": file_hash,
                "attempts": 0,
                "skipped": False,
                "skip_reason": None,
            }
            self._save_manifest()
            self._record_attempt(filename, True)
            return True

        except Exception as e:
            logger.error(f"Failed to download {filename}: {e}")
            try:
                tmp_path.unlink()
            except OSError:
                pass
            self._record_attempt(filename, False, str(e))
            return False

    def _download_log_file_blocking(self, href: str, tmp_path: Path,
                                    local_path: Path, cancelled: threading.Event,
                                    checkpoint_requested: threading.Event,
                                    checkpoint_approved: threading.Event) -> Tuple[int, str]:
        """Run the full HTTP stream transaction in a worker thread."""
        url = f"{self.fc_url}{self.LOGS_PATH}{quote(href, safe='')}"
        resp = requests.get(url, stream=True, timeout=(10, 600))
        try:
            resp.raise_for_status()
            sha256 = hashlib.sha256()
            downloaded = 0
            next_arm_check = 4 * 1024 * 1024
            with open(tmp_path, "wb") as handle:
                for chunk in resp.iter_content(chunk_size=self.DOWNLOAD_CHUNK_SIZE):
                    if cancelled.is_set():
                        raise RuntimeError("download cancelled by arm-state guard")
                    offset = 0
                    while offset < len(chunk):
                        until_check = next_arm_check - downloaded
                        take = min(len(chunk) - offset, until_check)
                        piece = chunk[offset:offset + take]
                        if piece:
                            handle.write(piece)
                            sha256.update(piece)
                            downloaded += len(piece)
                            offset += len(piece)
                        if downloaded == next_arm_check:
                            checkpoint_approved.clear()
                            checkpoint_requested.set()
                            # No decision is a denial: the asyncio arm sample
                            # must arrive within the bounded safety window.
                            if not checkpoint_approved.wait(timeout=10):
                                raise RuntimeError("arm-state checkpoint timed out")
                            if cancelled.is_set():
                                raise RuntimeError("download cancelled by arm-state guard")
                            next_arm_check += 4 * 1024 * 1024
            if cancelled.is_set():
                raise RuntimeError("download cancelled by arm-state guard")
            tmp_path.replace(local_path)
            return local_path.stat().st_size, sha256.hexdigest()
        finally:
            resp.close()

    def _needs_sync(self, entry: Dict[str, Any]) -> bool:
        """
        Determine if a remote file needs to be downloaded.
        Checks: not in manifest, size mismatch, or modtime changed.
        """
        filename = _safe_fc_log_filename(entry.get("name"))
        if filename is None:
            return False
        existing = self._manifest.get(filename)
        if not existing:
            return True
        if not existing.get("synced"):
            return True
        # Check if local file actually exists
        try:
            local_path = _cache_path_under_root(self.log_store_dir, filename)
        except ValueError:
            return False
        if not local_path.exists():
            return True
        # Check size mismatch (if remote reports size > 0)
        remote_size = entry.get("size", 0)
        if remote_size > 0 and existing.get("local_size", 0) != remote_size:
            return True
        # Check modtime change
        remote_modtime = entry.get("modtime", "")
        if remote_modtime and existing.get("remote_modtime") != remote_modtime:
            return True
        return False

    async def sync_once(self, download: bool = False) -> Dict[str, Any]:
        """
        Run a single sync cycle:
          1. Check arm state (skip if armed)
          2. Fetch directory listing from FC webserver
          3. Update manifest with discovered files
          4. If download=True, download any new/changed files
        
        Args:
            download: If True, download new/changed files from FC.
                      If False (default), only scan and update the manifest.
                      The background loop uses download=False.
                      User-triggered "Scan FC" uses download=True.
        
        Returns a summary dict.
        """
        self._syncing = True
        summary = {
            "started_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "fc_reachable": False,
            "armed": self._armed,
            "files_found": 0,
            "files_synced": 0,
            "files_skipped": 0,
            "files_failed": 0,
            "error": None,
        }

        try:
            # Safety check
            if not await self._check_arm_state():
                summary["armed"] = True
                summary["error"] = (
                    "Drone is ARMED — skipping sync for safety"
                    if getattr(self, "_arm_state_known", False) and self._armed
                    else "Arm state unknown (no FC telemetry yet) — skipping sync for safety"
                )
                logger.info(summary["error"])
                return summary

            summary["armed"] = False

            # Fetch directory listing
            entries = await self._fetch_directory_listing()
            if entries is None:
                summary["error"] = "FC webserver not reachable"
                return summary

            summary["fc_reachable"] = True
            summary["files_found"] = len(entries)

            # Update manifest with discovered files (even if not downloading)
            for entry in entries:
                filename = entry["name"]
                if filename not in self._manifest:
                    self._manifest[filename] = {
                        "filename": filename,
                        "remote_size": entry.get("size", 0),
                        "remote_modtime": entry.get("modtime", ""),
                        "local_size": 0,
                        "synced": False,
                        "synced_at": None,
                        "sha256": None,
                    }

            # Download new/changed files (only if explicitly requested)
            if download:
                for entry in entries:
                    filename = entry["name"]

                    # Skip files that have exceeded retry limit
                    if self._is_skipped(filename):
                        summary["files_skipped"] += 1
                        continue

                    if not self._needs_sync(entry):
                        summary["files_skipped"] += 1
                        continue

                    # Re-check arm state before each download
                    if not await self._check_arm_state():
                        summary["armed"] = True
                        summary["error"] = "Drone ARMED during sync — stopping"
                        logger.warning(summary["error"])
                        break

                    if await self._download_log_file(entry):
                        summary["files_synced"] += 1
                    else:
                        summary["files_failed"] += 1
            else:
                # Scan-only mode: count files needing sync without downloading
                for entry in entries:
                    filename = entry["name"]
                    if self._is_skipped(filename):
                        summary["files_skipped"] += 1
                    elif self._needs_sync(entry):
                        summary["files_skipped"] += 1  # Needs sync but not downloading
                    else:
                        summary["files_skipped"] += 1

            self._save_manifest()
            self._last_sync_time = time.time()
            self._last_sync_error = summary.get("error")

        except Exception as e:
            summary["error"] = str(e)
            logger.error(f"Sync cycle failed: {e}")
            self._last_sync_error = str(e)
        finally:
            self._syncing = False

        return summary

    async def run_sync_loop(self, running_flag):
        """
        Background loop that periodically scans FC logs (scan-only, no downloads).
        
        Downloads are only triggered by user action ("Scan FC" button) which
        calls sync_once(download=True). This loop only updates the manifest
        with the current file listing so the dashboard shows accurate info.
        
        Args:
            running_flag: callable that returns True while the service is running
        """
        self._ensure_store_dir()
        self._load_manifest()

        logger.info(f"FCLogSyncer started (scan-only) — store: {self.log_store_dir}, "
                    f"FC: {self.fc_url}")

        # The FC connection is handed over moments after start; a scan before
        # that can only report "arm state unknown", so give it up to 30 s.
        for _ in range(30):
            if self.mavsdk_system is not None or not running_flag():
                break
            await asyncio.sleep(1)

        while running_flag():
            try:
                # Scan-only: download=False means we only list files, not download them
                summary = await self.sync_once(download=False)
                if summary.get("error"):
                    logger.debug(f"Scan summary: {summary}")
                elif summary["files_found"] > 0:
                    logger.debug(
                        f"Scan complete: {summary['files_found']} files on FC, "
                        f"{summary['files_skipped']} in manifest")
                else:
                    logger.debug(f"Scan: FC not reachable or no files found")
            except Exception as e:
                logger.error(f"Sync loop error: {e}")

            await asyncio.sleep(self.SYNC_INTERVAL)

    def get_cached_logs(self) -> List[Dict[str, Any]]:
        """
        Return the list of all known logs from the manifest.
        Used by scan_fc_logs job handler (instant, no FC access needed).
        """
        logs = []
        for filename, entry in sorted(self._manifest.items()):
            safe_name = _safe_fc_log_filename(filename)
            if safe_name:
                local_path = _cache_path_under_root(self.log_store_dir, safe_name)
                logs.append({
                    "remote_path": f"/APM/LOGS/{safe_name}",
                    "filename": safe_name,
                    "file_size": entry.get("local_size", 0) or entry.get("remote_size", 0),
                    "synced": entry.get("synced", False) and local_path.exists(),
                    "synced_at": entry.get("synced_at"),
                    "sha256": entry.get("sha256"),
                    "remote_modtime": entry.get("remote_modtime", ""),
                })
        return logs

    def get_local_file_path(self, filename: str) -> Optional[Path]:
        """
        Return the local path for a cached log file, or None if not synced.
        """
        entry = self._manifest.get(filename)
        if not entry or not entry.get("synced"):
            return None
        try:
            path = _cache_path_under_root(self.log_store_dir, filename)
        except ValueError:
            return None
        return path if path.exists() else None

    def get_status(self) -> Dict[str, Any]:
        """Return syncer status for diagnostics."""
        total = len(self._manifest)
        synced = sum(1 for e in self._manifest.values() if e.get("synced"))
        return {
            "fc_webserver_url": self.fc_url,
            "log_store_dir": str(self.log_store_dir),
            "total_logs": total,
            "synced_logs": synced,
            "pending_logs": total - synced,
            "syncing": self._syncing,
            "last_sync_time": self._last_sync_time,
            "last_sync_error": self._last_sync_error,
            "armed": self._armed,
        }


# ─── MAVFTP Operations ──────────────────────────────────────────────────────

class MavFtpClient:
    """
    Wraps MAVSDK FTP plugin for file operations on the flight controller.
    
    MAVSDK's FTP plugin provides:
      - list_directory()  → list files in a directory
      - download()        → download a file from FC to local path
      - upload()          → upload a file from local path to FC
      - rename()          → rename a file on FC
      - remove_file()     → delete a file on FC
    
    ArduPilot MAVFTP paths:
      - /APM/LOGS/         → flight logs (.BIN files)
      - /APM/              → root of the SD card
      - @ROMFS/            → read-only filesystem (parameters, scripts)
    
    Firmware flash convention:
      1. Upload firmware as  ardupilot.abin  to /APM/
      2. FC renames to       ardupilot-verify.abin  (CRC check)
      3. FC renames to       ardupilot-flash.abin   (flashing)
      4. FC renames to       ardupilot-flashed.abin (success)
      If any stage fails, the file may remain or be deleted.
    """

    def __init__(self, connection_string: str):
        self.connection_string = connection_string
        self.system: Optional[Any] = None
        self._connected = False

    async def connect(self) -> bool:
        """Connect to the flight controller via MAVSDK."""
        if System is None:
            logger.error("MAVSDK not installed. Run: python3 -m pip install --break-system-packages mavsdk")
            return False

        try:
            self.system = System(**mavsdk_identity("LOGS_OTA", 50052, 246))
            logger.info(f"Connecting to FC: {self.connection_string}")
            await self.system.connect(system_address=self.connection_string)

            # Wait for connection with timeout (15s prevents hanging
            # if FC is powered off or serial cable is disconnected)
            logger.info("Waiting for FC heartbeat (15s timeout)...")
            try:
                async with asyncio.timeout(15):
                    async for state in self.system.core.connection_state():
                        if state.is_connected:
                            logger.info("Connected to flight controller")
                            self._connected = True
                            break
            except (asyncio.TimeoutError, TimeoutError):
                logger.warning("No FC heartbeat within 15s")
                return False
            return True
        except Exception as e:
            logger.error(f"Failed to connect to FC: {e}")
            return False

    @property
    def connected(self) -> bool:
        return self._connected and self.system is not None

    async def list_directory(self, remote_path: str) -> List[dict]:
        """
        List files in a directory on the FC SD card.
        
        MAVSDK's list_directory() returns a ListDirectoryData object with:
          - .dirs:  list of directory name strings
          - .files: list of file name strings
        
        We normalise this into a flat list of dicts for downstream consumers:
          [{"name": "00000042.BIN", "size": 0, "type": "file"}, ...]
        
        Note: MAVFTP list_directory does not return file sizes; size is always 0.
        """
        if not self.connected:
            raise RuntimeError("Not connected to FC")

        try:
            result = await self.system.ftp.list_directory(remote_path)
            entries = []

            # result is a ListDirectoryData(dirs=[...], files=[...])
            # Access .dirs and .files attributes
            dirs_list = getattr(result, 'dirs', None) or []
            files_list = getattr(result, 'files', None) or []

            for dir_name in dirs_list:
                name = str(dir_name).strip()
                if name and name not in ('.', '..'):
                    entries.append({
                        "name": name,
                        "size": 0,
                        "type": "directory",
                    })

            for file_name in files_list:
                name = str(file_name).strip()
                if name:
                    entries.append({
                        "name": name,
                        "size": 0,
                        "type": "file",
                    })

            logger.info(f"Listed {remote_path}: {len(dirs_list)} dirs, {len(files_list)} files")
            return entries
        except Exception as e:
            logger.error(f"Failed to list directory {remote_path}: {e}")
            raise

    async def download_file(self, remote_path: str, local_path: str,
                             progress_callback=None) -> bool:
        """
        Download a file from the FC via MAVFTP.
        
        Args:
            remote_path: Path on FC (e.g., /APM/LOGS/00000042.BIN)
            local_path: Local path to save the file
            progress_callback: async callable(bytes_downloaded, total_bytes)
        """
        if not self.connected:
            raise RuntimeError("Not connected to FC")

        try:
            logger.info(f"Downloading {remote_path} → {local_path}")
            
            # Ensure the destination directory exists
            os.makedirs(os.path.dirname(local_path) or '.', exist_ok=True)
            
            # MAVSDK download() is an async generator that yields ProgressData
            # It requires: remote_file_path, local_dir, use_burst
            local_dir = os.path.dirname(local_path) or '.'
            
            async for progress_data in self.system.ftp.download(
                remote_path, local_dir, use_burst=True
            ):
                if progress_callback and progress_data:
                    await progress_callback(
                        progress_data.bytes_transferred,
                        progress_data.total_bytes
                    )
            
            # MAVSDK downloads to local_dir using the remote filename
            # Check if the file landed with the original remote filename
            remote_filename = os.path.basename(remote_path)
            downloaded_path = os.path.join(local_dir, remote_filename)
            
            # If the caller wants a different local name, rename
            if downloaded_path != local_path and os.path.exists(downloaded_path):
                os.rename(downloaded_path, local_path)
            
            if os.path.exists(local_path):
                file_size = os.path.getsize(local_path)
                logger.info(f"Download complete: {file_size} bytes")
                if progress_callback:
                    await progress_callback(file_size, file_size)
                return True
            else:
                logger.error(f"Download completed but file not found at {local_path}")
                return False

        except Exception as e:
            logger.error(f"MAVFTP download failed for {remote_path}: {e}")
            raise

    async def upload_file(self, local_path: str, remote_dir: str,
                           progress_callback=None) -> bool:
        """
        Upload a file to the FC via MAVFTP.
        
        MAVSDK's ftp.upload() is an async generator that yields ProgressData,
        similar to ftp.download(). The file is placed in remote_dir with its
        original local filename preserved.
        
        Args:
            local_path: Local file path (filename is preserved on the FC)
            remote_dir: Destination directory on FC (e.g., "/APM/")
            progress_callback: async callable(bytes_uploaded, total_bytes)
        """
        if not self.connected:
            raise RuntimeError("Not connected to FC")

        try:
            file_size = os.path.getsize(local_path)
            local_filename = os.path.basename(local_path)
            logger.info(f"Uploading {local_path} → {remote_dir}{local_filename} ({file_size} bytes)")

            # MAVSDK ftp.upload() is an async generator yielding ProgressData
            async for progress_data in self.system.ftp.upload(
                local_path, remote_dir
            ):
                if progress_callback and progress_data:
                    await progress_callback(
                        progress_data.bytes_transferred,
                        progress_data.total_bytes
                    )

            logger.info("Upload complete")
            if progress_callback:
                await progress_callback(file_size, file_size)
            return True

        except Exception as e:
            logger.error(f"MAVFTP upload failed: {e}")
            raise

    async def ensure_ready(self, retries: int = 3, delay: float = 3.0) -> bool:
        """Ensure the FTP client is connected and ready for operations.
        
        After MAVSDK gRPC restarts or MAVFTP sequence corruption, the FTP
        plugin may need a fresh connection. This method checks connectivity
        and reconnects with a delay if needed.
        
        Args:
            retries: Number of reconnection attempts.
            delay: Seconds to wait between attempts (gives MAVSDK time to settle).
        
        Returns:
            True if the FTP client is ready, False otherwise.
        """
        if self.connected:
            # Quick health check: try a lightweight FTP operation
            try:
                await self.system.ftp.list_directory("/APM/")
                return True
            except Exception as e:
                logger.warning(f"FTP health check failed: {e} — will reconnect")
                self._connected = False

        for attempt in range(1, retries + 1):
            logger.info(f"FTP reconnect attempt {attempt}/{retries} "
                        f"(waiting {delay}s for MAVSDK to settle)...")
            await asyncio.sleep(delay)
            try:
                success = await self.connect()
                if success:
                    logger.info("FTP reconnected successfully")
                    return True
            except Exception as e:
                logger.warning(f"FTP reconnect attempt {attempt} failed: {e}")

        logger.error(f"FTP reconnection failed after {retries} attempts")
        return False

    async def file_exists(self, remote_path: str) -> bool:
        """Check if a file exists on the FC by listing its parent directory."""
        try:
            parent = "/".join(remote_path.rstrip("/").split("/")[:-1]) or "/"
            filename = remote_path.rstrip("/").split("/")[-1]
            entries = await self.list_directory(parent)
            return any(e["name"] == filename for e in entries)
        except Exception:
            return False

    async def remove_file(self, remote_path: str) -> bool:
        """Remove a file on the FC."""
        if not self.connected:
            raise RuntimeError("Not connected to FC")
        try:
            await self.system.ftp.remove_file(remote_path)
            return True
        except Exception as e:
            logger.error(f"Failed to remove {remote_path}: {e}")
            return False


# ─── Job Handlers ────────────────────────────────────────────────────────────

class LogsOtaJobHandler:
    """
    Handles scan_fc_logs, download_fc_log, and flash_firmware jobs.
    
    When an FCLogSyncer is available, scan and download operations use the
    local cache (fast, no FC access needed). Falls back to MAVFTP if the
    syncer is not available or the file isn't cached yet.
    """

    # FC web server paths for HTTP-based monitoring
    FC_APM_PATH = "/mnt/APM/"
    HTTP_TIMEOUT = 5  # seconds for HTTP HEAD/GET during flash monitoring

    # Firmware HTTP server (Approach C: FC pulls firmware from companion Pi)
    FIRMWARE_SERVER_PORT = _configured_port("FIRMWARE_SERVER_PORT", 8070)
    # Port for the lightweight firmware HTTP server; its companion FC parameter
    # file is rendered separately by companion_config.py render-fc-params.
    FIRMWARE_SERVER_ACK_TIMEOUT = 300  # max seconds to wait for FC to pull firmware
    ARM_STATE_TIMEOUT = 5  # bounded fresh telemetry sample before each hazardous action

    def __init__(self, hub: HubClient, ftp: MavFtpClient,
                 log_syncer: Optional['FCLogSyncer'] = None,
                 log_path: str = "/APM/LOGS"):
        self.hub = hub
        self.ftp = ftp
        self.log_syncer = log_syncer
        self.log_path = log_path
        # Derive FC web server URL from log_syncer if available
        self.fc_url = log_syncer.fc_url if log_syncer else None
        # Firmware server state (Approach C)
        self._fw_server_runner = None
        self._fw_serve_path = None  # path to firmware file being served
        self._fw_serve_size = 0
        self._fw_serve_downloaded = False  # set True when FC acks download
        self._fw_serve_bytes_sent = 0  # progress only; never delivery proof
        self._fw_download_requested = False
        self._fw_download_response_size = 0
        self._approved_fc_ip: Optional[str] = None

    @staticmethod
    def _configured_fc_ip() -> Optional[str]:
        """Return the configured unicast IPv4 FC peer, refusing invalid config."""
        configured = CONFIG.get("FC_IP", "").strip()
        try:
            address = ipaddress.ip_address(configured)
        except ValueError:
            return None
        if address.version != 4 or address.is_unspecified or address.is_multicast or address.is_loopback or address.is_reserved:
            return None
        return str(address)

    async def _require_fresh_disarmed(self, context: str) -> Tuple[bool, str]:
        """Get one fresh bounded arm sample; unknown telemetry is never safe."""
        if not self.ftp.connected or not self.ftp.system:
            return False, f"Cannot {context}: MAVSDK FC connection is unavailable"

        stream = None
        try:
            stream = self.ftp.system.telemetry.armed()
            armed = await asyncio.wait_for(anext(stream), timeout=self.ARM_STATE_TIMEOUT)
            if armed is not False:
                return False, f"Cannot {context}: FC is ARMED or arm state is UNKNOWN"
            return True, ""
        except asyncio.TimeoutError:
            return False, f"Cannot {context}: arm-state telemetry timed out"
        except Exception as error:
            return False, f"Cannot {context}: arm-state telemetry unavailable ({error})"
        finally:
            close = getattr(stream, "aclose", None)
            if close:
                try:
                    await close()
                except Exception:
                    pass

    @staticmethod
    def _extract_abin_git_hash(abin_path: str) -> Optional[str]:
        """
        Extract git version hash from .abin file header.
        
        The first two lines of an .abin file contain:
          git version: d940850...
          MD5: 3703b33f...
        
        Returns the git hash string (e.g. 'd940850') or None if not found.
        """
        try:
            with open(abin_path, 'rb') as f:
                # Read first 512 bytes — header is in the first ~100 bytes
                header = f.read(512)
            # Try to decode as text (header is ASCII)
            try:
                header_text = header.decode('ascii', errors='replace')
            except Exception:
                return None
            for line in header_text.split('\n'):
                line = line.strip()
                if line.lower().startswith('git version:'):
                    git_hash = line.split(':', 1)[1].strip()
                    # Clean up — take first word (hash may be followed by other data)
                    git_hash = git_hash.split()[0] if git_hash else None
                    if git_hash:
                        logger.info(f"Extracted git hash from .abin header: {git_hash}")
                        return git_hash
            logger.warning("No 'git version:' line found in .abin header")
            return None
        except Exception as e:
            logger.warning(f"Failed to read .abin header: {e}")
            return None

    async def _query_autopilot_version(self) -> Optional[dict]:
        """
        Query AUTOPILOT_VERSION via MAVSDK after FC reboot.
        
        Returns dict with:
          - flight_sw_version: int (build number)
          - flight_custom_version: str (git hash from flight_custom_version bytes)
          - os_custom_version: str (git hash from os_custom_version bytes)
          - board_version: int
        Or None if query fails.
        """
        if not self.ftp.connected or not self.ftp.system:
            logger.warning("Cannot query AUTOPILOT_VERSION — MAVSDK not connected")
            return None

        try:
            # MAVSDK info plugin provides get_version() and get_flight_information()
            version = await asyncio.wait_for(
                self.ftp.system.info.get_version(),
                timeout=10
            )
            # version is a Version object with:
            #   flight_sw_major, flight_sw_minor, flight_sw_patch
            #   os_sw_major, os_sw_minor, os_sw_patch
            #   flight_custom_version (str), os_custom_version (str)
            result = {
                "flight_sw_version": f"{version.flight_sw_major}.{version.flight_sw_minor}.{version.flight_sw_patch}",
                "flight_custom_version": getattr(version, 'flight_custom_version', ''),
                "os_custom_version": getattr(version, 'os_custom_version', ''),
            }
            logger.info(f"AUTOPILOT_VERSION: sw={result['flight_sw_version']}, "
                        f"git={result['flight_custom_version']}")
            return result
        except asyncio.TimeoutError:
            logger.warning("AUTOPILOT_VERSION query timed out (10s)")
            return None
        except Exception as e:
            logger.warning(f"Failed to query AUTOPILOT_VERSION: {e}")
            return None

    @staticmethod
    def _convert_apj_to_abin(apj_data: bytes, output_path: str) -> None:
        """
        Convert an ArduPilot .apj firmware file to .abin format for OTA SD card flash.

        .apj is a JSON file containing:
          - "image": base64-encoded, zlib-compressed raw firmware binary
          - "git_identity": short git hash of the build
          - "board_id", "summary", etc.

        .abin is a text header + raw binary:
          Line 1: "git version: <githash>"
          Line 2: "MD5: <md5 of raw binary>"
          Line 3: "--"
          Followed by: raw firmware binary bytes

        The ArduPilot bootloader verifies the MD5 checksum before flashing.

        Raises:
            ValueError: If the .apj file is invalid or missing required fields.
            zlib.error: If the firmware image is corrupted.
        """
        try:
            apj = json.loads(apj_data)
        except (json.JSONDecodeError, UnicodeDecodeError) as e:
            raise ValueError(f"Invalid .apj file: not valid JSON — {e}")

        if apj.get("magic") != "APJFWv1":
            raise ValueError(
                f"Invalid .apj file: expected magic 'APJFWv1', "
                f"got '{apj.get('magic', '<missing>')}'")

        image_b64 = apj.get("image")
        if not image_b64:
            raise ValueError("Invalid .apj file: missing 'image' field")

        # Decode and decompress the firmware binary
        try:
            compressed = base64.b64decode(image_b64)
            raw_bin = zlib.decompress(compressed)
        except Exception as e:
            raise ValueError(f"Failed to decode/decompress .apj image: {e}")

        expected_size = apj.get("image_size")
        if expected_size is not None and len(raw_bin) != expected_size:
            raise ValueError(
                f".apj image_size mismatch: header says {expected_size}, "
                f"decompressed {len(raw_bin)} bytes")

        # Build the .abin file: text header + raw binary
        git_hash = apj.get("git_identity", "unknown")
        md5_hex = hashlib.md5(raw_bin).hexdigest()

        with open(output_path, "wb") as f:
            f.write(f"git version: {git_hash}\n".encode())
            f.write(f"MD5: {md5_hex}\n".encode())
            f.write(b"--\n")
            f.write(raw_bin)

        board = apj.get("summary", "unknown")
        logger.info(
            f"Converted .apj → .abin: board={board}, git={git_hash}, "
            f"size={len(raw_bin)} bytes, md5={md5_hex[:16]}...")

    def _http_file_exists(self, filename: str) -> Optional[bool]:
        """Check if a file exists on the FC via HTTP GET (range 0-0). Returns None if HTTP unavailable.
        
        Note: ArduPilot net_webserver.lua only supports GET, not HEAD.
        We use a Range header to avoid downloading the full file.
        """
        if not self.fc_url or not requests:
            return None
        try:
            url = f"{self.fc_url}{self.FC_APM_PATH}{filename}"
            resp = requests.get(url, headers={"Range": "bytes=0-0"},
                                timeout=self.HTTP_TIMEOUT, stream=True)
            resp.close()
            # 200 (full file) or 206 (partial content) both mean file exists
            return resp.status_code in (200, 206)
        except Exception:
            return None

    def _http_fc_reachable(self) -> bool:
        """Ping the FC web server root to check if it's online (e.g., after reboot).
        
        Note: ArduPilot net_webserver.lua only supports GET, not HEAD. The root
        page is a short listing, so read it whole: hanging up while the Lua
        script is still sending leaves it writing to a closed socket.
        """
        if not self.fc_url or not requests:
            return False
        try:
            resp = requests.get(self.fc_url, timeout=self.HTTP_TIMEOUT)
            return resp.status_code == 200
        except Exception:
            return False

    # ── Approach C: Firmware HTTP Server (FC pulls from Pi) ──────────────

    async def _start_firmware_server(self, firmware_path: str) -> bool:
        """
        Start a lightweight aiohttp server that serves the firmware file.

        The FC's firmware_puller.lua script polls GET /firmware/status and
        downloads the file via GET /firmware/download. When the FC sends
        GET /firmware/ack, we know the download completed.

        Returns True if server started successfully, False otherwise.
        """
        if not aiohttp_web:
            logger.warning("aiohttp not available — cannot start firmware server")
            return False

        self._approved_fc_ip = self._configured_fc_ip()
        if self._approved_fc_ip is None:
            logger.error("Refusing firmware server: FC_IP must be a configured unicast IPv4 address")
            return False

        self._fw_serve_path = firmware_path
        self._fw_serve_size = os.path.getsize(firmware_path)
        self._fw_serve_downloaded = False
        self._fw_serve_bytes_sent = 0
        self._fw_download_requested = False
        self._fw_download_response_size = 0

        def approved_peer(request) -> bool:
            peer = request.remote
            if peer != self._approved_fc_ip:
                logger.warning("Rejected firmware HTTP request from unapproved peer %r", peer)
                return False
            return True

        async def handle_status(request):
            """GET /firmware/status — FC polls this to check for available firmware."""
            if not approved_peer(request):
                raise aiohttp_web.HTTPForbidden(text="firmware service restricted to configured FC_IP")
            if self._fw_serve_path and os.path.exists(self._fw_serve_path):
                return aiohttp_web.json_response({
                    "ready": True,
                    "filename": "ardupilot.abin",
                    "size": self._fw_serve_size,
                })
            return aiohttp_web.json_response({"ready": False})

        async def handle_download(request):
            """GET /firmware/download — FC downloads the firmware binary.
            
            Serves the entire file as a single Response body instead of
            streaming. This lets the OS TCP stack handle flow control
            natively — the kernel buffers the data and sends it at
            whatever rate the FC can receive, with proper TCP windowing.
            
            StreamResponse caused ClientConnectionResetError because
            aiohttp's write() pipeline conflicts with slow Lua readers.
            """
            if not approved_peer(request):
                raise aiohttp_web.HTTPForbidden(text="firmware service restricted to configured FC_IP")
            if not self._fw_serve_path or not os.path.exists(self._fw_serve_path):
                return aiohttp_web.Response(status=404, text="No firmware available")

            try:
                with open(self._fw_serve_path, "rb") as f:
                    firmware_data = f.read()

                self._fw_download_requested = True
                self._fw_download_response_size = len(firmware_data)
                # This only records bytes offered to aiohttp/TCP.  It is useful
                # for progress but never authorizes a reboot without FC ACK.
                self._fw_serve_bytes_sent = len(firmware_data)
                logger.info(f"Serving firmware: {len(firmware_data)} bytes as single response")

                return aiohttp_web.Response(
                    body=firmware_data,
                    content_type="application/octet-stream",
                    headers={
                        "Content-Length": str(len(firmware_data)),
                        "Content-Disposition": 'attachment; filename="ardupilot.abin"',
                    },
                )
            except Exception as e:
                logger.error(f"Failed to serve firmware: {e}")
                return aiohttp_web.Response(status=500, text=str(e))

        async def handle_ack(request):
            """GET /firmware/ack — accepted only after the exact full response."""
            if not approved_peer(request):
                raise aiohttp_web.HTTPForbidden(text="firmware service restricted to configured FC_IP")
            if (not self._fw_download_requested or
                    self._fw_download_response_size != self._fw_serve_size):
                logger.warning("Rejected firmware ACK without exact full-size download response")
                raise aiohttp_web.HTTPConflict(text="download has not completed exactly")
            self._fw_serve_downloaded = True
            logger.info("Configured FC acknowledged exact full-size firmware download completion")
            return aiohttp_web.json_response({"status": "ok"})

        app = aiohttp_web.Application()
        app.router.add_get("/firmware/status", handle_status)
        app.router.add_get("/firmware/download", handle_download)
        app.router.add_get("/firmware/ack", handle_ack)

        try:
            runner = aiohttp_web.AppRunner(app)
            await runner.setup()
            site = aiohttp_web.TCPSite(runner, "0.0.0.0", self.FIRMWARE_SERVER_PORT)
            await site.start()
            self._fw_server_runner = runner
            logger.info(f"Firmware HTTP server started on port {self.FIRMWARE_SERVER_PORT}")
            return True
        except Exception as e:
            logger.error(f"Failed to start firmware server: {e}")
            return False

    async def _stop_firmware_server(self):
        """Stop the firmware HTTP server and clean up state."""
        if self._fw_server_runner:
            try:
                await self._fw_server_runner.cleanup()
            except Exception as e:
                logger.warning(f"Error stopping firmware server: {e}")
            self._fw_server_runner = None
        self._fw_serve_path = None
        self._fw_serve_size = 0
        self._fw_serve_downloaded = False
        self._fw_serve_bytes_sent = 0
        self._fw_download_requested = False
        self._fw_download_response_size = 0
        self._approved_fc_ip = None

    async def _wait_for_fc_pull(self, update_id: int, timeout: int = None) -> bool:
        """
        Wait for the FC's firmware_puller.lua to download the firmware.

        Monitors _fw_serve_downloaded (set by /firmware/ack handler) and
        _fw_serve_bytes_sent for progress reporting.

        Returns True if FC pulled the firmware, False on timeout.
        """
        if timeout is None:
            timeout = self.FIRMWARE_SERVER_ACK_TIMEOUT

        elapsed = 0
        poll_interval = 2
        last_reported_pct = 0

        while elapsed < timeout:
            await asyncio.sleep(poll_interval)
            elapsed += poll_interval

            # Early exit: if FC hasn't started pulling after 20s,
            # firmware_puller.lua is likely not installed or FWPULL_ENABLE=0.
            # Don't waste 5 minutes waiting — fall through to Tier 2.
            if elapsed >= 30 and self._fw_serve_bytes_sent == 0:
                logger.warning("No FC pull activity after 20s — "
                               "firmware_puller.lua may not be installed, "
                               f"FWPULL_ENABLE=0, or FC can't reach Pi:{self.FIRMWARE_SERVER_PORT}")
                return False

            # Report progress based on bytes served
            if self._fw_serve_size > 0 and self._fw_serve_bytes_sent > 0:
                pct = 20 + int(self._fw_serve_bytes_sent / self._fw_serve_size * 40)  # 20-60%
                if pct > last_reported_pct:
                    last_reported_pct = pct
                    self.hub.report_firmware_progress(
                        update_id, "transferring", min(pct, 60),
                        flash_stage="uploading_http_pull"
                    )

            if self._fw_serve_downloaded:
                logger.info(f"FC pulled firmware in {elapsed}s "
                            f"({self._fw_serve_bytes_sent} bytes served)")
                return True

        logger.warning(f"FC did not pull firmware within {timeout}s "
                       f"(served {self._fw_serve_bytes_sent} / {self._fw_serve_size} bytes)")
        return False

    def _http_upload_firmware(self, local_path: str, progress_callback=None) -> bool:
        """
        Upload firmware to FC via HTTP PUT to the net_webserver_put.lua endpoint.

        Requires the modified net_webserver_put.lua running on the FC with
        WEB_PUT_ENABLE=1. Uploads to /APM/ardupilot.abin at Ethernet speed
        (~650 KB/s) instead of MAVFTP (~5 KB/s).

        Args:
            local_path: Path to the local ardupilot.abin file.
            progress_callback: Optional sync callback(uploaded, total) for progress.

        Returns:
            True if upload succeeded, False if HTTP PUT is not available/supported.
        """
        if not self.fc_url or not requests:
            return False

        # PUT path uses /APM/ (not /mnt/APM/) because net_webserver_put.lua
        # only strips /mnt/ prefix for GET requests, not PUT. The PUT handler
        # checks startswith("/APM/") and opens io.open(path, "wb") directly.
        url = f"{self.fc_url}/APM/ardupilot.abin"
        file_size = os.path.getsize(local_path)

        # Timeout as (connect, read) tuple:
        # - connect: 10s to establish TCP connection
        # - read: 600s because the Lua VM on the FC reads data in small chunks
        #   (32KB per 5ms cycle) and only sends the HTTP 201 response after
        #   receiving ALL bytes. For 1.6MB at worst-case ~50 KB/s that's ~32s,
        #   but we allow 600s for safety (slow SD cards, busy FC).
        put_timeout = (10, 600)

        try:
            logger.info(f"Attempting HTTP PUT upload to {url} ({file_size} bytes)")
            import time as _time
            t0 = _time.monotonic()

            with open(local_path, "rb") as f:
                if progress_callback:
                    class ProgressReader:
                        """File-like wrapper that reports progress during upload."""
                        def __init__(self, fobj, total, callback):
                            self._fobj = fobj
                            self._total = total
                            self._uploaded = 0
                            self._callback = callback

                        def read(self, size=-1):
                            data = self._fobj.read(size)
                            if data:
                                self._uploaded += len(data)
                                self._callback(self._uploaded, self._total)
                            return data

                        def __len__(self):
                            return self._total

                    reader = ProgressReader(f, file_size, progress_callback)
                    resp = requests.put(
                        url,
                        data=reader,
                        headers={
                            "Content-Length": str(file_size),
                            "Content-Type": "application/octet-stream",
                        },
                        timeout=put_timeout,
                    )
                else:
                    data = f.read()
                    resp = requests.put(
                        url,
                        data=data,
                        headers={
                            "Content-Length": str(file_size),
                            "Content-Type": "application/octet-stream",
                        },
                        timeout=put_timeout,
                    )

            elapsed = _time.monotonic() - t0
            speed_kbs = (file_size / 1024) / elapsed if elapsed > 0 else 0

            if resp.status_code == 201:
                logger.info(
                    f"HTTP PUT upload succeeded: {file_size} bytes to {url} "
                    f"in {elapsed:.1f}s ({speed_kbs:.1f} KB/s)")
                return True
            elif resp.status_code == 405:
                # Method Not Allowed — stock net_webserver.lua without PUT support
                logger.info("FC web server does not support PUT (stock net_webserver.lua)")
                return False
            elif resp.status_code == 403:
                logger.warning(f"HTTP PUT forbidden: {resp.text}")
                return False
            else:
                logger.warning(f"HTTP PUT returned {resp.status_code}: {resp.text}")
                return False

        except requests.exceptions.ConnectionError:
            logger.info("HTTP PUT connection failed — FC web server may not support PUT")
            return False
        except requests.exceptions.Timeout:
            logger.warning("HTTP PUT timed out (connect=%ss, read=%ss)" % put_timeout)
            return False
        except Exception as e:
            logger.warning(f"HTTP PUT failed: {e}")
            return False

    async def _check_file_exists(self, filename: str, http_only: bool = False) -> bool:
        """Check if a file exists on the FC. Uses HTTP first, MAVFTP as fallback.
        
        Args:
            filename: File name (without /APM/ prefix)
            http_only: If True, skip MAVFTP fallback (useful during flash
                       monitoring when FC may be rebooting and MAVFTP would
                       just throw errors).
        """
        # Try HTTP first (faster, doesn't compete for MAVLink bandwidth)
        http_result = await asyncio.to_thread(self._http_file_exists, filename)
        if http_result is not None:
            return http_result
        if http_only:
            return False
        # Fallback to MAVFTP
        return await self.ftp.file_exists(f"/APM/{filename}")

    async def _verify_fc_reboot(self, update_id: int, max_wait: int = 60):
        """After flash completes, wait for FC web server to come back online.
        
        This confirms the FC rebooted successfully with new firmware.
        Non-blocking: if HTTP is unavailable, logs a note and returns.
        """
        if not self.fc_url:
            logger.info("FC web server URL not configured — skipping reboot verification")
            return

        logger.info(f"Waiting up to {max_wait}s for FC to reboot and become reachable via HTTP...")
        self.hub.report_firmware_progress(
            update_id, "completed", 100,
            flash_stage="verifying_reboot"
        )

        elapsed = 0
        poll_interval = 5
        while elapsed < max_wait:
            await asyncio.sleep(poll_interval)
            elapsed += poll_interval
            if await asyncio.to_thread(self._http_fc_reachable):
                logger.info(f"FC web server reachable after reboot ({elapsed}s)")
                self.hub.report_firmware_progress(
                    update_id, "completed", 100,
                    flash_stage="reboot_verified"
                )
                return

        logger.warning(f"FC web server not reachable after {max_wait}s — "
                       "FC may still be booting or web server not enabled")

    async def handle_scan_fc_logs(self, job: dict) -> Tuple[bool, Optional[str]]:
        """
        Report available FC log files to the Hub.
        
        Strategy (in order):
          1. On-demand HTTP directory listing from FC webserver (fast, no MAVLink)
          2. Local manifest cache (instant, if previously synced)
          3. MAVFTP list_directory (slow, last resort)
        """
        payload = job.get("payload", {})

        try:
            # ── 1. On-demand HTTP listing from FC webserver ──
            if self.log_syncer:
                logger.info("Scanning FC logs via HTTP (on-demand)...")
                entries = await self.log_syncer._fetch_directory_listing()
                if entries is not None:
                    # Update manifest with discovered files
                    self.log_syncer._ensure_store_dir()
                    self.log_syncer._load_manifest()
                    for entry in entries:
                        fn = entry["name"]
                        if fn not in self.log_syncer._manifest:
                            self.log_syncer._manifest[fn] = {
                                "filename": fn,
                                "remote_size": entry.get("size", 0),
                                "remote_modtime": entry.get("modtime", ""),
                                "local_size": 0,
                                "synced": False,
                                "synced_at": None,
                                "sha256": None,
                            }
                    self.log_syncer._save_manifest()

                    log_files = []
                    for entry in entries:
                        fn = entry["name"]
                        local_path = self.log_syncer.log_store_dir / fn
                        cached = self.log_syncer._manifest.get(fn, {})
                        log_files.append({
                            "remote_path": f"/APM/LOGS/{fn}",
                            "filename": fn,
                            "file_size": entry.get("size", 0) or cached.get("local_size", 0),
                            "synced": cached.get("synced", False) and local_path.exists(),
                            "synced_at": cached.get("synced_at"),
                            "sha256": cached.get("sha256"),
                            "remote_modtime": entry.get("modtime", ""),
                        })

                    logger.info(f"Found {len(log_files)} log file(s) via HTTP")
                    if log_files:
                        self.hub.report_fc_log_list(log_files)
                    return True, None
                else:
                    logger.info("FC webserver unreachable, trying local cache...")

            # ── 2. Local manifest cache ──
            if self.log_syncer:
                cached_logs = self.log_syncer.get_cached_logs()
                if cached_logs:
                    logger.info(f"Scan from local cache: {len(cached_logs)} log file(s)")
                    self.hub.report_fc_log_list(cached_logs)
                    return True, None

            # ── 3. Fallback: MAVFTP (slow, last resort) ──
            scan_path = payload.get("logPath", self.log_path)
            logger.info(f"Scanning FC logs via MAVFTP at {scan_path} (slow fallback)")
            entries = await self.ftp.list_directory(scan_path)

            log_files = []
            for entry in entries:
                name = entry["name"]
                if entry["type"] == "file" and (
                    name.upper().endswith(".BIN") or name.lower().endswith(".log")
                ):
                    log_files.append({
                        "remote_path": f"{scan_path}/{name}",
                        "filename": name,
                        "file_size": entry.get("size", 0),
                    })

            logger.info(f"Found {len(log_files)} log file(s) via MAVFTP")

            if log_files:
                self.hub.report_fc_log_list(log_files)

            return True, None

        except Exception as e:
            error_msg = f"FC log scan failed: {e}"
            logger.error(error_msg)
            return False, error_msg

    async def handle_download_fc_log(self, job: dict) -> Tuple[bool, Optional[str]]:
        """
        Serve a specific FC log file to the Hub.
        
        Strategy (in order):
          1. Local cache (instant, file already on Pi)
          2. On-demand HTTP download from FC webserver (fast, no MAVLink blocking)
          3. MAVFTP download (slow, last resort)
        """
        payload = job.get("payload", {})
        log_id = payload.get("logId")
        remote_path = payload.get("remotePath")

        if not log_id or not remote_path:
            return False, "Missing logId or remotePath in job payload"

        filename = _safe_fc_log_filename(remote_path.split("/")[-1])
        if filename is None:
            return False, "Unsafe FC log filename"

        try:
            # ── 1. Serve from local cache (instant) ──
            if self.log_syncer:
                local_path = self.log_syncer.get_local_file_path(filename)
                if local_path:
                    logger.info(f"Serving {filename} from local cache: {local_path}")
                    return await self._upload_local_file_to_hub(
                        log_id, filename, local_path)

            # ── 2. On-demand HTTP download from FC webserver ──
            if self.log_syncer and requests:
                logger.info(f"Downloading {filename} via HTTP from FC webserver...")
                self.hub.report_fc_log_progress(log_id, "downloading", 5)

                try:
                    final_path, file_size, file_hash, total_size, remote_modtime = (
                        await asyncio.to_thread(
                            self._download_on_demand_log_blocking, filename, log_id))

                    logger.info(f"Downloaded {filename} via HTTP: {file_size} bytes, "
                                f"SHA-256: {file_hash[:16]}...")

                    # Update manifest so future requests serve from cache
                    self.log_syncer._manifest[filename] = {
                        "filename": filename,
                        "remote_size": total_size or file_size,
                        "remote_modtime": remote_modtime,
                        "local_size": file_size,
                        "synced": True,
                        "synced_at": time.strftime(
                            "%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                        "sha256": file_hash,
                    }
                    self.log_syncer._save_manifest()

                    # Upload to Hub from the newly cached file
                    return await self._upload_local_file_to_hub(
                        log_id, filename, final_path)

                except requests.exceptions.ConnectionError:
                    logger.info(f"FC webserver unreachable for {filename}, "
                                f"falling back to MAVFTP")
                except requests.exceptions.Timeout:
                    logger.info(f"FC webserver timeout for {filename}, "
                                f"falling back to MAVFTP")
                except requests.exceptions.HTTPError as e:
                    logger.warning(f"HTTP error downloading {filename}: {e}, "
                                   f"falling back to MAVFTP")
                finally:
                    # Clean up tmp file on failure
                    try:
                        tmp_p = _cache_path_under_root(
                            self.log_syncer.log_store_dir, filename, temporary=True)
                        if tmp_p.exists():
                            tmp_p.unlink()
                    except OSError:
                        pass

            # ── 3. Fallback: MAVFTP download (slow, last resort) ──
            logger.info(f"Downloading {filename} via MAVFTP (slow fallback)...")
            self.hub.report_fc_log_progress(log_id, "downloading", 0)

            with tempfile.NamedTemporaryFile(suffix=f"_{filename}", delete=False) as tmp:
                tmp_path = tmp.name

            try:
                async def progress_cb(downloaded: int, total: int):
                    if total > 0:
                        pct = min(int(downloaded / total * 80), 80)
                        self.hub.report_fc_log_progress(log_id, "downloading", pct)

                await self.ftp.download_file(remote_path, tmp_path, progress_cb)

                file_size = os.path.getsize(tmp_path)
                logger.info(f"Downloaded {filename} via MAVFTP: {file_size} bytes")

                return await self._upload_local_file_to_hub(
                    log_id, filename, Path(tmp_path))

            finally:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass

        except Exception as e:
            error_msg = f"FC log download failed: {e}"
            logger.error(error_msg)
            self.hub.report_fc_log_progress(log_id, "failed", 0, error_msg)
            return False, error_msg

    def _download_on_demand_log_blocking(
            self, filename: str, log_id: int
    ) -> Tuple[Path, int, str, int, str]:
        """Download and cache one FC log; call only through ``asyncio.to_thread``."""
        if not self.log_syncer:
            raise RuntimeError("FC log syncer is unavailable")
        safe_name = _safe_fc_log_filename(filename)
        if safe_name is None:
            raise ValueError("unsafe FC log filename")
        self.log_syncer._ensure_store_dir()
        tmp_path = _cache_path_under_root(
            self.log_syncer.log_store_dir, safe_name, temporary=True)
        final_path = _cache_path_under_root(self.log_syncer.log_store_dir, safe_name)
        fc_url = (f"{self.log_syncer.fc_url}{self.log_syncer.LOGS_PATH}"
                  f"{quote(safe_name, safe='')}")
        resp = requests.get(fc_url, stream=True, timeout=(10, 300))
        try:
            resp.raise_for_status()
            total_size = int(resp.headers.get("Content-Length", 0))
            downloaded = 0
            sha256 = hashlib.sha256()
            with open(tmp_path, "wb") as handle:
                for chunk in resp.iter_content(
                        chunk_size=self.log_syncer.DOWNLOAD_CHUNK_SIZE):
                    if chunk:
                        handle.write(chunk)
                        sha256.update(chunk)
                        downloaded += len(chunk)
                        if total_size > 0:
                            pct = min(int(downloaded / total_size * 70), 70)
                            self.hub.report_fc_log_progress(
                                log_id, "downloading", pct)
            tmp_path.replace(final_path)
            return (final_path, final_path.stat().st_size, sha256.hexdigest(),
                    total_size, resp.headers.get("Last-Modified", ""))
        finally:
            resp.close()

    async def _upload_local_file_to_hub(
            self, log_id: int, filename: str, local_path: Path
    ) -> Tuple[bool, Optional[str]]:
        """Helper: read a local file and upload it to the Hub via REST."""
        self.hub.report_fc_log_progress(log_id, "uploading", 75)

        file_size, content = await asyncio.to_thread(
            self._read_local_log_for_upload, local_path)
        url = await asyncio.to_thread(
            self.hub.upload_fc_log, log_id, filename, content, file_size)

        if url:
            logger.info(f"Uploaded {filename} to Hub: {url}")
            return True, None
        else:
            error_msg = f"Failed to upload {filename} to Hub"
            self.hub.report_fc_log_progress(log_id, "failed", 0, error_msg)
            return False, error_msg

    @staticmethod
    def _read_local_log_for_upload(local_path: Path) -> Tuple[int, bytes]:
        """Read a cached log outside the event loop before its HTTP upload."""
        return local_path.stat().st_size, local_path.read_bytes()

    async def handle_flash_firmware(self, job: dict) -> Tuple[bool, Optional[str]]:
        """
        Download firmware from Hub, upload to FC, and monitor flash stages.
        
        3-tier upload priority:
          Tier 1: Approach C — FC pulls from companion Pi HTTP server (~650 KB/s)
                  Requires firmware_puller.lua on FC with FWPULL_ENABLE=1
          Tier 2: HTTP PUT to FC web server (~650 KB/s over Ethernet)
                  Requires net_webserver_put.lua on FC with WEB_PUT_ENABLE=1
          Tier 3: MAVFTP upload (slow fallback, ~5 KB/s over MAVLink)
                  Always available; ensure_ready() reconnects if needed
        
        Supports both .abin and .apj firmware files. If an .apj file is uploaded,
        it is automatically converted to .abin format before flashing.
        
        .apj → .abin conversion:
          - Parse JSON, extract base64-encoded zlib-compressed image
          - Decompress to raw binary, compute MD5, write .abin header + binary
        
        ArduPilot OTA flash process:
          Step 1: Download firmware from Hub, verify SHA-256, convert .apj if needed
          Step 2: Pre-upload cleanup via HTTP (no MAVFTP to avoid sequence corruption)
          Step 3: Upload ardupilot.abin to /APM/ using 3-tier priority
          Step 4: Monitor flash stages (HTTP first, MAVFTP fallback):
                  ardupilot.abin → ardupilot-verify.abin → ardupilot-flash.abin
                  → ardupilot-flashed.abin
          Step 5: Verify FC reboots successfully via HTTP
          
        MAVFTP cleanup avoidance: Step 2 does NOT use MAVFTP file_exists() or
        remove_file() because those operations corrupt MAVFTP sequence numbers,
        causing Step 3 uploads to fail with "Ftp plugin has not been initialized".
        Instead, we check via HTTP (no side effects) and let the bootloader
        overwrite old files.
        """
        payload = job.get("payload", {})
        update_id = payload.get("updateId")
        firmware_url = payload.get("firmwareUrl")
        firmware_filename = payload.get("filename", "arducopter.abin")

        if not update_id or not firmware_url:
            return False, "Missing updateId or firmwareUrl in job payload"

        expected_hash = payload.get("sha256Hash")
        if not isinstance(expected_hash, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", expected_hash):
            error_msg = "Queued firmware job requires a syntactically valid SHA-256 hash"
            logger.error(error_msg)
            self.hub.report_firmware_progress(
                update_id, "failed", 0,
                flash_stage="hash_verification_failed",
                error_message=error_msg,
            )
            return False, error_msg
        expected_hash = expected_hash.lower()

        # Determine if we need .apj → .abin conversion
        is_apj = firmware_filename.lower().endswith(".apj")

        try:
            # ── Step 1: Download firmware from Hub ──
            self.hub.report_firmware_progress(update_id, "transferring", 5,
                                               flash_stage="downloading")
            logger.info(f"Downloading firmware from: {firmware_url}")

            # Create temp file in a temp directory so we can rename it to
            # "ardupilot.abin" — MAVSDK upload() preserves the local filename.
            tmp_dir = tempfile.mkdtemp(prefix="quiver_fw_")
            tmp_path = os.path.join(tmp_dir, "ardupilot.abin")

            try:
                resp = await asyncio.to_thread(
                    lambda: requests.get(firmware_url, timeout=120)
                )
                resp.raise_for_status()

                # Verify the exact artifact bytes received from the Hub before
                # conversion, file creation, or serving them to the FC.
                actual_hash = hashlib.sha256(resp.content).hexdigest()
                if actual_hash != expected_hash:
                    error_msg = (
                        f"SHA-256 mismatch! Expected: {expected_hash[:16]}... "
                        f"Got: {actual_hash[:16]}... Firmware may be corrupted — aborting flash."
                    )
                    logger.error(error_msg)
                    self.hub.report_firmware_progress(
                        update_id, "failed", 0,
                        flash_stage="hash_verification_failed",
                        error_message=error_msg,
                    )
                    return False, error_msg
                logger.info(f"SHA-256 verified: {actual_hash[:16]}...")
                self.hub.report_firmware_progress(
                    update_id, "transferring", 8, flash_stage="hash_verified")

                # ── .apj → .abin auto-conversion ──
                if is_apj:
                    logger.info(f"Detected .apj firmware — converting to .abin")
                    self.hub.report_firmware_progress(
                        update_id, "transferring", 7,
                        flash_stage="converting_apj")
                    try:
                        self._convert_apj_to_abin(resp.content, tmp_path)
                    except ValueError as conv_err:
                        error_msg = f".apj conversion failed: {conv_err}"
                        logger.error(error_msg)
                        self.hub.report_firmware_progress(
                            update_id, "failed", 0,
                            flash_stage="conversion_failed",
                            error_message=error_msg)
                        return False, error_msg
                else:
                    with open(tmp_path, "wb") as f:
                        f.write(resp.content)

                file_size = os.path.getsize(tmp_path)
                logger.info(f"{'Converted' if is_apj else 'Downloaded'} firmware: {file_size} bytes")

                # ── Extract expected git hash from .abin header ──
                # Used after reboot to verify the correct firmware was flashed
                expected_git_hash = self._extract_abin_git_hash(tmp_path)
                if expected_git_hash:
                    logger.info(f"Expected firmware git hash: {expected_git_hash}")
                else:
                    logger.warning("Could not extract git hash from .abin — "
                                   "post-flash verification will be skipped")

                # ── Step 2: Pre-upload check (HTTP only, no MAVFTP) ──
                # NEVER use MAVFTP here — it corrupts sequence numbers and
                # breaks all subsequent MAVFTP operations in this session.
                self.hub.report_firmware_progress(update_id, "transferring", 10,
                                                   flash_stage="preparing")

                http_available = await asyncio.to_thread(self._http_fc_reachable)
                if http_available:
                    logger.info("FC web server reachable — checking for old firmware files")
                    for old_name in [
                        "ardupilot.abin",
                        "ardupilot-verify.abin",
                        "ardupilot-flash.abin",
                        "ardupilot-flashed.abin",
                    ]:
                        exists = await asyncio.to_thread(self._http_file_exists, old_name)
                        if exists:
                            logger.info(f"Old file {old_name} found on FC (will be overwritten)")
                else:
                    logger.info("FC web server not reachable — skipping pre-upload check")

                # ── Step 3: Upload firmware via FC HTTP pull (Approach C) ──
                # FC's firmware_puller.lua polls our HTTP server and downloads
                # the firmware at full Ethernet speed (~650 KB/s).
                # This is the ONLY upload method — no MAVFTP fallback.
                self.hub.report_firmware_progress(update_id, "transferring", 20,
                                                   flash_stage="uploading")

                if not aiohttp_web:
                    error_msg = ("aiohttp not installed — cannot serve firmware to FC. "
                                 "Install with: python3 -m pip install --break-system-packages aiohttp")
                    logger.error(error_msg)
                    self.hub.report_firmware_progress(
                        update_id, "failed", 0, error_message=error_msg)
                    return False, error_msg

                safe_to_expose, arm_error = await self._require_fresh_disarmed(
                    "expose firmware to the FC")
                if not safe_to_expose:
                    logger.error(arm_error)
                    self.hub.report_firmware_progress(
                        update_id, "failed", 0,
                        flash_stage="arm_state_denied_before_exposure",
                        error_message=arm_error,
                    )
                    return False, arm_error

                logger.info("Starting firmware HTTP server for FC pull (Approach C)...")
                self.hub.report_firmware_progress(
                    update_id, "transferring", 20,
                    flash_stage="uploading_http_pull"
                )

                server_started = await self._start_firmware_server(tmp_path)
                if not server_started:
                    error_msg = (
                        f"Failed to start firmware HTTP server on port "
                        f"{self.FIRMWARE_SERVER_PORT}"
                    )
                    logger.error(error_msg)
                    self.hub.report_firmware_progress(
                        update_id, "failed", 0, error_message=error_msg)
                    return False, error_msg

                try:
                    fc_pulled = await self._wait_for_fc_pull(update_id,
                                                              self.FIRMWARE_SERVER_ACK_TIMEOUT)
                finally:
                    await self._stop_firmware_server()

                if not fc_pulled:
                    error_msg = ("FC did not pull firmware. Check: "
                                 "1) firmware_puller.lua in APM/scripts/ "
                                 "2) FWPULL_ENABLE=1 "
                                 "3) FWPULL_PI_IP matches Pi IP "
                                 f"4) UFW allows FC IP on port {self.FIRMWARE_SERVER_PORT}")
                    logger.error(error_msg)
                    self.hub.report_firmware_progress(
                        update_id, "failed", 0,
                        flash_stage="fc_pull_failed",
                        error_message=error_msg)
                    return False, error_msg

                upload_method = "HTTP pull (Approach C)"
                logger.info(f"Firmware uploaded to FC as /APM/ardupilot.abin via {upload_method}")

                # ── Step 4: Reboot FC to trigger bootloader flash ──
                # The bootloader processes ardupilot.abin on boot:
                #   verify MD5 → flash to internal memory → delete file → boot new firmware
                # Stage files (ardupilot-verify.abin etc.) are transient and may not
                # be visible via HTTP since the FC is rebooting.
                self.hub.report_firmware_progress(update_id, "flashing", 70,
                                                   flash_stage="rebooting")

                # The transfer has finished.  Take a second *fresh* sample at
                # the point of action rather than relying on the earlier check.
                safe_to_reboot, arm_error = await self._require_fresh_disarmed(
                    "reboot FC for firmware flash")
                if not safe_to_reboot:
                    logger.error(arm_error)
                    self.hub.report_firmware_progress(
                        update_id, "failed", 0,
                        flash_stage="arm_state_denied_before_reboot",
                        error_message=arm_error,
                    )
                    return False, arm_error

                try:
                    logger.info("Sending reboot command to FC...")
                    await self.ftp.system.action.reboot()
                    reboot_sent = True
                    logger.info("Reboot command sent — FC will flash firmware on boot")
                except Exception as reboot_err:
                    error_msg = f"Firmware delivered but reboot command was not sent: {reboot_err}"
                    logger.error(error_msg)
                    self.hub.report_firmware_progress(
                        update_id, "failed", 0,
                        flash_stage="reboot_command_failed",
                        error_message=error_msg,
                    )
                    return False, error_msg

                # ── Step 5: Wait for FC to come back online ──
                # After reboot, the bootloader flashes firmware (takes ~10-30s),
                # then boots the new firmware. We poll the FC webserver to confirm.
                logger.info("Waiting for FC to reboot and come back online...")
                self.hub.report_firmware_progress(update_id, "flashing", 80,
                                                   flash_stage="waiting_for_reboot")

                # Wait for FC to go offline first (confirms reboot started)
                await asyncio.sleep(5)

                # Then poll for FC webserver to come back
                max_wait = 120  # 2 minutes for reboot + flash + boot
                poll_interval = 5
                elapsed = 0
                fc_back = False

                while elapsed < max_wait:
                    await asyncio.sleep(poll_interval)
                    elapsed += poll_interval

                    try:
                        if await asyncio.to_thread(self._http_fc_reachable):
                            fc_back = True
                            logger.info(f"FC back online after {elapsed}s — firmware flash complete!")
                            break
                    except Exception:
                        pass

                    # Progress updates while waiting
                    pct = 80 + min(int(elapsed / max_wait * 20), 19)
                    self.hub.report_firmware_progress(
                        update_id, "flashing", pct,
                        flash_stage="waiting_for_reboot"
                    )

                # ── Step 6: Firmware version verification ──
                # After FC is back (or timed out), attempt to read AUTOPILOT_VERSION
                # and compare git hash to what was in the .abin header.
                firmware_version_str = None
                verified = False

                if fc_back and expected_git_hash:
                    logger.info("Querying AUTOPILOT_VERSION for firmware verification...")
                    self.hub.report_firmware_progress(
                        update_id, "verifying", 95,
                        flash_stage="reading_version"
                    )

                    # MAVSDK needs to reconnect after FC reboot
                    try:
                        await self.ftp.ensure_ready(retries=3, delay=5)
                    except Exception as reconn_err:
                        logger.warning(f"MAVSDK reconnect for version check failed: {reconn_err}")

                    version_info = await self._query_autopilot_version()
                    if version_info:
                        actual_git = version_info.get("flight_custom_version", "")
                        sw_version = version_info.get("flight_sw_version", "")
                        firmware_version_str = f"{sw_version} ({actual_git[:8]})" if actual_git else sw_version

                        # Compare git hashes (prefix match — .abin may have longer hash)
                        min_len = min(len(expected_git_hash), len(actual_git))
                        if min_len >= 6 and expected_git_hash[:min_len] == actual_git[:min_len]:
                            verified = True
                            logger.info(f"Firmware VERIFIED: git hash {actual_git[:8]} matches .abin header")
                        elif actual_git:
                            logger.warning(
                                f"Firmware git hash MISMATCH: expected {expected_git_hash[:8]}, "
                                f"got {actual_git[:8]} — flash may have failed or old firmware is running"
                            )
                        else:
                            logger.warning("AUTOPILOT_VERSION returned no git hash")
                    else:
                        logger.warning("Could not read AUTOPILOT_VERSION — version unverified")
                elif fc_back:
                    # FC is back but we don't have an expected hash to compare
                    logger.info("FC back online but no expected git hash — skipping verification")

                # Successful job completion requires both a sent reboot and a
                # post-reboot version match.  A transport timeout is unknown,
                # not a successful firmware update.
                if not fc_back:
                    error_msg = (f"FC did not return within {max_wait}s after reboot; "
                                 "firmware state is unknown and requires intervention")
                    logger.error(error_msg)
                    self.hub.report_firmware_progress(
                        update_id, "failed", 0,
                        flash_stage="reboot_timeout_unknown",
                        error_message=error_msg,
                    )
                    return False, error_msg
                if not verified:
                    error_msg = "FC returned after reboot but firmware version could not be verified"
                    logger.error(error_msg)
                    self.hub.report_firmware_progress(
                        update_id, "failed", 0,
                        flash_stage="version_unverified",
                        error_message=error_msg,
                        firmware_version=firmware_version_str,
                    )
                    return False, error_msg

                self.hub.report_firmware_progress(
                    update_id, "completed", 100,
                    flash_stage="verified",
                    firmware_version=firmware_version_str,
                )
                return True, None

            finally:
                # ── Artefact Cleanup: delete downloaded firmware temp file and dir ──
                try:
                    if os.path.exists(tmp_path):
                        os.unlink(tmp_path)
                    if os.path.exists(tmp_dir):
                        os.rmdir(tmp_dir)
                    logger.info(f"Cleaned up firmware temp dir: {tmp_dir}")
                except OSError as cleanup_err:
                    logger.warning(f"Failed to clean up temp dir {tmp_dir}: {cleanup_err}")

        except Exception as e:
            error_msg = f"Firmware flash failed: {e}"
            logger.error(error_msg)
            self.hub.report_firmware_progress(
                update_id, "failed", 0, error_message=error_msg
            )
            return False, error_msg


# ─── System Diagnostics Collector ────────────────────────────────────────────

class DiagnosticsCollector:
    """
    Collects system health metrics from the Raspberry Pi.
    Reports CPU, memory, disk, temperature, service status, and FC web server health.
    """

    # Services to monitor (systemd unit names)
    MONITORED_SERVICES = [f"{unit}.service" for unit in QUIVER_UNITS]

    def __init__(self, fc_webserver_url: str = None):
        self.fc_webserver_url = fc_webserver_url

    def collect(self) -> dict:
        """Collect a system diagnostics snapshot."""
        diag: dict = {}

        # CPU usage
        if psutil:
            try:
                diag["cpu_percent"] = int(psutil.cpu_percent(interval=1))
            except Exception:
                pass

            # Memory usage
            try:
                mem = psutil.virtual_memory()
                diag["memory_percent"] = int(mem.percent)
            except Exception:
                pass

            # Disk usage
            try:
                disk = psutil.disk_usage("/")
                diag["disk_percent"] = int(disk.percent)
            except Exception:
                pass

            # CPU temperature
            try:
                temps = psutil.sensors_temperatures()
                if "cpu_thermal" in temps:
                    diag["cpu_temp_c"] = int(temps["cpu_thermal"][0].current)
                elif "coretemp" in temps:
                    diag["cpu_temp_c"] = int(temps["coretemp"][0].current)
            except Exception:
                pass

            # Uptime
            try:
                diag["uptime_seconds"] = int(time.time() - psutil.boot_time())
            except Exception:
                pass

            # Network interfaces
            try:
                net = psutil.net_io_counters(pernic=True)
                addrs = psutil.net_if_addrs()
                network = {}
                for iface, counters in net.items():
                    if iface == "lo":
                        continue
                    ip = ""
                    if iface in addrs:
                        for addr in addrs[iface]:
                            if addr.family.name == "AF_INET":
                                ip = addr.address
                                break
                    network[iface] = {
                        "ip": ip,
                        "rx_bytes": counters.bytes_recv,
                        "tx_bytes": counters.bytes_sent,
                    }
                diag["network"] = network
            except Exception:
                pass
        else:
            # Fallback without psutil
            try:
                load = os.getloadavg()
                # Approximate CPU % from 1-min load average
                cpu_count = os.cpu_count() or 1
                diag["cpu_percent"] = min(int(load[0] / cpu_count * 100), 100)
            except Exception:
                pass

            # Temperature from sysfs (Raspberry Pi)
            try:
                with open("/sys/class/thermal/thermal_zone0/temp") as f:
                    diag["cpu_temp_c"] = int(f.read().strip()) // 1000
            except Exception:
                pass

        # Service statuses via systemctl, for the Quiver units installed on this
        # Pi only: `systemctl is-active` reports "inactive" for a unit that does
        # not exist, which would show optional services as down.
        services = {}
        for svc in self.MONITORED_SERVICES:
            try:
                result = subprocess.run(
                    ["systemctl", "show", svc, "--property=LoadState", "--property=ActiveState"],
                    capture_output=True, text=True, timeout=5
                )
                props = dict(line.split("=", 1) for line in result.stdout.splitlines() if "=" in line)
                if props.get("LoadState") == "not-found":
                    continue
                services[svc.replace(".service", "")] = props.get("ActiveState") or "unknown"
            except Exception:
                services[svc.replace(".service", "")] = "unknown"
        diag["services"] = services

        # FC web server health check (HTTP ping)
        if self.fc_webserver_url and requests:
            fc_ws: dict = {
                "url": self.fc_webserver_url,
                "reachable": False,
                "latency_ms": None,
                "last_checked": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            }
            try:
                start = time.monotonic()
                # GET, not HEAD: ArduPilot's Lua web server answers only GET/PUT,
                # so a HEAD probe never gets a reply and always reads "unreachable".
                # The root page is a short listing; read it whole.
                resp = requests.get(
                    self.fc_webserver_url,
                    timeout=3,
                    allow_redirects=False,
                )
                elapsed_ms = int((time.monotonic() - start) * 1000)
                fc_ws["reachable"] = resp.status_code < 500
                fc_ws["latency_ms"] = elapsed_ms
                logger.debug(f"FC web server reachable: {resp.status_code} in {elapsed_ms}ms")
            except requests.exceptions.RequestException as e:
                logger.debug(f"FC web server unreachable: {e}")
            diag["fc_webserver"] = fc_ws

        return diag


# ─── Remote Log Streamer ────────────────────────────────────────────────────

class RemoteLogStreamer:
    """
    Streams journalctl output to the Hub via Socket.IO.
    
    When the browser requests a log stream for a specific service,
    this class spawns `journalctl -f -u <service>` and pipes lines
    to the Hub which broadcasts them to the browser.
    """

    def __init__(self, sio_client, drone_id: str):
        self.sio = sio_client
        self.drone_id = drone_id
        self._active_streams: Dict[str, asyncio.subprocess.Process] = {}

    async def start_stream(self, service: str, lines: int = 50):
        """Start streaming logs for a service (Quiver companion units only)."""
        service = str(service or "").strip().removesuffix(".service")
        if service not in QUIVER_UNITS:
            # This service runs as root: never journal an arbitrary unit on request.
            logger.warning("Refused log stream for %r: not a Quiver companion service", service)
            return
        if service in self._active_streams:
            logger.info(f"Stream already active for {service}")
            return

        logger.info(f"Starting log stream for {service} (last {lines} lines)")

        try:
            proc = await asyncio.create_subprocess_exec(
                "journalctl", "-f", "-u", service, "-n", str(lines),
                "--no-pager", "-o", "short-iso",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            self._active_streams[service] = proc

            # Read lines in background
            asyncio.create_task(self._read_stream(service, proc))

        except Exception as e:
            logger.error(f"Failed to start log stream for {service}: {e}")

    async def stop_stream(self, service: str):
        """Stop streaming logs for a service."""
        service = str(service or "").strip().removesuffix(".service")
        proc = self._active_streams.pop(service, None)
        if proc:
            logger.info(f"Stopping log stream for {service}")
            try:
                proc.terminate()
                await asyncio.wait_for(proc.wait(), timeout=5)
            except asyncio.TimeoutError:
                proc.kill()
            except Exception:
                pass

    async def stop_all(self):
        """Stop all active streams."""
        for service in list(self._active_streams.keys()):
            await self.stop_stream(service)

    async def _read_stream(self, service: str, proc: asyncio.subprocess.Process):
        """Read lines from journalctl and emit via Socket.IO."""
        try:
            buffer: List[str] = []
            flush_interval = 0.5  # Batch lines every 500ms

            async def flush():
                nonlocal buffer
                if buffer and self.sio and self.sio.connected:
                    await self.sio.emit("log_stream_line", {
                        "drone_id": self.drone_id,
                        "service": service,
                        "lines": buffer,
                    })
                    buffer = []

            last_flush = time.time()

            while service in self._active_streams:
                try:
                    line = await asyncio.wait_for(
                        proc.stdout.readline(), timeout=flush_interval
                    )
                    if not line:
                        break
                    buffer.append(line.decode("utf-8", errors="replace").rstrip())

                    # Flush if buffer is large or enough time has passed
                    now = time.time()
                    if len(buffer) >= 20 or (now - last_flush) >= flush_interval:
                        await flush()
                        last_flush = now

                except asyncio.TimeoutError:
                    await flush()
                    last_flush = time.time()

            # Final flush
            await flush()

        except Exception as e:
            logger.error(f"Log stream error for {service}: {e}")
        finally:
            self._active_streams.pop(service, None)


# ─── Main Service ────────────────────────────────────────────────────────────

class LogsOtaService:
    """
    Main service orchestrator. Manages:
      - FC log background sync (HTTP via ArduPilot net_webserver)
      - MAVSDK connection to FC (for firmware flash)
      - Job polling from Hub
      - System diagnostics reporting
      - Socket.IO connection for real-time events
      - Remote log streaming
    """

    def __init__(self, hub_url: str, drone_id: str, api_key: str,
                 fc_connection: str, poll_interval: int = 5,
                 diagnostics_interval: int = 10,
                 fc_webserver_url: str = None,
                 log_store_dir: str = None,
                 fc_enabled: bool = True):
        self.fc_enabled = fc_enabled
        self.hub = HubClient(hub_url, drone_id, api_key)
        self.ftp = MavFtpClient(fc_connection)
        self.log_syncer = FCLogSyncer(
            fc_webserver_url=fc_webserver_url,
            log_store_dir=log_store_dir,
        )
        self.job_handler = LogsOtaJobHandler(self.hub, self.ftp,
                                              log_syncer=self.log_syncer)
        self.diagnostics = DiagnosticsCollector(
            fc_webserver_url=self.log_syncer.fc_url if self.fc_enabled else None
        )
        self.drone_id = drone_id
        self.hub_url = hub_url
        self.api_key = api_key
        self.poll_interval = poll_interval
        self.diagnostics_interval = diagnostics_interval
        self.running = False
        self.sio = None
        self.log_streamer = None
        self._fc_connected = False

    async def connect_fc(self) -> bool:
        """Connect to the flight controller."""
        try:
            success = await self.ftp.connect()
            self._fc_connected = success
            return success
        except Exception as e:
            logger.error(f"FC connection failed: {e}")
            self._fc_connected = False
            return False

    async def _setup_socketio(self):
        """Set up Socket.IO connection for real-time events."""
        if socketio is None:
            logger.warning("python-socketio not installed, skipping real-time features")
            return

        self.sio = socketio.AsyncClient(
            reconnection=True,
            reconnection_attempts=0,  # Infinite
            reconnection_delay=5,
            logger=False,
            engineio_logger=False,
        )

        self.log_streamer = RemoteLogStreamer(self.sio, self.drone_id)

        @self.sio.event
        async def connect():
            logger.info("Connected to Hub via Socket.IO")
            await self.sio.emit("register_companion", {
                "droneId": self.drone_id,
                "type": "logs_ota",
            })

        @self.sio.event
        async def disconnect():
            logger.warning("Disconnected from Hub Socket.IO")

        @self.sio.on("log_stream_request")
        async def on_log_stream_request(data):
            """Handle log stream start/stop requests from browser."""
            service = data.get("service", "")
            action = data.get("action", "")
            lines = data.get("lines", 50)

            logger.info(f"Log stream request: {action} {service}")

            if action == "start":
                await self.log_streamer.start_stream(service, lines)
            elif action == "stop":
                await self.log_streamer.stop_stream(service)

        # Connect to Hub
        hub_http = self.hub_url.rstrip("/")
        try:
            await self.sio.connect(hub_http, transports=["websocket"])
        except Exception as e:
            logger.error(f"Socket.IO connection failed: {e}")

    async def _job_poll_loop(self):
        """Poll for and execute pending jobs."""
        while self.running:
            try:
                jobs = await asyncio.to_thread(self.hub.get_pending_jobs)

                for job in jobs:
                    job_id = job.get("id")
                    job_type = job.get("type", "")

                    # Only handle logs/OTA job types
                    if job_type not in ("scan_fc_logs", "download_fc_log", "flash_firmware"):
                        continue

                    logger.info(f"Processing job {job_id}: {job_type}")

                    # Acknowledge with mutex lock (companion identifier)
                    companion_id = f"logs_ota@{platform.node()}"
                    if not await asyncio.to_thread(
                            self.hub.acknowledge_job, job_id, companion_id):
                        logger.warning(f"Job {job_id} already locked by another companion, skipping")
                        continue

                    if not self.fc_enabled:
                        error_msg = "FC jobs are disabled because service is running with --no-fc"
                        logger.warning("Rejecting job %s: %s", job_id, error_msg)
                        await asyncio.to_thread(self.hub.complete_job, job_id, False, error_msg)
                        continue

                    # Check FC connection for MAVFTP jobs
                    if not self._fc_connected:
                        logger.warning("FC not connected, attempting reconnection...")
                        if not await self.connect_fc():
                            await asyncio.to_thread(
                                self.hub.complete_job, job_id, False, "FC not connected")
                            continue

                    # Execute
                    success = False
                    error_msg = None

                    try:
                        if job_type == "scan_fc_logs":
                            success, error_msg = await self.job_handler.handle_scan_fc_logs(job)
                        elif job_type == "download_fc_log":
                            success, error_msg = await self.job_handler.handle_download_fc_log(job)
                        elif job_type == "flash_firmware":
                            success, error_msg = await self.job_handler.handle_flash_firmware(job)
                    except Exception as e:
                        error_msg = f"Job execution error: {e}"
                        logger.error(error_msg)

                    # Report completion
                    await asyncio.to_thread(self.hub.complete_job, job_id, success, error_msg)

            except Exception as e:
                logger.error(f"Job poll error: {e}")

            await asyncio.sleep(self.poll_interval)

    async def _diagnostics_loop(self):
        """Periodically collect and report system diagnostics."""
        while self.running:
            try:
                diag = await asyncio.to_thread(self.diagnostics.collect)
                await asyncio.to_thread(self.hub.report_diagnostics, diag)
                logger.debug(f"Diagnostics reported: CPU={diag.get('cpu_percent')}% "
                             f"MEM={diag.get('memory_percent')}% "
                             f"TEMP={diag.get('cpu_temp_c')}°C")
            except Exception as e:
                logger.error(f"Diagnostics error: {e}")

            await asyncio.sleep(self.diagnostics_interval)

    async def run(self):
        """Main entry point — run all service loops."""
        self.running = True
        logger.info("=" * 60)
        logger.info("Quiver Hub – Logs & OTA Service starting")
        logger.info(f"  Drone ID:    {self.drone_id}")
        logger.info(f"  Hub URL:     {self.hub_url}")
        logger.info(f"  FC:          {self.ftp.connection_string}")
        logger.info(f"  FC Web:      {self.log_syncer.fc_url}")
        logger.info(f"  Log Store:   {self.log_syncer.log_store_dir}")
        logger.info(f"  Poll:        {self.poll_interval}s")
        logger.info(f"  Diagnostics: {self.diagnostics_interval}s")
        logger.info("=" * 60)

        # --no-fc is diagnostics/log-streaming-only: it starts no FC connect,
        # HTTP sync, or FC job execution path.
        if self.fc_enabled:
            asyncio.create_task(self._initial_fc_connect())

        # Pass MAVSDK system to log syncer for arm-state checks
        # (done after FC connect attempt so system is initialized)
        if self.fc_enabled and self.ftp.system:
            self.log_syncer.mavsdk_system = self.ftp.system

        # Set up Socket.IO for real-time features
        await self._setup_socketio()

        # Start background loops
        tasks = [
            asyncio.create_task(self._job_poll_loop()),
            asyncio.create_task(self._diagnostics_loop()),
        ]
        if self.fc_enabled:
            tasks.append(asyncio.create_task(
                self.log_syncer.run_sync_loop(lambda: self.running)
            ))
        else:
            logger.info("--no-fc: FC log sync and all FC jobs are disabled")

        try:
            await asyncio.gather(*tasks)
        except asyncio.CancelledError:
            pass
        finally:
            # Cleanup
            if self.log_streamer:
                await self.log_streamer.stop_all()
            if self.sio and self.sio.connected:
                await self.sio.disconnect()

    async def _initial_fc_connect(self):
        """Try to connect to FC on startup, with retries."""
        retry_delay = 5
        max_retries = 12  # 1 minute of retries
        for attempt in range(max_retries):
            if not self.running:
                return
            logger.info(f"FC connection attempt {attempt + 1}/{max_retries}...")
            if await self.connect_fc():
                # Pass MAVSDK system to log syncer for arm-state checks
                if self.ftp.system:
                    self.log_syncer.mavsdk_system = self.ftp.system
                    logger.info("MAVSDK system passed to FCLogSyncer for arm-state guard")
                return
            await asyncio.sleep(retry_delay)
        logger.warning("Could not connect to FC after retries. "
                        "Jobs requiring MAVFTP will fail until FC is available.")

    def stop(self):
        """Signal the service to stop."""
        logger.info("Shutdown requested")
        self.running = False


# ─── CLI Entry Point ─────────────────────────────────────────────────────────

def main():
    parser = argparse.ArgumentParser(
        description="Quiver Hub – Logs & OTA Service (Companion Computer)",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Examples:
  # Serial connection (TELEM port at 921600 baud)
  python3 logs_ota_service.py \\
      --hub-url http://<hub-host>:3000 \\
      --drone-id quiver_001 \\
      --api-key YOUR_KEY \\
      --fc-connection serial:///dev/ttyAMA1:921600

  # Ethernet connection (preferred — faster MAVFTP)
  python3 logs_ota_service.py \\
      --hub-url http://<hub-host>:3000 \\
      --drone-id quiver_001 \\
      --api-key YOUR_KEY \\
      --fc-connection udp://:14540

  # Diagnostics only (no FC connection)
  python3 logs_ota_service.py \\
      --hub-url http://<hub-host>:3000 \\
      --drone-id quiver_001 \\
      --api-key YOUR_KEY \\
      --no-fc
        """,
    )

    parser.add_argument("--hub-url", default=CONFIG.get("HUB_URL", ""),
                        help="Quiver Hub URL (default: HUB_URL/WEB_SERVER_URL)")
    parser.add_argument("--drone-id", default=CONFIG.get("DRONE_ID", ""),
                        help="Drone identifier (default: DRONE_ID)")
    parser.add_argument("--api-key", default=CONFIG.get("API_KEY", ""),
                        help="API key for Hub authentication (default: API_KEY)")
    parser.add_argument("--fc-connection", default=CONFIG.get("FC_CONNECTION", "serial:///dev/ttyAMA1:921600"),
                        help="MAVSDK connection string (default: FC_CONNECTION)")
    parser.add_argument("--poll-interval", type=int, default=CONFIG.get("POLL_INTERVAL", "5"),
                        help="Job polling interval in seconds (default: POLL_INTERVAL)")
    parser.add_argument("--diagnostics-interval", type=int,
                        default=CONFIG.get("DIAGNOSTICS_INTERVAL", "10"),
                        help="Diagnostics reporting interval in seconds (default: DIAGNOSTICS_INTERVAL)")
    parser.add_argument("--no-fc", action="store_true",
                        default=CONFIG.get("NO_FC", "false").lower() in ("1", "true", "yes", "on"),
                        help="Run without FC connection (diagnostics + log streaming only)")
    parser.add_argument("--fc-webserver-url",
                        default=CONFIG.get("FC_WEBSERVER_URL", ""),
                        help="ArduPilot net_webserver URL for HTTP log download "
                             "(default: FC_WEBSERVER_URL)")
    parser.add_argument("--log-store-dir",
                        default=CONFIG.get("LOG_STORE_DIR", "/var/lib/quiver/fc_logs"),
                        help="Local directory to cache FC log files "
                             "(default: LOG_STORE_DIR)")
    parser.add_argument("--debug", action="store_true",
                        help="Enable debug logging")

    parser.add_argument("--allow-non-root", action="store_true",
                        default=CONFIG.get("ALLOW_NON_ROOT", "false").lower() in ("1", "true", "yes", "on"),
                        help="Allow running as non-root (some features may not work)")

    args = parser.parse_args()
    for option, value, environment_key in (
        ("--hub-url", args.hub_url, "HUB_URL or WEB_SERVER_URL"),
        ("--drone-id", args.drone_id, "DRONE_ID"),
        ("--api-key", args.api_key, "API_KEY"),
    ):
        if not value:
            parser.error(f"{option} is required; provide it or set {environment_key}")
    if args.poll_interval <= 0 or args.diagnostics_interval <= 0:
        parser.error("--poll-interval and --diagnostics-interval must be greater than zero")

    if args.debug:
        logging.getLogger().setLevel(logging.DEBUG)
        logging.getLogger("mavsdk").setLevel(logging.DEBUG)

    # Superuser check — needed for journalctl, systemctl, and serial port access
    if os.geteuid() != 0 and not args.allow_non_root:
        logger.warning(
            "Running as non-root user. Some features may not work:\n"
            "  - journalctl log streaming (requires root or systemd-journal group)\n"
            "  - systemctl service status (requires root or polkit)\n"
            "  - Serial port access (requires dialout group)\n"
            "  - Filesystem operations in /tmp (usually fine)\n"
            "Use --allow-non-root to suppress this warning, "
            "or run with: sudo python3 logs_ota_service.py ..."
        )

    # Validate dependencies
    if not requests:
        logger.error("requests library not installed. Run: python3 -m pip install --break-system-packages requests")
        sys.exit(1)

    service = LogsOtaService(
        hub_url=args.hub_url,
        drone_id=args.drone_id,
        api_key=args.api_key,
        fc_connection=args.fc_connection if not args.no_fc else "",
        poll_interval=args.poll_interval,
        diagnostics_interval=args.diagnostics_interval,
        fc_webserver_url=args.fc_webserver_url,
        log_store_dir=args.log_store_dir,
        fc_enabled=not args.no_fc,
    )

    # Handle signals
    def signal_handler(sig, frame):
        service.stop()

    signal.signal(signal.SIGINT, signal_handler)
    signal.signal(signal.SIGTERM, signal_handler)

    # If --no-fc, skip FC connection
    if args.no_fc:
        service._fc_connected = False
        logger.info("Running without FC connection (--no-fc)")

    try:
        asyncio.run(service.run())
    except KeyboardInterrupt:
        logger.info("Shutting down...")
        service.stop()


if __name__ == "__main__":
    main()
