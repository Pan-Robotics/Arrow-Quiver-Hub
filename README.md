# Quiver Hub

**A self-hosted ground station and data-pipeline platform for ArduPilot drones.**

[![Release](https://img.shields.io/github/v/release/Pan-Robotics/Arrow-Quiver-Hub)](https://github.com/Pan-Robotics/Arrow-Quiver-Hub/releases/latest)
[![Release build](https://github.com/Pan-Robotics/Arrow-Quiver-Hub/actions/workflows/release.yml/badge.svg)](https://github.com/Pan-Robotics/Arrow-Quiver-Hub/actions/workflows/release.yml)
![Node.js 22+](https://img.shields.io/badge/node-22%2B-339933)
![Platforms](https://img.shields.io/badge/desktop-Linux%20%7C%20Windows-blue)
![License: MIT](https://img.shields.io/badge/license-MIT-green)

Quiver Hub runs on the operator's laptop as a local web app (`http://localhost:3000`). It needs no cloud account, database server or external service. It brings live telemetry, camera and gimbal control, mission planning, flight-log analysis, log and firmware management, and custom data-pipeline apps together in one browser UI. A companion computer on each drone (a Raspberry Pi) runs a suite of services that the Hub installs with a single command.

It is developed for the [Arrow Quiver](https://github.com/Arrow-air/project-quiver) UAV and tested on its hardware: a Raspberry Pi 5 companion, CubeNode-ETH with ArduCopter 4.8, a SIYI A8 mini gimbal camera, and a Tattu smart battery on DroneCAN.

## Table of contents

- [Features](#features)
- [How it works](#how-it-works)
- [Quick start](#quick-start)
- [Installation](#installation)
- [Configuration](#configuration)
- [Companion computer](#companion-computer)
- [Flight controller requirements](#flight-controller-requirements)
- [Networking: Tailscale and pull mode](#networking-tailscale-and-pull-mode)
- [Feature status](#feature-status)
- [Reference](#reference)
- [Project structure](#project-structure)
- [Development](#development)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [Security](#security)
- [License](#license)
- [Acknowledgments](#acknowledgments)

## Features

The Hub is organised as apps in a persistent sidebar. Built-in apps are added from the App Store.

### Flight Telemetry
Live attitude, position, altitude, GPS and flight status from the flight controller (MAVLink, via MAVSDK). Shows the FC battery and, when present, a DroneCAN smart battery (`uavcan.equipment.power.BatteryInfo`). An FC with several battery monitors is reported as one configured instance (`FC_BATTERY_ID`).

### Camera Feed & Gimbal Control
- **Video:** low-latency WebRTC video from a SIYI A8 mini through go2rtc on the companion. The stream registers privately on the tailnet (or the drone subnet), with Tailscale Funnel as an opt-in.
- **Gimbal:** D-pad and absolute-angle control, centre and nadir.
- **Camera:** zoom, photo, record toggle, and live gimbal and camera status.
- **Pointing:** when ArduPilot drives the gimbal (`MNT1_TYPE` set), pointing goes through the flight controller's mount manager, so the RC sticks, missions and the Hub share it. Camera functions use the SIYI SDK over UDP.

### Mission Planner
Plan, upload and fly ArduPilot missions from the Hub.
- **Plan** on street or satellite maps:
  - Waypoint types: waypoint, spline, loiter and land.
  - Per point: altitude reference (above home or terrain), hold time and per-leg speed.
  - Takeoff and return-to-launch are added automatically.
  - Undo and redo.
- **Patterns:** survey (concave areas and crosshatch), perimeter, orbit and spiral, plus reusable templates.
- **Fences and rally points:** inclusion and exclusion polygons and circles, written to the FC's own fence and rally stores.
- **Checks before upload:** limits, crossing fence edges, waypoints inside an exclusion fence or outside every inclusion fence, and points that are unreachable after a land.
- **Fly:** Upload, Arm, Start, Pause and RTL through the companion's `mission-planner` service.
  - The status changes only when the drone confirms.
  - Arm and Start run only if the FC holds exactly the plan on screen, expire after 15 s, and are never retried.
  - Pause and RTL are handled before anything else, and RTL cancels any queued Arm or Start.
- **Files:** import and export QGroundControl `.plan` (mission, fence and rally) and ArduPilot `.waypoints`.

### Flight Analytics
In-browser ArduPilot DataFlash parser for `.BIN` and `.log` files:
- 18 charts in 6 categories: attitude, navigation, power, vibration, radio and EKF.
- A flight-mode timeline, and a GPS track map with an altitude gradient.
- Click-a-mode and brush-select zoom.
- A flight summary with Markdown export.
- Side-by-side log comparison.

### Logs & OTA
- **FC logs:** list and download `.BIN` logs from the FC's SD card.
  - The main path is HTTP from the FC's Lua web server ([`net_webserver_put.lua`](companion_scripts/net_webserver_put.lua)), with MAVLink FTP as a fallback.
  - Downloaded logs can be saved to the PC or sent to Flight Analytics.
- **Firmware:** upload `.abin`/`.apj` firmware and request an FC flash, with progress tracking.
- **Diagnostics:** companion CPU, memory, disk and temperature gauges, systemd service states and network interfaces.
- **Remote logs:** live `journalctl` streaming from any companion service.

### Drone Configuration
- **Drones and keys:** register drones and manage per-drone API keys (generate, revoke, reactivate, describe).
- **Connection tests:** check each endpoint, with latency.
- **Jobs and files:** queue files for delivery to the drone and view the job history.
- **Install:** build the one-command companion install.
- **Data plane and control:**
  - Switch a drone between push and pull mode.
  - Take or release the single-writer control lease.
  - Send typed payload commands.
  - View the drone's capability manifest.
- **Existing drones (multi-Hub):**
  - **Add Existing Drone** brings a drone that's already installed for another Hub onto this one, so several Hubs can watch it and take turns holding control.
  - The drone can come from the drones discovered among this machine's tailnet peers, from a share code, or from details entered by hand.
  - It uses the drone's own API key, and the drone checks that key before anything is saved.
  - **Share Drone** produces the share code (it contains the key).

### App Store, App Builder and custom apps
Build data-pipeline apps without changing the core code, in four steps:
1. **Data source:** your own ingest endpoint, a subscription to an existing stream, or WebSocket passthrough.
2. **Parser:** a Python `parse_payload()` function with an output `SCHEMA`, run in a sandboxed subprocess and tested before saving.
3. **UI:** drag and drop text, gauge, line chart, bar chart, LED, map, video and 2D/3D point-cloud widgets onto a layout.
4. **Publish:** save with versioning.

**Example apps.** The App Store's Example Apps section installs ready-made custom apps that you can open in the App Builder and adapt.
- **RPLidar Terrain Mapping** shows live 2D and 3D views of LiDAR scans posted to `/api/rest/pointcloud/ingest` (or sent as a HubLink `pointcloud` frame), with point counts and average range.
- It is no longer a fixed app on the app bar, because no Quiver service feeds the point-cloud endpoint by default. On the reference airframe, the S2 LiDAR is wired to the FC for proximity sensing.

Custom apps render live in the sidebar. App Management provides editing, version history and rollback.

## How it works

```mermaid
flowchart LR
    subgraph Laptop["Operator laptop"]
        UI["Browser UI<br/>(React)"] <-->|"tRPC + Socket.IO"| Hub["Quiver Hub server<br/>Express · SQLite · ./data"]
    end
    subgraph Drone["Drone"]
        subgraph Pi["Companion computer (Raspberry Pi)"]
            HL["hublink"]
            TF["telemetry-forwarder"]
            HC["quiver-hub-client"]
            LO["logs-ota"]
            MP["mission-planner"]
            CAM["siyi-camera · go2rtc · camera-stream"]
            MR["mavlink-router"]
        end
        FC["Flight controller<br/>ArduPilot"]
        SIYI["SIYI A8 mini"]
    end
    Hub <-->|"pull: Hub dials in (tailnet)"| HL
    TF --> HL
    HC & LO & MP & CAM -->|"REST · jobs · Socket.IO"| Hub
    TF & LO & MP & CAM -->|"local UDP"| MR
    MR <-->|"MAVLink (TCP or serial)"| FC
    LO -->|"HTTP :8080 (Lua web server)"| FC
    CAM <-->|"SIYI SDK (UDP) · RTSP"| SIYI
    FC -->|"mount driver (serial)"| SIYI
```

- **Browser and Hub.** The browser talks to the Hub over tRPC (HTTP) for requests and Socket.IO for live data. The Hub stores everything in an embedded SQLite database and on the local filesystem under `./data/`, and applies its own migrations at startup.
- **Live data.** In **pull mode** (the default when the drone is on Tailscale), the Hub subscribes to the drone's HubLink service, and the telemetry forwarder posts into HubLink locally. In **push mode** (same-network bench setups), the companion posts to the Hub's REST endpoints directly.
- **Commands.** The Hub queues jobs: file delivery, log scans and downloads, firmware flashes, and mission upload, arm, start, pause and RTL. Each companion service polls the queue and claims only the job types it handles.
- **Flight controller.** The MAVLink router holds the single link to the FC and shares it with every MAVSDK service, so the FC's limited MAVLink ports (e.g. ArduPilot's two-client network TCP server) are never a constraint. It also serves Mission Planner and other ground stations over TCP on port 5760 of the Pi's drone-subnet address.

## Quick start

**Run a packaged release.** You need Node.js 22+ and pnpm (`corepack enable`). Download the asset for your desktop from the [latest release](https://github.com/Pan-Robotics/Arrow-Quiver-Hub/releases/latest), then:

```bash
# Linux
tar xzf quiver-hub-<version>-linux.tar.gz && cd quiver-hub-<version>-linux
pnpm install --prod
pnpm app:install          # adds "Quiver Hub" to the app launcher, or run `pnpm app`
```

```powershell
# Windows (PowerShell), after extracting the zip to a permanent folder, e.g. C:\QuiverHub
cd C:\QuiverHub\quiver-hub-<version>-windows
pnpm install --prod
pnpm app:install          # builds QuiverHub.exe + Start Menu/Desktop shortcuts, or run `pnpm app`
```

**Run from source:**

```bash
git clone https://github.com/Pan-Robotics/Arrow-Quiver-Hub.git
cd Arrow-Quiver-Hub
pnpm install
pnpm dev                  # http://localhost:3000 with hot reload
```

Then open **Drone Configuration** to register a drone, generate an API key, and copy the companion install command.

## Installation

### Requirements

| | |
|---|---|
| Desktop | Linux or Windows 10/11 (macOS works with `pnpm dev` / `pnpm app`, without a desktop launcher) |
| Runtime | Node.js 22+, pnpm (`corepack enable`; the version is pinned in `package.json`) |
| Optional | Python 3, only for custom-app parsers (Linux `python3`; Windows `py` or `python`; override with `QUIVER_PYTHON=<path>`) |

No database server, object store or cloud account is needed. On first start the Hub creates `./data/quiver.db` and `./data/storage/`.

### Production build

```bash
pnpm install
pnpm build                # client → dist/public, server → dist/index.js
pnpm start                # node dist/index.js
```

The server listens on all interfaces (`0.0.0.0:3000`) so companion computers can reach it. If the port is busy, it moves to the next free one and logs it.

### Desktop app (one click)

`pnpm app:install` builds the Hub once and adds launchers:

| | Linux (freedesktop) | Windows 10/11 |
|---|---|---|
| Start | **Quiver Hub** in the app launcher | **Quiver Hub** in the Start Menu and on the Desktop |
| Stop | **Quiver Hub (Stop)** | Start Menu → Quiver Hub → **Stop Quiver Hub** |
| Runs | `scripts/quiver-hub` | `QuiverHub.exe` (no console; falls back to `scripts\quiver-hub.cmd`) |

- **`QuiverHub.exe`** is compiled locally from [scripts/QuiverHubLauncher.cs](scripts/QuiverHubLauncher.cs) with the C# compiler built into Windows. It isn't downloaded, so SmartScreen doesn't flag it. Rebuild it with `pnpm app:exe`.
- **Clicking the launcher** starts the server detached and opens a browser window (Chrome, Chromium or Edge app mode when available). Clicking again while it runs just reopens the window. `pnpm app` and `pnpm app:stop` do the same from a terminal.
- **Node.js** is located at click time (PATH, nvm, fnm, volta or system installs), so upgrading Node doesn't break the launcher.
- **Rebuilds:** sources newer than the build (e.g. after `git pull`) trigger a rebuild on the next click. `QUIVER_NO_BUILD=1` turns this off.
- **One Hub per checkout:** a second click never starts a second server over the same `./data`.
- **Options and files:**
  - Port: `QUIVER_PORT` (default 3000).
  - Headless start: `QUIVER_NO_BROWSER=1`.
  - Logs: `data/hub.log` (`data\launcher.log` for `QuiverHub.exe`).
- **Windows Firewall:** allow Node.js on private networks so the drone can reach the Hub.

### Release packages

Each [release](https://github.com/Pan-Robotics/Arrow-Quiver-Hub/releases) has a Linux and a Windows package. Each one contains:
- the prebuilt app
- the database migrations
- that platform's launcher
- `companion_scripts/`
- an `INSTALL.md`
- a `release.json` recording the commit

Pushing a `v*` tag builds, tests and smoke-tests both packages in CI ([release.yml](.github/workflows/release.yml)) before publishing. To build locally:

```bash
pnpm package              # this platform (or package:linux / package:windows) → release/
node scripts/smoke-release.mjs   # install the package in a temp folder, start it, check UI + Pi installer
```

## Configuration

All settings are optional. Put overrides in `.env` next to `package.json` (see [.env.example](.env.example)).

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | Listen port (moves to the next free port if busy) |
| `HOST` | `0.0.0.0` | Bind address; `127.0.0.1` keeps the Hub local-only |
| `DATABASE_URL` | `./data/quiver.db` | SQLite file (path or `file:` URL) |
| `STORAGE_DIR` | `./data/storage` | Uploaded files: logs, firmware, media |
| `PUBLIC_BASE_URL` | tailnet address, else request host | Base URL handed to drones in jobs and shown in the install command |
| `HUB_ID` | `hub-<hostname>` | This Hub's identity when it holds a drone's control lease; make it unique per laptop |

**Data and backups.** All state is in `./data/` (`quiver.db` and `storage/`). Copy that folder to back up or move an installation.

## Companion computer

### One-command install

In **Drone Configuration → Install on the companion computer**, enter the Hub's address as the Pi reaches it (its drone-subnet or tailnet address, not `localhost`). Then run the generated command on the Pi:

```bash
curl -fsSL http://<hub-address>:3000/companion/install.sh | sudo bash -s -- \
    --hub-url http://<hub-address>:3000 --drone-id <drone-id> --api-key-prompt
```

The installer:
- downloads the suite from the Hub and checks every file against a SHA-256 manifest
- checks the API key with the Hub before installing anything
- keeps an existing `.env` on a Pi that is already set up
- never changes network interfaces or Tailscale
- runs unattended

Re-run the same command to update. Common options:

| Option | Effect |
|---|---|
| `--services hub,telemetry,logs-ota` | The default set; pull mode adds `hublink` automatically |
| `--services …,router,mission` | Mission Planner, with the MAVLink router sharing one FC link |
| `--services …,camera` | go2rtc video, SIYI control and camera registration |
| `--set KEY=VALUE` | Any companion setting, e.g. `FC_CONNECTION=tcp`, `STREAM_TYPE=main`, `FC_BATTERY_ID=1` |
| `--disable-uavcan` | Companion without a CAN bus |
| `--dry-run` | Verify the download and print the plan without changing anything |

Full options, per-service installers and settings: [companion_scripts/README.md](companion_scripts/README.md) and [COMPANION_SERVICES.md](companion_scripts/COMPANION_SERVICES.md).

### Services

| Service (systemd unit) | Script | Purpose |
|---|---|---|
| `quiver-hub-client` | `raspberry_pi_client.py` | File delivery and config jobs (remote writes are opt-in) |
| `telemetry-forwarder` | `telemetry_forwarder.py` | FC telemetry (MAVSDK) and DroneCAN battery data |
| `logs-ota` | `logs_ota_service.py` | FC log scan and download, firmware flash, diagnostics, remote log streaming |
| `hublink` | `hublink_service.py` | Pull mode: Hubs subscribe over the tailnet; single-writer control lease |
| `mission-planner` | `mission_planner.py` | Mission upload (with read-back), arm, start, pause and RTL |
| `mavlink-router` | `mavlink_router.py` | Shares one FC link (TCP or serial) with every MAVSDK service over local UDP |
| `siyi-camera` | `siyi_camera_controller.py` | Camera functions over the SIYI SDK (UDP); gimbal pointing via the FC or the SDK |
| `go2rtc` / `camera-stream` | `camera_stream_service.py` | RTSP → WebRTC, and stream registration with the Hub |

Every service restarts on failure and logs to journald. `diagnose_companion.sh` reports the suite's state.

### FC maintenance tool

[`fc_tool.py`](companion_scripts/fc_tool.py) maintains the flight controller from the Pi through the router. Write commands refuse while the vehicle is armed.

```bash
python3 fc_tool.py prearm                       # the FC's own pre-arm failures
python3 fc_tool.py set AUTO_OPTIONS=2           # full parameter backup first, then write + read back
python3 fc_tool.py restore <backup>.json AUTO_OPTIONS
python3 fc_tool.py upload-script net_webserver_put.lua   # copy to /APM/scripts, verify, restart scripting
python3 fc_tool.py reboot
python3 fc_tool.py bench-start                  # before a props-off session: save hover thrust, pause hover learning
python3 fc_tool.py bench-end                    # after it: restore both, report any drift
```

With `MOT_HOVER_LEARN=2`, a props-off arming session makes the FC learn and save a hover throttle at its ceiling. `bench-start` and `bench-end` keep the flight value safe.

## Flight controller requirements

| For | ArduPilot setting |
|---|---|
| Fences, rally points, MAVLink FTP, Remote ID BasicID | MAVLink 2 on the port the companion uses (`NET_Pn_PROTOCOL` / `SERIALn_PROTOCOL = 2`) |
| Hub-started missions taking off from the ground | `AUTO_OPTIONS` includes 2; start within `DISARM_DELAY` of arming |
| Log downloads over HTTP | `SCR_ENABLE=1` and `net_webserver_put.lua` in `APM/scripts` (`fc_tool.py upload-script`) |
| FC-owned gimbal | `MNT1_TYPE` set (e.g. 8 = SIYI on a serial port); the companion points it through the mount manager |
| Arming with Remote ID enforced | A GCS (e.g. QGroundControl) supplying the operator location and BasicID |

## Networking: Tailscale and pull mode

Outside the bench, a drone has its own 4G or Wi-Fi uplink, so the Hub and the drones share a Tailscale tailnet ([infra/tailscale/](infra/tailscale/)).
- **Pull mode.** The drone runs HubLink on `:8765`, and Hubs dial into it. Many Hubs can watch one drone, but exactly one holds the control lease that allows commands.
- **Drone to Hub.** The drone reaches the Hub only for jobs, log uploads and camera registration, at the Hub's tailnet address. The Hub detects that address and puts it in the install command. `PUBLIC_BASE_URL` overrides it.
- **Registration.** On a Pi with a tailnet identity, the installer defaults to pull mode and registers the drone with the Hub itself. `--push` keeps classic push mode for same-network setups.
- **Several Hubs, one drone.** A second Hub adds a drone that's already in service with **Add Existing Drone**: it picks the drone from the tailnet, or uses a share code from the first Hub. The second Hub then watches the drone and can take the control lease. Missions, FC logs, firmware, file jobs and the camera stream stay with the Hub the drone was installed against (its `HUB_URL`).
- **Shared nodes.** If the drone belongs to a different tailnet that is *shared* with yours, sharing is one-way. The Hub's machine must also be shared back to the drone's tailnet. Use the Hub's tailnet IP in `--hub-url`, because MagicDNS names of shared-in machines don't resolve on the receiving side.

Design: [Tailscale_Network_Architecture.md](docs/architecture/Tailscale_Network_Architecture.md). Wire protocol: [Quiver_Drone_Stream_Protocol.md](docs/architecture/Quiver_Drone_Stream_Protocol.md).

## Feature status

"Verified on hardware" means tested end to end on the Arrow Quiver test aircraft. The rest is covered by automated tests and simulation.

| Feature | Status |
|---|---|
| Local Hub, embedded SQLite, desktop launcher, Linux and Windows releases | Released |
| One-command companion install and update | Verified on hardware |
| Flight Telemetry (FC + DroneCAN battery) | Verified on hardware |
| HubLink pull mode, control lease, capability manifest | Verified on hardware |
| MAVLink router | Verified on hardware |
| Mission Planner: upload with fence and rally, arm, start, pause, RTL | Verified on hardware (props off) |
| Camera video and gimbal control (FC-owned gimbal) | Verified on hardware |
| Logs & OTA: FC log listing over HTTP, diagnostics | Verified on hardware |
| Logs & OTA: firmware flash | Implemented; not yet verified on hardware |
| Flight Analytics | Implemented |
| RPLidar Terrain Mapping (example custom app) | Implemented; no point-cloud source on the test aircraft |
| App Store, App Builder, custom apps, versioning | Implemented |

## Reference

<details>
<summary><strong>REST API</strong> (companion computers; ingest bodies carry <code>api_key</code> and <code>drone_id</code>)</summary>

| Endpoint | Method | Purpose |
|---|---|---|
| `/api/rest/health` | GET | Health check |
| `/api/rest/test-connection` | POST | Validate an API key and drone ID |
| `/api/rest/drone/connection` | GET / POST | Read or register a drone's data-plane mode (push/pull, tailnet host, stream port) |
| `/api/rest/telemetry/ingest` | POST | Flight telemetry |
| `/api/rest/pointcloud/ingest` | POST | LiDAR scan |
| `/api/rest/pointcloud/latest/:droneId` | GET | Latest scan (polling fallback) |
| `/api/rest/camera/status` | POST | Camera and gimbal status |
| `/api/rest/camera/stream-register` / `stream-unregister` | POST | Register or remove a WebRTC stream URL |
| `/api/rest/camera/stream-status/:droneId` | GET | Current stream URL |
| `/api/rest/camera/whep-proxy/:droneId` | POST | WHEP signalling relay to go2rtc |
| `/api/rest/flightlog/upload` | POST | Upload a flight log |
| `/api/rest/logs/fc-list` | POST | Report FC log files |
| `/api/rest/logs/fc-progress` | POST | FC log download progress |
| `/api/rest/logs/fc-upload` | POST | Upload an FC log (base64) |
| `/api/rest/logs/fc-upload-multipart` | POST | Upload an FC log (multipart, preferred) |
| `/api/rest/logs/fc-download/:logId` | GET | Stream a stored FC log to the browser |
| `/api/rest/firmware/progress` | POST | Firmware flash progress |
| `/api/rest/diagnostics/report` | POST | Companion health snapshot |
| `/api/rest/payload/:appId/ingest` | POST | Custom-app payload |
| `/companion/install.sh`, `/companion/manifest.json`, `/companion/files/*` | GET | Companion installer, SHA-256 manifest and suite files |
| `/files/*` | GET | Stored files |

</details>

<details>
<summary><strong>Socket.IO events</strong></summary>

| Event | Direction | Purpose |
|---|---|---|
| `subscribe` / `unsubscribe` | Browser → Hub | A drone's data room |
| `subscribe_camera`, `subscribe_app`, `subscribe_logs`, `subscribe_stream`, `subscribe_capabilities`, `subscribe_control` (+ `unsubscribe_*`) | Browser → Hub | Camera, custom-app, logs, stream, capability and control rooms |
| `register_companion` | Companion → Hub | Companion service registration |
| `camera_command` | Browser → Hub → Companion | Gimbal and camera command |
| `log_stream_request` | Browser → Hub → Companion | Start or stop remote `journalctl` streaming |
| `log_stream_line` | Companion → Hub | Raw journal lines |
| `telemetry`, `telemetry_update` | Hub → Browser | Flight telemetry |
| `pointcloud`, `pointcloud_update` | Hub → Browser | LiDAR scans |
| `camera_status`, `camera_response`, `camera_stream` | Hub → Browser | Camera status, command results, stream URL |
| `app_data` | Hub → Browser | Parsed custom-app data |
| `fc_log_progress`, `firmware_progress` | Hub → Browser | Log download and firmware flash progress |
| `diagnostics`, `log_stream` | Hub → Browser | Companion health and buffered journal lines |
| `capabilities`, `control_status` | Hub → Browser | A drone's capability manifest and control-lease holder |

</details>

<details>
<summary><strong>tRPC routers</strong> (browser ↔ Hub)</summary>

| Router | Procedures |
|---|---|
| `system` | `health`, `hubAddresses` |
| `auth` | `me` (always the single local operator) |
| `telemetry` | `ingest`, `getRecentTelemetry` |
| `pointcloud` | `ingest`, `getDrones`, `getRecentScans`, `getStats` |
| `drones` | `list`, `register`, `update`, `delete`, `testConnection`, `getApiKeys`, `generateApiKey`, `revokeApiKey`, `reactivateApiKey`, `deleteApiKey`, `updateApiKeyDescription`, `setConnection`, `controlStatus`, `capabilities`, `acquireControl`, `releaseControl`, `sendCommand`, `discover`, `importExisting`, `shareCode` |
| `droneJobs` | `createJob`, `getAllJobs`, `getPendingJobs`, `acknowledgeJob`, `completeJob`, `uploadFile`, `getFile`, `getFiles`, `deleteFile` |
| `missions` | `list`, `get`, `create`, `save`, `delete`, `duplicate`, `setStatus`, `upload`, `arm`, `start`, `pause`, `rtl`, `jobs`, `templates`, `saveTemplate`, `deleteTemplate` |
| `flightLogs` | `list`, `getById`, `upload`, `update`, `delete`, `uploadNotes`, `uploadMedia`, `downloadBinary` |
| `fcLogs` | `list`, `get`, `requestScan`, `requestDownload`, `sendToAnalytics`, `delete` |
| `firmware` | `list`, `get`, `upload`, `requestFlash`, `delete`, `clearFailed` |
| `diagnostics` | `latest` |
| `appBuilder` | `testParser`, `validateParser`, `extractSchema`, `getAvailableStreams`, `saveApp`, `listApps`, `getAppById`, `updateApp`, `installApp`, `uninstallApp`, `getUserApps`, `getVersionHistory`, `rollbackToVersion`, `sendTestPayload`, `deleteApp` |

</details>

<details>
<summary><strong>Job queue</strong> (Hub → companion)</summary>

Jobs go from `pending` to `in_progress` to `completed`, `failed` or `expired`. Each service claims only its own job types.

| Job | Service | What it does |
|---|---|---|
| `upload_file`, `update_config` | `quiver-hub-client` | Deliver a file or write a JSON config under approved data folders (requires `ALLOW_REMOTE_FILE_WRITES`) |
| `scan_fc_logs`, `download_fc_log` | `logs-ota` | List or download FC logs (HTTP from the FC web server, MAVLink FTP fallback) |
| `flash_firmware` | `logs-ota` | Flash FC firmware with stage monitoring |
| `upload_mission` | `mission-planner` | Write the mission, fence and rally items, then confirm by reading the mission back |
| `arm_vehicle`, `start_mission` | `mission-planner` | Arm; switch to AUTO only if armed and holding the expected plan (expire after 15 s, never retried) |
| `pause_mission`, `rtl` | `mission-planner` | Hold or return to launch; handed out before all other jobs, and RTL cancels a queued Arm, Start or Upload |

</details>

<details>
<summary><strong>Database</strong> (SQLite, 20 tables, migrated at startup)</summary>

| Area | Tables |
|---|---|
| Operator | `users` (the single local operator) |
| Drones | `drones`, `apiKeys`, `droneJobs`, `droneFiles` |
| Sensor data | `telemetry`, `scans` |
| Logs and firmware | `flightLogs`, `fcLogs`, `firmwareUpdates`, `systemDiagnostics` |
| Missions | `missions`, `missionWaypoints`, `missionFences`, `missionRallyPoints`, `missionTemplates` |
| Custom apps | `customApps`, `userApps`, `appVersions`, `appData` |

</details>

## Project structure

```
client/src/
  pages/                Home (app shell), DroneConfig, AppManagement
  components/apps/      Telemetry, CameraFeed, mission/ (Mission Planner), FlightAnalytics,
                        LogsOta, AppStore, AppBuilder, UIBuilder, AppRenderer
  components/widgets/   Point-cloud canvases (2D/3D) and chart widgets
server/
  _core/                Express + tRPC bootstrap, Vite integration, system router
  routers.ts            tRPC procedures        missionsRouter.ts / missionsDb.ts  Mission Planner
  rest-api.ts           Companion REST API     websocket.ts                       Socket.IO
  droneSubscriber.ts    Pull-mode HubLink client and control lease
  droneJobsDb.ts        Job queue              companionSuite.ts                  Serves the Pi installer
  parserExecutor.ts     Custom-app parser sandbox (Python)
shared/
  mission/              Plan compiler, validation, patterns, QGC/WPL I/O (shared by browser, server, tests)
drizzle/                Schema and migrations
companion_scripts/      Raspberry Pi services, installers, FC tools and Lua scripts
infra/tailscale/        Tailnet setup scripts and ACL template
scripts/                Desktop launchers, release packaging and smoke test
docs/                   Architecture, pipelines, specifications, SDK
```

## Development

```bash
pnpm dev                 # Hub with hot reload
pnpm check               # TypeScript
pnpm test                # Vitest
pnpm test:privileged     # Linux: also the installer suites that need root (unprivileged user namespace)
pnpm format              # Prettier
pnpm db:push             # generate and apply a Drizzle migration after editing drizzle/schema.ts
```

- **On Windows**, `pnpm test` skips the `companion-*` suites: they exercise the Pi-side bash, systemd and Python code and need a Linux userland. They run in the Linux CI job.
- **Line endings:** `.gitattributes` pins LF for `companion_scripts/`, which is served to the Pi byte for byte. The Hub also normalises those files when serving them.

## Documentation

- [docs/README.md](docs/README.md): index of architecture documents, pipeline references and specifications
- [companion_scripts/README.md](companion_scripts/README.md) and [COMPANION_SERVICES.md](companion_scripts/COMPANION_SERVICES.md): companion install, services and settings
- [docs/LOGS_OTA_PIPELINE.md](docs/LOGS_OTA_PIPELINE.md): Logs & OTA pipeline
- [docs/ARDUPILOT_WEBSERVER_SETUP.md](docs/ARDUPILOT_WEBSERVER_SETUP.md): FC web server setup
- [docs/PARSER_OUTPUT_FORMAT.md](docs/PARSER_OUTPUT_FORMAT.md) and [docs/UI_SCHEMA_SPEC.md](docs/UI_SCHEMA_SPEC.md): custom-app parser and UI specifications

## Contributing

Issues and pull requests are welcome. Work happens on `dev`, and `main` tracks releases.

1. Branch from `dev`.
2. Keep `pnpm check` and `pnpm test` green, and add tests with behaviour changes. Companion code has Python-driving tests under `server/companion-*.test.ts`.
3. Open a pull request against `dev` describing the change and how it was tested, including any hardware testing.

Work on the Arrow Quiver project itself is coordinated in [Arrow-air/project-quiver](https://github.com/Arrow-air/project-quiver).

## Security

- **No login on the operator UI.** Anyone who can reach the Hub's port is the operator and can, for example, queue a firmware flash. Keep the Hub on a trusted network (the drone subnet or a tailnet), or bind it to `127.0.0.1` and use an authenticated tunnel.
- **Companion authentication.** Companion computers authenticate with per-drone API keys.
- **Integrity.** The companion installer verifies every file against the Hub's SHA-256 manifest.

Please report vulnerabilities to the maintainers privately rather than in a public issue.

## License

MIT, as declared in [package.json](package.json).

## Acknowledgments

- [ArduPilot](https://ardupilot.org/): DataFlash format, MAVLink FTP and the [`net_webserver.lua`](https://github.com/ArduPilot/ardupilot/blob/master/libraries/AP_Scripting/applets/net_webserver.lua) applet this project's FC web server is based on
- [MAVSDK](https://mavsdk.mavlink.io/) for flight-controller communication
- [SIYI](https://siyi.biz/) A8 mini gimbal camera SDK
- [go2rtc](https://github.com/AlexxIT/go2rtc) for RTSP → WebRTC
- [Tailscale](https://tailscale.com/) for drone networking
- [SLAMTEC](https://www.slamtec.com/) RPLidar
- [tRPC](https://trpc.io/), [shadcn/ui](https://ui.shadcn.com/), [Leaflet](https://leafletjs.com/) and [OpenStreetMap](https://www.openstreetmap.org/)
