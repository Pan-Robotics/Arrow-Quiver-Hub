# Quiver Hub

**Modular UAV Ground Station & Data Pipeline Platform**

Quiver Hub is a self-contained, locally run web ground station for managing unmanned aerial vehicle data pipelines. It runs on the operator's laptop (one command, browser at `http://localhost:3000`) with an embedded SQLite database and local file storage, and needs no cloud account or external service. It aggregates real-time sensor streams, post-flight analytics, drone configuration, over-the-air firmware updates, and a developer-extensible app framework into a single-page application. The platform follows a **hub-and-spoke model**: a persistent sidebar provides instant access to any installed application, while a pluggable App Builder allows developers to create new data pipeline apps without modifying the core codebase.

---

## Architecture

The system consists of three tiers: the browser-based frontend, the Node.js server, and one or more companion computers (typically Raspberry Pi units mounted on drones). The browser communicates with the server via tRPC over HTTP for CRUD operations and Socket.IO over WebSocket for real-time data. Companion computers push sensor data to REST endpoints, poll a job queue for reverse commands, and maintain persistent Socket.IO connections for bidirectional streaming.

```
┌──────────────────────────────────────────────────────────────────────┐
│                         Quiver Hub Web UI                            │
│  ┌───────────┐  ┌──────────────────────────────────────────────────┐ │
│  │  Sidebar   │  │  Active App Window                              │ │
│  │  (AppBar)  │  │   LidarApp · TelemetryApp · CameraFeedApp      │ │
│  │            │  │   FlightAnalyticsApp · LogsOtaApp               │ │
│  │  [+] Store │  │   DroneConfig · AppRenderer (custom apps)       │ │
│  └───────────┘  └──────────────────────────────────────────────────┘ │
└─────────────────────────────┬────────────────────────────────────────┘
                              │  tRPC (HTTP)  +  Socket.IO (WS)
┌─────────────────────────────┴────────────────────────────────────────┐
│                        Express Server                                │
│  ┌───────────┐  ┌───────────┐  ┌───────────┐  ┌─────────────────┐   │
│  │  tRPC     │  │  REST API │  │  WebSocket│  │ Parser Executor │   │
│  │  Router   │  │  /api/rest│  │  Server   │  │ (Python sandbox)│   │
│  └───────────┘  └───────────┘  └───────────┘  └─────────────────┘   │
│                         │                                            │
│  ┌──────────────────────┴───────────────────────────────────────┐    │
│  │  Drizzle ORM → SQLite (data/quiver.db)   Files (data/storage)│    │
│  └──────────────────────────────────────────────────────────────┘    │
└─────────────────────────────▲────────────────────────────────────────┘
                              │  REST + Socket.IO
┌─────────────────────────────┴────────────────────────────────────────┐
│                Companion Computer (Raspberry Pi)                     │
│                                                                      │
│  telemetry_forwarder.py → POST /api/rest/telemetry/ingest            │
│  raspberry_pi_client.py → tRPC droneJobs.getPendingJobs (polling)    │
│  camera_stream_service.py → POST /api/rest/camera/stream-register    │
│  siyi_camera_controller.py → Socket.IO (gimbal commands/status)      │
│  logs_ota_service.py → REST + Socket.IO (logs, OTA, diagnostics)     │
│    ├─ FCLogSyncer: HTTP GET from FC net_webserver (primary)          │
│    ├─ Multipart upload to Hub storage (preferred, base64 fallback)   │
│    └─ MAVFTP fallback if FC webserver unreachable                    │
└──────────────────────────────┬───────────────────────────────────────┘
                               │  HTTP (port 8080)
┌──────────────────────────────┴───────────────────────────────────────┐
│              Flight Controller (ArduPilot + net_webserver.lua)        │
│                                                                      │
│  net_webserver.lua — Lua scripting applet (AP_Scripting)             │
│    Serves SD card files over HTTP on port 8080 (WEB_BIND_PORT)       │
│    /mnt/APM/LOGS/ → HTML directory listing of .BIN log files         │
│    /mnt/APM/LOGS/00000042.BIN → direct file download                 │
│    / → status page (firmware, uptime, arm state, GPS)                │
│  Also accessible via MAVLink/MAVFTP (serial or TCP, used as fallback)│
└──────────────────────────────────────────────────────────────────────┘
```

### Technology Stack

