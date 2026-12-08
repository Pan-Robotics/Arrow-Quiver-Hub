# Quiver Hub Companion Services Reference

This reference describes the Raspberry Pi companion suite and its portable, shared configuration model. It applies to any selected service account and installation folder; no service assumes a particular developer username or home directory.

For first-time setup and the network reservation table, start with [README.md](README.md).

## Service inventory

| Service | Runtime | Unit | Installer | Purpose |
|---|---|---|---|---|
| Hub Client | `raspberry_pi_client.py` | `quiver-hub-client.service` | `install_hub_client.sh` | Polls Hub jobs and performs approved companion actions |
| Telemetry Forwarder | `telemetry_forwarder.py` | `telemetry-forwarder.service` | `install_telemetry_forwarder.sh` | Sends MAVLink/UAVCAN telemetry to the Hub |
| Logs & OTA | `logs_ota_service.py` | `logs-ota.service` | `install_logs_ota.sh` | FC logs, firmware jobs, diagnostics, and remote journal streaming |
| Camera Stream | `camera_stream_service.py` | `camera-stream.service` | `install_camera_services.sh` | Stream registration and health monitoring |
| SIYI Controller | `siyi_camera_controller.py` | `siyi-camera.service` | `install_camera_services.sh` | SIYI gimbal command bridge |
| go2rtc | `bin/go2rtc` | `go2rtc.service` | `install_camera_services.sh` | RTSP ingest and WebRTC signaling/media |
| Tailscale Funnel | `tailscale` | `tailscale-funnel.service` | `install_camera_services.sh` | Public HTTPS signaling path for go2rtc (only with `CAMERA_REGISTRATION=funnel`) |
| HubLink | `hublink_service.py` | `hublink.service` | `install_hublink.sh` | Pull-mode stream service: Hubs subscribe to this drone over the tailnet / drone subnet |
| Mission Planner | `mission_planner.py` | `mission-planner.service` | `install_mission_planner.sh` | Executes the Hub's mission jobs (upload, arm, start, pause, RTL) on the FC |
| MAVLink router | `mavlink_router.py` | `mavlink-router.service` | `install_mavlink_router.sh` | Holds the one FC link (TCP or serial) and shares it over local UDP with every MAVSDK service |

All units log to journald and are configured to restart after a failure. The template units are rendered by the installers: they visibly contain `INSTALL_DIR_PLACEHOLDER`, `SERVICE_USER_PLACEHOLDER`, `SERVICE_GROUP_PLACEHOLDER`, and `ENV_FILE_PLACEHOLDER` before rendering. Do not copy a template straight into `/etc/systemd/system`.

## Installation model

1. As the intended non-root companion user, run `bash install_hub_client.sh`. It downloads the complete companion suite from the default source `https://github.com/Pan-Robotics/Arrow-Quiver-Hub/tree/main/companion_scripts`; press Enter for that default or provide an approved override.
2. Note the chosen downloaded folder and run other installers from it with `sudo bash /chosen/folder/install_…sh`.
3. At the prompts, use the same service user and installation folder for every installer.
4. The shared installer creates or reuses `INSTALL_DIR/.env`, copies helpers safely even if invoked from an already installed suite, and preserves existing configuration/secrets.

The selected service user's home is resolved from the system account database. A leading `~/` in the install-dir prompt is expanded for that selected user rather than the invoking root account.

### Legacy migration

If the canonical `.env` does not exist, the common installer can import an adjacent legacy `forwarder.env` while retaining its original file. It never overwrites an existing `.env`, never evaluates its contents as shell code, and applies restrictive ownership/mode after a change.

## One shared `.env`

The single shared file holds Hub credentials and all network values. It is not copied into units as literal values.

```dotenv
# Identity and Hub
HUB_URL=https://hub.example
WEB_SERVER_URL=https://hub.example
DRONE_ID=quiver_001
API_KEY=replace-this-secret

# Reserved payload LAN
COMPANION_IP=192.168.144.49
FC_IP=192.168.144.51
SIYI_CAMERA_IP=192.168.144.25
NETWORK_SUBNET=192.168.144.0/24

# Service endpoints
SIYI_SDK_PORT=37260
SIYI_RTSP_PORT=8554
GO2RTC_API_HOST=127.0.0.1
GO2RTC_API_PORT=1984
GO2RTC_WEBRTC_PORT=8555
TAILSCALE_FUNNEL_PORT=443
FIRMWARE_SERVER_PORT=8070
FC_WEBSERVER_PORT=8080
```