| Layer | Technology |
|---|---|
| Frontend | React 19, TypeScript, Tailwind CSS 4, shadcn/ui, Recharts, Three.js, Leaflet, Socket.IO client |
| Backend | Express 4, tRPC 11, Socket.IO server, Drizzle ORM |
| Database | SQLite (embedded, `./data/quiver.db`, auto-migrated on boot) |
| File Storage | Local filesystem (`./data/storage`, served at `/files/*`) |
| Authentication | None for the operator UI (single local operator); per-drone API keys for companion computers |
| Parser Runtime | Python 3.11 subprocess sandbox (custom app parsers) |
| Companion Scripts | Python 3.11 with MAVSDK, aiohttp, python-socketio, psutil |
| FC Web Server | ArduPilot [net_webserver.lua](https://github.com/ArduPilot/ardupilot/blob/master/libraries/AP_Scripting/applets/net_webserver.lua) (Lua scripting applet, port 8080) |

### Key Directories

```
client/
  src/
    components/
      AppSidebar.tsx              ← Sidebar navigation with app icons
      apps/
        LidarApp.tsx              ← RPLidar point cloud visualization
        TelemetryApp.tsx          ← Flight telemetry dashboard
        CameraFeedApp.tsx         ← Gimbal camera control & status
        FlightAnalyticsApp.tsx    ← Post-flight log analysis
        LogsOtaApp.tsx            ← FC logs, OTA firmware, diagnostics, remote logs
        AppStore.tsx              ← App marketplace
        AppBuilder.tsx            ← 4-step app creation wizard
        AppRenderer.tsx           ← Runtime renderer for custom apps
        UIBuilder.tsx             ← Drag-and-drop widget layout editor
      widgets/
        PointCloudCanvas.tsx      ← Three.js 3D point cloud renderer
        PointCloudCanvas2D.tsx    ← HTML5 Canvas 2D polar renderer
        LineChartWidget.tsx       ← Rolling time-series chart
        BarChartWidget.tsx        ← Bar chart widget
    pages/
      Home.tsx                    ← Hub layout and app routing
      DroneConfig.tsx             ← Drone management panel
      AppManagement.tsx           ← Custom app administration
    hooks/
      useDroneSelection.ts       ← Per-app drone selection with persistence
    lib/
      flight-charts.ts           ← DataFlash parser and chart definitions
server/
  routers.ts                     ← tRPC procedures (auth, drones, apps, logs, OTA, diagnostics)
  rest-api.ts                    ← REST endpoints for companion computers
  websocket.ts                   ← Socket.IO event handling and broadcast functions
  parserExecutor.ts              ← Python sandbox for custom app parsers
  db.ts                          ← Core database query helpers
  logsOtaDb.ts                   ← Database helpers for FC logs, firmware, diagnostics
  droneJobsDb.ts                 ← Database helpers for drone job queue
  storage.ts                     ← Local file storage helpers (data/storage)
drizzle/
  schema.ts                      ← Database schema (15 tables)
companion_scripts/
  telemetry_forwarder.py         ← MAVLink + UAVCAN telemetry relay
  raspberry_pi_client.py         ← Job queue poller and file delivery client
  camera_stream_service.py       ← go2rtc + Tailscale WebRTC stream manager
  siyi_camera_controller.py      ← SIYI A8 Mini gimbal controller (Socket.IO)
  logs_ota_service.py            ← FC log download, OTA firmware, diagnostics, remote logs
  *.service                      ← Systemd unit files for each companion script
  install_*.sh                   ← Interactive install scripts for Pi deployment
docs/
  LOGS_OTA_PIPELINE.md           ← Logs & OTA pipeline architecture
  PARSER_OUTPUT_FORMAT.md        ← Custom parser output specification
  UI_SCHEMA_SPEC.md              ← UI Builder schema specification
  QUIVER_DEPLOYMENT_TEMPLATE.md  ← Edge deployment template for custom parsers
  architecture/                  ← System architecture documents
  sdk/                           ← SDK documentation (5 levels)
  reference/                     ← SIYI SDK docs, Flight-Log-Analyser reference
  archive/                       ← Historical test findings and debug notes
shared/
  types.ts                       ← Shared TypeScript types
```

---

## Applications

### RPLidar Terrain Mapping (Core)

Real-time 2D LiDAR point cloud visualization from an RPLidar sensor. Supports both a 2D polar canvas view with distance-based color gradient and a 3D WebGL view with orbit controls and elevation mapping. Includes a demo mode for testing without hardware.

### Flight Telemetry

Real-time flight controller dashboard displaying attitude (roll, pitch, yaw), position (lat, lon, altitude), GPS status, battery voltage (FC and UAVCAN), and flight status. Data arrives via the `telemetry_forwarder.py` companion script, which reads MAVLink telemetry via MAVSDK and optionally monitors UAVCAN battery data via DroneCAN.

### Camera Feed & Gimbal Control

Gimbal camera interface with D-pad rotation controls, zoom slider, photo/record triggers, and live status display (connection, angles, recording, HDR). Video streams via WebRTC through go2rtc and Tailscale Funnel for sub-second latency. Commands relay through Socket.IO to the `siyi_camera_controller.py` companion script, which communicates with the SIYI A8 Mini via its UDP SDK.

### Flight Analytics

Post-flight log analysis with a full ArduPilot DataFlash binary parser running in the browser. Parses `.BIN` and `.log` files into 18 chart types across 6 categories (Attitude, Navigation, Power, Vibration, Radio, EKF). Features include a color-coded flight mode timeline, GPS track map with altitude gradient, mode-based filtering (click a mode segment to zoom all charts), brush-select zoom (click-and-drag on any chart), flight summary with Markdown export, side-by-side log comparison, and instant restore across app switches via module-level cache.

### Logs & OTA Updates

Four-tab interface for remote flight controller management and companion computer monitoring, powered by the `logs_ota_service.py` companion script:

**FC Logs** — Scan the flight controller's SD card for `.BIN` and `.log` files. The primary data path uses HTTP via the ArduPilot [`net_webserver.lua`](https://github.com/ArduPilot/ardupilot/blob/master/libraries/AP_Scripting/applets/net_webserver.lua) applet running on the FC (port 8080): the `FCLogSyncer` class in `logs_ota_service.py` parses the HTML directory listing at `/mnt/APM/LOGS/`, downloads files to a local cache on the Pi, and uploads them to Hub storage. MAVFTP is retained as a fallback when the FC web server is unreachable. Completed logs can be saved directly to the user's PC via a server-side download proxy (`GET /api/rest/logs/fc-download/:logId`) that streams the stored file from disk with `Content-Disposition: attachment`. For logs still on the FC, the download button dispatches the companion job and auto-triggers the browser download once the upload completes. Completed logs can also be sent directly to the Flight Analytics app for parsing (checks if the app is installed first). The companion script supports both multipart file upload (preferred, no base64 overhead) and base64 JSON upload (backward-compatible fallback). Real-time download progress via WebSocket.

**OTA Updates** — Upload firmware files (`.abin`/`.apj`, max 50 MB) and flash them to the flight controller via MAVFTP. Monitors the ArduPilot firmware rename sequence (`ardupilot.abin` → `ardupilot-verify.abin` → `ardupilot-flash.abin` → `ardupilot-flashed.abin`) with real-time progress. Includes a safety warning dialog before flashing.

**Diagnostics** — Live system health gauges (CPU, memory, disk, temperature) with color-coded thresholds, systemd service status grid (active/inactive/failed), and network interface table (IP, RX/TX bytes). Data collected every 10 seconds via `psutil` on the companion computer.

**Remote Logs** — Real-time terminal view of `journalctl` output from any companion service (telemetry-forwarder, logs-ota, camera-stream, siyi-camera, quiver-hub-client). Start/stop streaming with service selector dropdown. Lines arrive via Socket.IO in buffered batches.

### Drone Configuration

Administration panel for managing drones and connectivity. Register drones, generate and manage API keys, run multi-endpoint connection tests with latency reporting, upload files for drone delivery, view job history, and generate ready-to-use Python relay configuration snippets.

### Mission Planner

Plan, upload and fly ArduPilot waypoint missions from the Hub.

- **Plan** on a street or satellite map: click to add waypoints (waypoint, spline, loiter, land), drag to move, set altitude, reference (above home or terrain), hold time and per-leg speed. Takeoff, mission speed and return-to-launch are added automatically, and every edit can be undone (Ctrl+Z / Ctrl+Y).
- **Patterns**: survey lines over a drawn area (concave shapes and crosshatch included), perimeter, orbit and spiral, plus reusable templates.
- **Fences and rally points**: inclusion/exclusion polygons and circles, and RTL rally points, written to the FC's own fence and rally stores.
- **Checks** before upload: limits, crossing fence edges, waypoints inside an exclusion fence or outside every inclusion fence, and unreachable waypoints after a Land.
- **Fly**: Upload, Arm, Start, Pause and RTL through the companion's `mission-planner` service. Status changes only when the drone confirms. Arm and Start run only if the FC holds exactly the plan on screen. Pause and RTL jump the queue, and RTL cancels any queued Arm or Start.
- **Files**: import and export QGroundControl `.plan` (mission, fence and rally) and ArduPilot `.waypoints`.

The plan is compiled to MAVLink once, in `shared/mission` (used by the browser, the server and the tests). The Pi only checks and writes the items. Pi setup: `install_mission_planner.sh`, or the bootstrap's `--services ...,mission`; see [companion_scripts/COMPANION_SERVICES.md](companion_scripts/COMPANION_SERVICES.md#mission-planner).

---

## App Store & App Builder

The **App Store** provides a discovery and installation interface for built-in and custom apps. Per-user installation state is tracked in the database.

The **App Builder** is a four-step wizard for creating custom data pipeline apps:

1. **Data Source** — Choose `custom_endpoint` (gets its own REST ingest URL), `stream_subscription` (subscribe to existing streams), or `passthrough` (direct WebSocket relay).
2. **Parser Upload** — Write a Python `parse_payload()` function with a `SCHEMA` dictionary defining output fields. The parser runs in a sandboxed Python 3.11 subprocess. A test runner validates it before proceeding.
3. **UI Builder** — Drag-and-drop widget layout editor. Widget types: Text, Gauge, Line Chart, Bar Chart, LED Indicator, Map, Video, Canvas (2D/3D point cloud). Each widget binds to a schema field.
4. **Publish** — Save with versioning and make available in the App Store.

The **App Renderer** instantiates custom apps at runtime, connecting widgets to live data via Socket.IO or REST polling. The **App Management** page provides editing, deletion, version history, and rollback.

---

## Companion Computer Integration

### Services Overview

The companion scripts run on the Raspberry Pi, each as a systemd service with automatic restart and journald logging:

| Service | Script | systemd Unit | Purpose |
|---|---|---|---|
| Telemetry Forwarder | `telemetry_forwarder.py` | `telemetry-forwarder.service` | MAVLink + UAVCAN telemetry relay to Hub |
| Hub Client | `raspberry_pi_client.py` | `quiver-hub-client.service` | Job queue polling and file delivery |
| Camera Stream | `camera_stream_service.py` | `camera-stream.service` | go2rtc WebRTC stream registration (tailnet / drone subnet / Funnel) |
| SIYI Camera | `siyi_camera_controller.py` | `siyi-camera.service` | Gimbal control via SIYI UDP SDK |
| Logs & OTA | `logs_ota_service.py` | `logs-ota.service` | FC log download, OTA flash, diagnostics, remote logs |
| HubLink | `hublink_service.py` | `hublink.service` | Pull mode: Hubs subscribe to the drone over the tailnet; single-writer control lease |
| Mission Planner | `mission_planner.py` | `mission-planner.service` | Executes mission jobs (upload, arm, start, pause, RTL) on the FC via MAVSDK |
| MAVLink router | `mavlink_router.py` | `mavlink-router.service` | Shares the FC's one MAVLink link (TCP or serial) with every MAVSDK service over local UDP |

Each service has a corresponding install script (`install_*.sh`) that handles dependency installation, environment configuration, script deployment, and systemd service setup.

### Data Ingestion (Pi → Hub)

Python companion scripts POST sensor data to REST endpoints, authenticated with `api_key` and `drone_id`.

| Endpoint | Method | Payload | Source Script |
|---|---|---|---|
| `/api/rest/pointcloud/ingest` | POST | Polar scan points and statistics | External LiDAR relay |
| `/api/rest/telemetry/ingest` | POST | MAVLink attitude, position, GPS, battery | `telemetry_forwarder.py` |
| `/api/rest/camera/status` | POST | Gimbal angles, recording state, connection | `siyi_camera_controller.py` |
| `/api/rest/camera/stream-register` | POST | WebRTC signaling URL registration | `camera_stream_service.py` |
| `/api/rest/flightlog/upload` | POST | Base64-encoded `.BIN` files | `telemetry_forwarder.py` |
| `/api/rest/logs/fc-list` | POST | Discovered FC log files from SD card | `logs_ota_service.py` |
| `/api/rest/logs/fc-progress` | POST | FC log download progress updates | `logs_ota_service.py` |
| `/api/rest/logs/fc-upload` | POST | Downloaded FC log content (base64) | `logs_ota_service.py` |
| `/api/rest/firmware/progress` | POST | Firmware flash progress and stage | `logs_ota_service.py` |
| `/api/rest/diagnostics/report` | POST | System health snapshot (CPU, mem, disk, temp, services) | `logs_ota_service.py` |
| `/api/rest/payload/:appId/ingest` | POST | Custom app JSON payloads | Custom relay scripts |

### Job Execution (Hub → Pi)

A polling-based job queue pushes tasks to the companion computer. Jobs follow a `pending → in_progress → completed/failed` lifecycle.

| Job Type | Description | Handler |
|---|---|---|
| `upload_file` | Download a file from the Hub to a target path on the Pi | `raspberry_pi_client.py` |
| `update_config` | Update configuration files | `raspberry_pi_client.py` |
| `restart_service` | Restart a systemd service | `raspberry_pi_client.py` |
| `scan_fc_logs` | List FC log files — reads from local cache (instant) or on-demand HTTP listing from FC `net_webserver.lua`, MAVFTP fallback | `logs_ota_service.py` |
| `download_fc_log` | Download FC log — serves from local cache, or on-demand HTTP download from FC `net_webserver.lua`, MAVFTP fallback; uploads to Hub storage via multipart (preferred) or base64 | `logs_ota_service.py` |
| `flash_firmware` | Flash firmware to FC via MAVFTP with stage monitoring | `logs_ota_service.py` |
| `upload_mission` | Write the Hub-compiled mission, fence and rally items to the FC and confirm by reading the mission back | `mission_planner.py` |
| `arm_vehicle` / `start_mission` | Arm; switch to AUTO only if the vehicle is armed and holds the expected plan. Expire after 15 s, never retried | `mission_planner.py` |
| `pause_mission` / `rtl` | Hold / return to launch. Handed out before all other jobs; RTL cancels queued Arm, Start and Upload | `mission_planner.py` |

### Relay Configuration

The Drone Configuration page generates Python snippets. Example environment:

```bash
WEB_SERVER_URL=http://192.168.144.200:3000/api/rest   # the Hub laptop's address on the drone subnet
API_KEY=your_api_key
DRONE_ID=quiver_001
```

---

## REST API Reference

All ingest endpoints require `api_key` and `drone_id` in the request body.

| Endpoint | Method | Purpose |
|---|---|---|
| `/api/rest/health` | GET | Health check |
| `/api/rest/test-connection` | POST | Validate API key and drone ID |
| `/api/rest/pointcloud/ingest` | POST | Receive LiDAR scan data |
| `/api/rest/pointcloud/latest/:droneId` | GET | Polling fallback for latest scan |
| `/api/rest/telemetry/ingest` | POST | Receive flight telemetry |
| `/api/rest/camera/status` | POST | Receive camera and gimbal status |
| `/api/rest/camera/stream-register` | POST | Register WebRTC stream URL |
| `/api/rest/camera/stream-unregister` | POST | Unregister WebRTC stream URL |
| `/api/rest/camera/stream-status/:droneId` | GET | Get current stream URL |
| `/api/rest/camera/whep-proxy/:droneId` | POST | WHEP SDP proxy — relays WebRTC signaling to go2rtc on companion |
| `/api/rest/flightlog/upload` | POST | Upload flight log from Pi |
| `/api/rest/logs/fc-list` | POST | Report discovered FC log files |
| `/api/rest/logs/fc-progress` | POST | Update FC log download progress |
| `/api/rest/logs/fc-upload` | POST | Upload downloaded FC log to Hub storage (base64) |
| `/api/rest/logs/fc-upload-multipart` | POST | Upload downloaded FC log to Hub storage (multipart, preferred) |
| `/api/rest/logs/fc-download/:logId` | GET | Streams a stored FC log from disk to the browser |
| `/api/rest/firmware/progress` | POST | Update firmware flash progress |
| `/api/rest/diagnostics/report` | POST | Submit system diagnostics snapshot |
| `/api/rest/payload/:appId/ingest` | POST | Receive custom app payload |

### Point Cloud Ingest Example

```json
{
  "api_key": "string",
  "drone_id": "string",
  "timestamp": "ISO8601",
  "points": [
    { "angle": 0.0, "distance": 1000.0, "quality": 63, "x": 1000.0, "y": 0.0 }
  ],
  "stats": {
    "point_count": 800,
    "valid_points": 750,
    "min_distance": 100.0,
    "max_distance": 8000.0,
    "avg_distance": 2500.0,
    "avg_quality": 45.0
  }
}
```

---

## WebSocket Events

Socket.IO handles all real-time data distribution using room-based routing.

| Event | Direction | Description |
|---|---|---|
| `subscribe` / `unsubscribe` | Client → Server | Join or leave a drone's data room |
| `subscribe_camera` / `unsubscribe_camera` | Client → Server | Join or leave camera status room |
| `subscribe_app` / `unsubscribe_app` | Client → Server | Join or leave custom app room |
| `subscribe_logs` / `unsubscribe_logs` | Client → Server | Join or leave logs room for a drone |
| `subscribe_stream` / `unsubscribe_stream` | Client → Server | Join or leave a data stream room |
| `register_companion` | Client → Server | Companion computer self-registration |
| `camera_command` | Client → Server | Forward gimbal command to companion |
| `log_stream_request` | Client → Server → Pi | Start/stop remote journalctl stream |
| `pointcloud` | Server → Client | LiDAR scan data |
| `telemetry` | Server → Client | Flight telemetry data |
| `camera_status` | Server → Client | Camera and gimbal status |
| `camera_response` | Server → Client | Camera command response |
| `camera_stream` | Server → Client | WebRTC stream URL update |
| `app_data` | Server → Client | Custom app parsed data |
| `fc_log_progress` | Server → Client | FC log download progress |
| `firmware_progress` | Server → Client | Firmware flash progress and stage |
| `diagnostics` | Server → Client | Live system diagnostics snapshot |
| `log_stream` | Server → Client | Buffered journalctl lines |
| `log_stream_line` | Pi → Server | Raw journalctl lines from companion |

---

## tRPC Routers

| Router | Key Procedures | Purpose |
|---|---|---|
| `auth` | `me`, `logout` | Authentication state and session management |
| `pointcloud` | `getLatest`, `getHistory` | Point cloud data queries |
| `telemetry` | `getLatest`, `getHistory` | Telemetry data queries |
| `appBuilder` | `create`, `update`, `list`, `get`, `delete`, `testParser` | Custom app CRUD and parser testing |
| `drones` | `list`, `register`, `update`, `delete`, `generateApiKey` | Drone fleet management |
| `droneJobs` | `create`, `list`, `getPendingJobs`, `acknowledge`, `complete` | Job queue operations |
| `flightLogs` | `list`, `get`, `upload`, `delete` | Flight log management |
| `fcLogs` | `list`, `get`, `requestScan`, `requestDownload`, `sendToAnalytics`, `delete` | FC log scanning, download, download-to-PC, and cross-app transfer |
| `firmware` | `list`, `get`, `upload`, `requestFlash` | Firmware upload and flash management |
| `diagnostics` | `latest`, `history` | System diagnostics queries |

---

## Database Schema

Fifteen tables organized across five domains.

| Table | Purpose |
|---|---|
| **Auth & Users** | |
| `users` | Operator accounts; holds the single seeded local admin (`local-admin`) |
| **Drone Fleet** | |
| `drones` | Registered drone inventory (droneId, name, lastSeen) |
| `apiKeys` | Per-drone authentication keys |
| `droneJobs` | Hub-to-Pi job queue (type, payload, status, timestamps) |
| `droneFiles` | Uploaded files for drone delivery |
| **Sensor Data** | |
| `scans` | Point cloud scan metadata |
| `telemetry` | Flight telemetry snapshots (JSON) |
| **Flight Logs & OTA** | |
| `flightLogs` | Uploaded flight log metadata and storage keys |
| `fcLogs` | FC SD card log files (discovered, downloading, completed) |
| `firmwareUpdates` | Firmware uploads and flash status tracking |
| `systemDiagnostics` | Periodic companion computer health snapshots |
| **Custom Apps** | |
| `customApps` | App Builder definitions (parser, schema, UI) |
| `userApps` | Per-user app installations |
| `appVersions` | App version history for rollback |
| `appData` | Parsed payload storage for custom apps |

---

## Getting Started

### Prerequisites

- Linux or Windows 10/11 desktop (macOS works for `pnpm dev` / `pnpm app`, without a desktop launcher)
- Node.js 22+
- pnpm (`corepack enable` is enough; the exact version is pinned in `package.json`)
- Python 3 (only for custom-app parsers, which run in a Python subprocess). Linux: `python3`; Windows: the python.org installer (`py` launcher) or `python` on PATH. `QUIVER_PYTHON=<path>` picks a specific interpreter.

No database server, object store or cloud account is needed. On first boot the Hub creates `./data/quiver.db` (SQLite) and `./data/storage/` and applies all migrations itself.

The repository's `.gitattributes` pins LF line endings: `companion_scripts/` is served to the Raspberry Pi byte-for-byte and a CRLF checkout (Windows `core.autocrlf`) would break it there. The Hub also normalises those files to LF when serving them.

### Run locally (development)

```bash
pnpm install
pnpm dev          # http://localhost:3000, hot reload
```

### Run locally (production build)

```bash
pnpm install
pnpm build        # client → dist/public, server → dist/index.js
pnpm start        # node dist/index.js (NODE_ENV defaults to production)
```

The server listens on **all interfaces** (`0.0.0.0:3000`) so companion computers on the drone subnet, the LAN or a tailnet can reach it. If the port is busy it moves to the next free one and says so in the log.

### Run as a desktop app (one click)

To launch the Hub like a desktop application — one click boots the local server and opens it in your browser — install the desktop launcher:

```bash
pnpm app:install     # builds once, then adds the launchers below
```

| | Linux (freedesktop) | Windows 10/11 |
|---|---|---|
| Start | **Quiver Hub** in the app launcher | **Quiver Hub** in the Start Menu and on the Desktop |
| Stop | **Quiver Hub (Stop)**, or right-click → Stop Quiver Hub | Start Menu → Quiver Hub → **Stop Quiver Hub** |
| Runs | `scripts/quiver-hub` | `QuiverHub.exe` (no window; falls back to `scripts\quiver-hub.cmd`) |

On Windows, `pnpm app:install` first compiles **`QuiverHub.exe`** into the repository/release folder from [scripts/QuiverHubLauncher.cs](scripts/QuiverHubLauncher.cs), using the C# compiler built into Windows (.NET Framework 4.x) — nothing to install, and since it is built locally rather than downloaded, SmartScreen does not flag it. Double-click it, or `QuiverHub.exe stop` / `QuiverHub.exe start 3005`; its log is `data\launcher.log`. Rebuild it alone with `pnpm app:exe` (it is git-ignored).

Click it: the server starts detached in production mode (on Windows, with no console window) and your browser opens to it. Clicking it again while it runs just re-opens the browser. Equivalent commands on any platform:

```bash
pnpm app        # build-if-needed, start the server, open the browser
pnpm app:stop   # stop the running instance, however it was started and on any port
```

How it behaves:

- The launchers find a **Node 22+** at click time, so upgrading Node does not break the icon. Linux: PATH, then nvm's default/newest, fnm, volta, system paths (an old distro `/usr/bin/node` is skipped). Windows: PATH, nvm-windows, `%ProgramFiles%\nodejs`; a missing or old Node shows a message box. Re-run `pnpm app:install` only if you move the repository.
- **Auto-rebuild:** a click rebuilds first whenever any source input (`server/`, `client/`, `shared/`, `drizzle/schema.ts`, …) is newer than `dist/index.js` — e.g. after `git pull`. If the Hub is already running on an older build you get a notification to Stop, then Start. `QUIVER_NO_BUILD=1` disables rebuilding.
- **One checkout = one Hub.** A click never starts a second server over the same `./data`; if a Hub from this checkout is already running (on any port), the click just opens it. "Stop" stops the Hub of this checkout however it was started.
- Uses a Chrome/Chromium (or Edge) app window when one is installed — on Windows, Edge always is — else the default browser; port via `QUIVER_PORT` (default `3000`, bake it in with `QUIVER_PORT=<n> pnpm app:install`, PowerShell: `$env:QUIVER_PORT=3005; pnpm app:install`); `QUIVER_NO_BROWSER=1` starts headless; logs in `data/hub.log`, pid in `data/hub.pid`. Do not run it alongside `pnpm dev` on the same data directory.
- **Windows:** the first start may show a Windows Defender Firewall prompt for Node.js — allow it on Private networks so the drone's Pi can reach the Hub. `QUIVER_NO_DESKTOP_SHORTCUT=1 pnpm app:install` skips the Desktop shortcut. Notifications are message boxes and appear only for builds, failures and Stop.

### Download & install a packaged release

There is a separate package per desktop platform, both attached to the same release on the repository's [Releases](../../releases) page, built automatically when a `v*` tag is pushed ([.github/workflows/release.yml](.github/workflows/release.yml)):

| Platform | Asset | Contains |
|---|---|---|
| Linux | `quiver-hub-<version>-linux.tar.gz` | `scripts/quiver-hub` launcher, freedesktop `app:install` |
| Windows | `quiver-hub-<version>-windows.zip` | `QuiverHub.exe` launcher source (built by `app:install`) + `scripts\quiver-hub.cmd`, Start Menu/Desktop `app:install` |

Linux:

```bash
tar xzf quiver-hub-<version>-linux.tar.gz && cd quiver-hub-<version>-linux
pnpm install --prod     # runtime deps only; fetches the native SQLite driver for this machine
pnpm app:install        # app-launcher entry — or `pnpm app`
```

Windows (PowerShell, after extracting the zip to a permanent folder such as `C:\QuiverHub`):

```powershell
cd C:\QuiverHub\quiver-hub-<version>-windows
pnpm install --prod     # runtime deps only; fetches the native SQLite driver for Windows
pnpm app:install        # builds QuiverHub.exe + Start Menu/Desktop shortcuts — or `pnpm app`
```

Each package is the prebuilt app (`dist/`), the DB migrations, that platform's launcher scripts and `companion_scripts/` (the Hub serves the Pi installer from it, always with LF line endings), with a platform-specific `INSTALL.md` and a `release.json` recording the platform and exact commit. Build locally with `pnpm package:linux` / `pnpm package:windows` (or `pnpm package` for this machine's platform) → `release/`; `node scripts/smoke-release.mjs` then installs the package for this platform into a temp folder, starts it, checks the UI and the Pi installer, and stops it — the release workflow runs the same check on a Linux and a Windows runner before publishing.

### Tests

```bash
pnpm check              # TypeScript
pnpm test               # Linux: 1,422 tests; the 37 companion-installer tests that need root are skipped-as-failed without passwordless sudo
pnpm test:privileged    # all 1,459: runs vitest in an unprivileged user namespace with a passthrough sudo (Linux)
```

On Windows, `pnpm test` runs the Hub's suites (the `companion-*` suites exercise the Pi-side bash/systemd/Python installers, need a Linux userland, and are skipped there; they run in the Linux job).

The installer suites drive the real `install_*.sh` scripts against stubbed `apt-get`/`pip`/`systemctl` and need uid 0; `test:privileged` provides that without touching the host. They assume a service account named `ubuntu` (Pi image / CI) — override with `QUIVER_TEST_SERVICE_USER`.

### Configuration

Everything is optional and lives in a `.env` file next to `package.json` (see [`.env.example`](.env.example)):

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | Listen port |
| `HOST` | `0.0.0.0` | Bind address. Set `127.0.0.1` to keep the Hub reachable from this machine only |
| `DATABASE_URL` | `./data/quiver.db` | SQLite file (bare path or `file:` URL) |
| `STORAGE_DIR` | `./data/storage` | Where uploaded files (FC logs, firmware, media) are written |
| `PUBLIC_BASE_URL` | tailnet address, else request host | Absolute base URL embedded in companion jobs (firmware flash, file delivery) and shown first in the install command. Auto-detected from the Hub's Tailscale identity when the browser used `localhost`; set it explicitly (e.g. `https://quiver-hub-op1.<tailnet>.ts.net` via `tailscale serve`) to pin it |