The payload LAN reserves `.100` through `.199` for other payload equipment; allocate `.100`, `.101`, and `.102` first when appropriate. The installers do **not** configure an interface, install DHCP, or change host network addressing.

### Resolution and precedence

- `QUIVER_ENV_FILE=/absolute/path` selects a canonical configuration file. `QUIVER_INSTALL_DIR=/absolute/path` supplies the initial install-directory default.
- Existing `.env` values are prompt defaults; a blank response retains the current value.
- Units load `EnvironmentFile` from the resolved shared `.env` each time they start. Edit `.env`, then restart the affected units.
- An explicit command-line option used for a manual runtime invocation takes precedence over that program's environment/default. Production unit files deliberately do not pin credentials or LAN URLs as CLI arguments.

Use the configuration helper through the installer functions, not shell parsing:

```bash
# Read a resolved setting from the actual shared file
python3 /chosen/folder/companion_config.py get /absolute/path/.env HUB_URL

# Safely change settings (the installer wrapper also restores owner/mode)
python3 /chosen/folder/companion_config.py set /absolute/path/.env GO2RTC_API_PORT 1984
```

## Camera service details

### Gimbal control

`siyi_camera_controller.py` talks to the SIYI camera over UDP port 37260 (`SIYI_TRANSPORT=udp`, SIYI's documented SDK transport; the A8 mini accepts TCP connections but never replies on them). Zoom, photo, record and attitude read-back always use this link.

Pointing (rotate, set angles, centre, nadir) depends on who owns the gimbal:

- `GIMBAL_CONTROL=fc` (default): ArduPilot drives the gimbal (`MNT1_TYPE` set, e.g. 8 = SIYI on a serial port) and re-asserts its own target, so angles sent straight to the camera are undone within seconds. The controller sends `MAV_CMD_DO_GIMBAL_MANAGER_PITCHYAW` to the FC through the MAVLink router (system ID `CAMERA_MAVLINK_SYSID`, default 251), sharing ArduPilot's mount manager with the RC sticks and mission gimbal commands. Rotate speeds (-100..100) map to ±`GIMBAL_MAX_RATE_DPS` (default 90 °/s).
- `GIMBAL_CONTROL=sdk`: pointing goes straight to the camera. Use only when the FC has no mount configured (`MNT1_TYPE=0`).

### Pipeline

```text
SIYI RTSP -> go2rtc -> WebRTC browser media
                    -> Tailscale Funnel HTTPS signaling
```

`go2rtc.service` runs before the camera stream manager. Its `ExecStartPre` invokes the configuration renderer, which recreates `INSTALL_DIR/go2rtc.yaml` using the current `RTSP_URL`, camera endpoint, and go2rtc port values from the shared `.env`. To change an endpoint, update `.env` and restart the service instead of manually editing the generated YAML:

```bash
sudo systemctl restart go2rtc tailscale-funnel camera-stream
```

`RTSP_URL` is optional. When it is absent/commented, the renderer derives it from `SIYI_CAMERA_IP`, `SIYI_RTSP_PORT`, and `STREAM_TYPE`. A non-empty `RTSP_URL` is intentionally an override; remove it from `.env` if the source should follow a changed camera address, RTSP port, or stream type.

`tailscale-funnel.service` gets its HTTPS funnel port and local go2rtc API host/port from `EnvironmentFile`, so an endpoint edit is picked up on service restart. The camera and SIYI units likewise receive `QUIVER_ENV_FILE` plus the shared environment and do not contain a URL, API key, RTSP URL, or fixed home path.

The installer sets `GO2RTC_EXTERNAL=true` and `SKIP_FUNNEL_SETUP=true`; the camera manager monitors the separately managed go2rtc instance without creating a duplicate listener or changing the persistent Funnel.

### Tailscale and the registration mode

`CAMERA_REGISTRATION` selects how the Hub reaches go2rtc for WHEP signalling: `auto` (default: the Pi's Tailscale MagicDNS name when Tailscale is connected, otherwise `COMPANION_IP` on the drone subnet), `tailnet`, `lan`, `funnel` (public Funnel HTTPS, the legacy path; the only mode that installs `tailscale-funnel.service`) or `url` (`CAMERA_PUBLIC_URL`). For every mode except `funnel` the installer sets `GO2RTC_API_HOST=0.0.0.0` so go2rtc is reachable from the Hub; the WHEP API is unauthenticated, so reachability must be bounded by Tailscale ACLs or the isolated drone subnet.

The installer never installs Tailscale and never changes an existing Tailscale configuration. `tailnet`/`funnel` require Tailscale to be installed (official signed repository) and connected; in interactive use an unauthenticated device is guided through `tailscale up`, in unattended (bootstrap) use the installer stops with a message instead. `auto` falls back to the LAN address when Tailscale is absent or disconnected.

## HubLink (pull mode)

In push mode (default) every companion service POSTs to one Hub. In pull mode the Pi runs `hublink.service`, a WebSocket stream service on `STREAM_HOST:STREAM_PORT` (default `0.0.0.0:8765`), and any number of authorised Hubs connect in over the tailnet (or the drone subnet) and pull the same telemetry, camera-status and point-cloud stream. The drone arbitrates a single-writer **control lease**: the Hub holding it may send typed commands from the drone's capability manifest; everyone else only monitors. Protocol: `docs/architecture/Quiver_Drone_Stream_Protocol.md`; design: `docs/architecture/Tailscale_Network_Architecture.md`.

The telemetry source is unchanged: `install_hublink.sh` sets `TELEMETRY_HUB_URL=http://127.0.0.1:<STREAM_PORT>` so `telemetry_forwarder.py` posts to HubLink's loopback ingest bridge (the same REST bodies the Hub accepts), and HubLink fans each sample out to every subscribed Hub. `--keep-telemetry-push` leaves the forwarder pushing to the Hub instead. Hubs authenticate with the drone's `API_KEY` in the WebSocket subprotocol (`bearer.<key>`); an empty `API_KEY` is refused by the installer. The Hub client and Logs & OTA keep talking to the Hub directly, so the Hub must stay reachable from the Pi (its `tailscale serve` address on the tailnet).

```bash
sudo bash /chosen/folder/install_hublink.sh            # or: bootstrap ... --services hub,telemetry,logs-ota,hublink
curl -s http://127.0.0.1:8765/api/rest/health          # subscribers, lease holder, sample age
sudo journalctl -u hublink -f
```

Then switch the drone to **pull** on the Hub (Drone Configuration → Data Plane & Control) with the Pi's MagicDNS name or drone-subnet address and the stream port. Set `HUBLINK_MANIFEST=/path/to/manifest.json` to advertise the real payload loadout instead of the built-in SIYI camera manifest; wire `execute_command` in `hublink_service.py` to the payload handlers.

## Telemetry and Hub client

The Hub client requires `HUB_URL`, `DRONE_ID`, and `API_KEY`. The telemetry forwarder additionally reads its MAVLink/CAN settings from the shared service environment. Common values include:

```dotenv
MAVLINK_URL=udpin://0.0.0.0:14540
CAN_INTERFACE=can0
UPDATE_RATE_HZ=10
POLL_INTERVAL=5
```

The current installer pins and validates `mavsdk==3.17.4`, checks the actual service account/interpreter with user-site packages disabled, and supports `--test-run --test-seconds 30` before startup. A systemd “running” process is not evidence of MAVLink data or acknowledged Hub ingest. CAN remains an explicit opt-in; a missing/unusable configured interface fails clearly instead of silently claiming readiness. For complete-suite refresh, exact download commands, bench-test criteria and configuration preservation, use the single [README telemetry upgrade guide](README.md#3-refresh-an-existing-suite-and-bench-test-telemetry).

After a change:

```bash
sudo systemctl restart quiver-hub-client telemetry-forwarder
```

### Hub-client polling backoff (2026-11-02)

The Hub client keeps normal `POLL_INTERVAL` latency, polls immediately at startup, and reuses a single HTTP session. Unsuccessful pending-job GETs use exponential equal-jitter backoff, capped locally at the larger of 300 seconds and four times the normal interval, preserving growth/jitter for slow pollers. At the default five-second interval the local ranges are 5–10, 10–20, 20–40, 40–80, 80–160, then 150–300 seconds. HTTP errors, connection/timeouts, invalid JSON/job-list envelopes, and nonempty lists with no valid jobs back off. An empty list or one containing valid jobs resets the delay immediately; malformed individual entries are filtered.

HTTP 408/429/5xx responses can supply `Retry-After` as integer seconds or an HTTP date. It is a minimum, including values longer than the local cap; invalid/expired headers fall back to local backoff. Absolute dates rely on the companion's synchronized wall clock when received, followed by monotonic, interruptible waiting. Logs include status and delay, not raw URLs/headers/bodies. Only the pending-job GET loop is rescheduled: acknowledgement/completion POSTs are never automatically replayed. Separate Logs & OTA, camera, and telemetry retry policies are not changed by this fix.

Installing an updated client requires a controlled `quiver-hub-client` restart to replace the running process. No new environment settings, Python packages, or systemd-unit edits are required. This does not eliminate the development-preview gateway's rate limit.

## Logs & OTA

The Logs & OTA service uses the same Hub identity and has separate FC/log settings, for example:

```dotenv
FC_CONNECTION=serial:///dev/ttyAMA1:921600
FC_WEBSERVER_PORT=8080
# FC_WEBSERVER_URL=http://192.168.144.51:8080  # Optional whole-URL override
LOG_STORE_DIR=/var/lib/quiver/fc_logs
POLL_INTERVAL=5
DIAGNOSTICS_INTERVAL=10
FIRMWARE_SERVER_PORT=8070
```

For full firmware puller setup, including the FC-side parameters that must match the Pi configuration, see [OTA_Setup_Guide.md](OTA_Setup_Guide.md). The FC Lua script cannot read the companion's `.env`.

## Mission Planner

`mission_planner.py` executes the Hub Mission Planner's jobs through the legacy MAVSDK 3.17.4 API. Install it with `sudo bash install_mission_planner.sh`, or add `mission` to the bootstrap's `--services` list (it is not installed by default).

```dotenv
# Its own MAVLink link to the FC. Blank uses FC_CONNECTION.
MISSION_FC_CONNECTION=tcp://192.168.144.51:5761
MISSION_POLL_INTERVAL=1
```

**FC link.** A serial port can be held open by only one process, and ArduPilot's network TCP server (`NET_Pn_TYPE=4`) accepts only two clients. If logs-ota already uses `FC_CONNECTION`, give the mission service its own link: install the MAVLink router (below; recommended), or use a second ArduPilot network port (`NET_Px_*`) or TELEM port. The installer warns when both services would share one link.

**What each job does.**

| Job | On the Pi |
|---|---|
| `upload_mission` | Bounds-checks the Hub-compiled items (allowed commands per store, coordinates, altitudes). Writes the fence and rally stores first if the plan has them (an empty list leaves that store untouched), then the mission, so a refused fence leaves the FC's mission unchanged. Reads the mission back and reports success only if it matches. |
| `arm_vehicle` | `action.arm()`; the FC's pre-arm checks still apply. A refusal is reported with the FC's own reasons (its recent `PreArm:`/`Arm:` status texts). |
| `start_mission` | Refuses unless the vehicle is armed and the FC's mission equals the plan the operator is starting, then switches to AUTO. |
| `pause_mission` | `mission_raw.pause_mission()`, falling back to `action.hold()`. |
| `rtl` | Cancels an upload in progress, then `action.return_to_launch()`. |

Pause and RTL are claimed and run as soon as they are seen, even during an upload. Other jobs run one at a time. Arm and Start expire on the Hub after 15 s and are never retried, so a stale command cannot fire later.

**ArduCopter settings.**
- `AUTO_OPTIONS` must include 2 (take off in AUTO without raising the throttle) for Hub-started missions.
- Start within `DISARM_DELAY` seconds of arming.
- Fences are enforced only when enabled (`FENCE_ENABLE` or an RC switch). The breach action is `FENCE_ACTION`.
- Rally points are used on RTL according to the `RALLY_*` parameters.
- Fences and rally points need **MAVLink 2** on the FC port the companion uses (`NET_Pn_PROTOCOL=2` or `SERIALn_PROTOCOL=2`). On a MAVLink 1 port the mission protocol cannot say which store an item belongs to, so MAVSDK refuses fence and rally uploads; the job fails with that explanation and the FC's mission is left unchanged. Plans without a fence or rally points upload normally.

```bash
sudo systemctl status mission-planner
sudo journalctl -u mission-planner -f
python3 "$INSTALL_DIR/mission_planner.py" --check    # offline config and dependency check
```

## MAVLink router

The FC usually offers fewer MAVLink endpoints than the companion needs (telemetry, logs/OTA and Mission Planner each run their own MAVSDK). `mavlink_router.py` holds the single FC link and serves the services over UDP on the loopback interface. Install it with `sudo bash install_mavlink_router.sh`, or add `router` to the bootstrap's `--services` (for example `--services hub,router,telemetry,logs-ota,mission --set FC_CONNECTION=tcp`).

```dotenv
MAVLINK_ROUTER_UPSTREAM=tcp://192.168.144.51:5760    # or serial:///dev/ttyAMA0:921600
MAVLINK_ROUTER_LISTEN=127.0.0.1:14550
MAVLINK_ROUTER_TCP_SERVER=auto:5760                   # ground stations (Mission Planner) connect here
```

The installer takes the upstream from the existing FC link when it is blank, then points `FC_CONNECTION`, `MAVLINK_URL` and `MISSION_FC_CONNECTION` at `udpout://127.0.0.1:14550` and restarts the running services.

- Every frame from the FC goes to every connected service, except replies addressed to one system: command acks, mission protocol and MAVLink FTP go only to the service that asked. MAVLink 1 acks carry no target, so they go to the oldest service still waiting on that command.
- Each service runs its own `mavsdk_server` with its own gRPC port and MAVLink system ID: telemetry 50051/245, logs-ota 50052/246, mission 50053/247 (`<SERVICE>_MAVSDK_PORT`, `<SERVICE>_MAVSDK_SYSID`). Sharing a gRPC port would silently split one service's calls across two servers.
- **Ground stations over TCP.** The FC's network port serves only one client beside the router, so Mission Planner can't connect to `FC_IP:5760` while the router runs. Connect it over TCP to the Pi's own address on the drone subnet, port 5760, instead.
  - The router serves that port alongside the services. The ground station receives every FC frame plus the replies addressed to its own system ID, and everything it sends goes to the FC.
  - `MAVLINK_ROUTER_TCP_SERVER=auto:5760` (the default) binds only the Pi's address on the FC's subnet, never Wi-Fi or the tailnet. The router retries until that interface is up.
  - Set `HOST:PORT` to bind an explicit address (`0.0.0.0:5760` for every interface), or `off` to disable it. Auto mode needs a TCP FC link.
- `MAVLINK_ROUTER_LISTEN=0.0.0.0:14550` also serves a ground station on the drone subnet (connect it as a UDP client to the Pi).
- The telemetry forwarder also reads `BATTERY_STATUS` from the router (system ID 250, `TELEMETRY_RAW_SYSID`).
  - ArduPilot reports cells 11 to 14 of a large pack in `voltages_ext`, but MAVSDK adds up only the first ten cells.
  - The forwarder therefore reports the sum of every cell. A 14S pack reads 52.1 V instead of 37.2 V.

```bash
sudo journalctl -u mavlink-router -f    # STATUS line every minute: FC up/down, clients, systems, frames
```

## FC maintenance tool

`fc_tool.py` maintains the flight controller from the Pi through the MAVLink router (its own system ID 248 and gRPC port 50060, so it never takes a service's link). Writes refuse while the vehicle is armed, and `set` saves a full parameter backup to `~/fc-param-backups/` before changing anything.

```bash
cd "$INSTALL_DIR"
python3 fc_tool.py prearm                              # the FC's own pre-arm failures
python3 fc_tool.py backup                              # every parameter -> ~/fc-param-backups/*.json
python3 fc_tool.py get AUTO_OPTIONS NET_P1_PROTOCOL
python3 fc_tool.py set AUTO_OPTIONS=2                  # backs up, writes, reads back
python3 fc_tool.py restore ~/fc-param-backups/<file>.json AUTO_OPTIONS
python3 fc_tool.py reboot                              # e.g. after NET_Pn_* changes
python3 fc_tool.py upload-script net_webserver_put.lua # copy to /APM/scripts, verify CRC, restart scripting
python3 fc_tool.py scripts                             # list /APM/scripts
python3 fc_tool.py bench-start                         # before props-off arming: save MOT_THST_HOVER, set MOT_HOVER_LEARN=0
python3 fc_tool.py bench-end                           # afterwards: restore both, report any hover-thrust drift
```

**Props-off sessions and hover learning.** With `MOT_HOVER_LEARN=2`, arming with the props off makes the FC learn a hover throttle at its ceiling and save it. On Quiver-HOU it saved 0.6875, against a flight value near 0.29.
- Run `bench-start` before the session. It saves the session state to `~/fc-param-backups/bench-session.json` and pauses hover learning.
- Run `bench-end` afterwards. It restores both parameters and reports any drift.
- Before the next flight, also clear any mission, fence or rally points left from the bench session.

`net_webserver_put.lua` (in this folder) is the FC web server that Logs & OTA downloads logs from; install it with `upload-script`. Fences, rally points, MAVLink FTP and the Remote ID BasicID need MAVLink 2 on the FC port.

## Operations

```bash
# Service state
sudo systemctl status quiver-hub-client telemetry-forwarder logs-ota \
  go2rtc tailscale-funnel camera-stream siyi-camera

# Follow a service log
sudo journalctl -u logs-ota -f

# Restart after a shared .env change
sudo systemctl restart telemetry-forwarder

# Inspect the effective shared configuration with safe helper commands
python3 /chosen/folder/companion_config.py get /absolute/path/.env DRONE_ID
```

## Troubleshooting

### A unit does not start

```bash
sudo systemctl status camera-stream --no-pager
sudo journalctl -u camera-stream -n 100 --no-pager
sudo systemd-analyze verify /etc/systemd/system/camera-stream.service
```

Confirm the rendered unit points to the intended `.env`, that its selected service user exists, and that the Python/runtime files exist in `INSTALL_DIR`.

### “Bad unit file setting” / “WorkingDirectory= path is not absolute”

Earlier installers quoted `WorkingDirectory` and `EnvironmentFile`, which systemd treats as literal non-absolute paths. Corrected installers emit unquoted literal directory/configuration-file paths, including spaces when needed, while retaining word quoting for `Environment`, `ExecStart`, and path lists. The fatal directory error and ignored configuration-file warning are distinct; exact installed-unit/drop-in diagnostics determine the reported cause.

Run `bash /path/to/corrected-suite/diagnose_companion.sh --install-dir /your/installed/quiver` first for a credential-redacted, read-only report. Then use `sudo bash /path/to/corrected-suite/repair_companion_services.sh --check` and the same command without `--check` to repair recognized installed units. Validation includes drop-ins and warnings (`--recursive-errors=one`); backups are retained and reload is retried on rerun. No `.env`, enablement, or service start/restart is changed. See the [README repair instructions](README.md#repair-bad-unit-file-setting-from-an-earlier-installer).

Only the definitions in `/etc/systemd/system/` affect the installed services; editing the source-folder `.service` template alone does not repair them. Never install a template containing `PLACEHOLDER` markers directly.

### No camera video

```bash
sudo systemctl status go2rtc tailscale-funnel camera-stream
curl http://127.0.0.1:1984/api/streams
sudo journalctl -u go2rtc -n 100 --no-pager
```

Check `SIYI_CAMERA_IP`, `SIYI_RTSP_PORT`, `STREAM_TYPE`, `RTSP_URL` (only if intentionally overridden), `GO2RTC_API_PORT`, and `GO2RTC_WEBRTC_PORT` in the shared `.env`; then restart `go2rtc`, Funnel, and camera-stream. Do not edit the generated `go2rtc.yaml` directly.

### FC firmware pull cannot connect

Ensure the companion and FC static addresses are the reserved plan (`.49` and `.51`) or your approved equivalents. The Hub-client bootstrap or Logs & OTA installer generates `INSTALL_DIR/firmware_puller.param` from `COMPANION_IP` and `FIRMWARE_SERVER_PORT`; import that file through the GCS into the FC (including after upgrading an existing FC configuration), then manually set/verify `FWPULL_ENABLE=1`. The generated values use `FWPULL_PI_IP0` … `FWPULL_PI_IP3` and `FWPULL_PORT`.

After changing either source setting in `.env`, regenerate and re-import the parameter file:

```bash
python3 /chosen/folder/companion_config.py render-fc-params \
  /absolute/path/.env /absolute/path/firmware_puller.param
```

If a firewall is in use, allow the FC address to reach the companion firmware server port. See the OTA guide for examples.

## Security practices

- Keep `.env` mode-restricted and never commit a real API key.
- Use HTTPS for Hub communication.
- Unit templates avoid credentials, URLs, and fixed developer paths.
- Generated services use the shared `EnvironmentFile` at runtime, so operational changes do not require credential-bearing unit edits.
- Rotate Hub API keys from the Hub's API-key management workflow.