### Access control

The operator UI has no login: whoever can reach the Hub's port is the single local admin operator. Companion computers authenticate to the REST API with per-drone API keys (Drone Configuration page). Keep the Hub on a trusted network (the drone subnet, a tailnet) or set `HOST=127.0.0.1` and reach it through an authenticated tunnel; anyone who can open the UI can queue a firmware flash.

### Drones are not on your network: Tailscale and pull mode

Outside bench sessions a drone is on its own 4G/Wi-Fi uplink. Hub and drones share one Tailscale tailnet ([infra/tailscale/](infra/tailscale/)): the drone is a tailnet service (`hublink.service` on `:8765`) that this Hub **dials into** — many Hubs can monitor the same drone, exactly one holds the control lease to send typed payload commands — and the drone reaches the Hub only for jobs, log uploads and camera registration at the Hub's **tailnet address**. The Hub detects its own tailnet identity and uses it for the install command and for every URL it hands a drone (firmware, file delivery); `PUBLIC_BASE_URL` overrides it. The single-command installer defaults to pull mode on a Pi with a tailnet identity and registers the drone with the Hub by itself (`POST /api/rest/drone/connection`). Push mode remains for same-network bench setups (`--push`). Design: [docs/architecture/Tailscale_Network_Architecture.md](docs/architecture/Tailscale_Network_Architecture.md); wire protocol: [docs/architecture/Quiver_Drone_Stream_Protocol.md](docs/architecture/Quiver_Drone_Stream_Protocol.md).

### Data and backups

All state is under `./data/` (gitignored): `quiver.db` (+ `-wal`/`-shm` while running) and `storage/`. Copy that directory to back up or move an installation.

### Companion Computer Setup

One command on the Raspberry Pi installs the whole companion suite from this Hub — nothing is copied over SSH. In **Drone Configuration → Install on the companion computer**, enter the Hub's address as the Pi reaches it (its drone-subnet or Tailscale address, not `localhost`), copy the command and run it on the Pi:

```bash
curl -fsSL http://192.168.144.200:3000/companion/install.sh | sudo bash -s -- \
    --hub-url http://192.168.144.200:3000 --drone-id quiver_001 --api-key-prompt
```

It verifies the suite against a SHA-256 manifest served by the Hub, checks the API key with the Hub first, keeps an existing `.env` on a non-virgin Pi, never touches network interfaces or Tailscale, and runs the installers unattended. Add `--services hub,telemetry,logs-ota,camera` for the camera stack, `--disable-uavcan` for a companion without CAN, or `--dry-run` to only verify. Details and the manual per-service installers: [companion_scripts/README.md](companion_scripts/README.md).

---

## Feature Status

| Feature | Status |
|---|---|
| RPLidar Terrain Mapping | **Implemented** |
| Flight Telemetry | **Implemented** |
| Camera Feed & Gimbal Control | **Implemented** |
| Flight Analytics (18 charts, GPS map, brush zoom, compare) | **Implemented** |
| Drone Configuration & API Keys | **Implemented** |
| Logs & OTA Updates (FC logs, firmware flash, diagnostics, remote logs) | **Implemented** |
| App Store & Installation | **Implemented** |
| App Builder (parser + UI wizard) | **Implemented** |
| App Renderer (runtime widget engine) | **Implemented** |
| App Management & Versioning | **Implemented** |
| REST API (Pi integration) | **Implemented** |
| Drone Job Queue (Hub → Pi) | **Implemented** |
| Mission Planner (plan, fences, rally, patterns, QGC/WPL files, confirmed upload/arm/start/pause/RTL) | **Implemented** |
| Single-command companion install (served by the Hub) | **Implemented** |
| Tailscale pull data plane, control lease, capability manifest | **Implemented** |
| Desktop launcher + packaged releases | **Implemented** |

---

## License

MIT License

## Acknowledgments

- **RPLidar C1** by SLAMTEC
- **ArduPilot** DataFlash log format, MAVFTP protocol, and [`net_webserver.lua`](https://github.com/ArduPilot/ardupilot/blob/master/libraries/AP_Scripting/applets/net_webserver.lua) HTTP file server
- **MAVSDK** for flight controller communication
- **SIYI** A8 Mini gimbal camera SDK
- **shadcn/ui** for UI components
- **tRPC** for type-safe APIs
- **Leaflet** and **OpenStreetMap** for the flight-track map
