#!/usr/bin/env bash
# Install the MAVLink router: one link to the flight controller (TCP or serial)
# shared over local UDP by every MAVSDK service (telemetry, logs/OTA, missions).
# Use it when the FC offers fewer MAVLink endpoints than the services need, e.g.
# ArduPilot's network TCP server (two clients) or a single serial port.
set -euo pipefail
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
SYSTEMD_DIR=${QUIVER_SYSTEMD_DIR:-/etc/systemd/system}
SERVICE_NAME=mavlink-router
NO_START=false
while [ "$#" -gt 0 ]; do
    case "$1" in
        --no-start) NO_START=true ;;
        --uninstall)
            [ "$EUID" -eq 0 ] || { echo "Run with sudo." >&2; exit 1; }
            source "$SCRIPT_DIR/installer_common.sh"
            quiver_confirm "Stop and remove mavlink-router (keep configuration)?" N || { echo "Aborted."; exit 0; }
            systemctl stop "$SERVICE_NAME.service" 2>/dev/null || true
            systemctl disable "$SERVICE_NAME.service" 2>/dev/null || true
            rm -f "$SYSTEMD_DIR/$SERVICE_NAME.service"
            systemctl daemon-reload
            echo "Service removed. Point FC_CONNECTION, MAVLINK_URL and MISSION_FC_CONNECTION back at the FC."
            exit 0 ;;
        --help)
            echo "Usage: sudo bash install_mavlink_router.sh [--no-start] [--uninstall]"
            echo "Installs mavlink-router.service (FC link MAVLINK_ROUTER_UPSTREAM, clients on"
            echo "MAVLINK_ROUTER_LISTEN) and points the companion services at it."
            exit 0 ;;
        *) echo "Unknown option: $1" >&2; exit 2 ;;
    esac
    shift
done
if [ "$EUID" -ne 0 ]; then
    echo "Run with sudo: sudo bash $SCRIPT_DIR/install_mavlink_router.sh" >&2
    exit 1
fi
for required in installer_common.sh installer_support.py companion_config.py companion-config.example mavlink_router.py; do
    [ -f "$SCRIPT_DIR/$required" ] || { echo "Missing $required. Download the complete current suite." >&2; exit 2; }
done
source "$SCRIPT_DIR/installer_common.sh"
printf '\nQuiver MAVLink router installer\n\n'
quiver_configure

LISTEN=$(quiver_get MAVLINK_ROUTER_LISTEN); LISTEN=${LISTEN:-127.0.0.1:14550}
ROUTER_LINK="udpout://127.0.0.1:${LISTEN##*:}"
# The upstream defaults to the FC link the services used before (resolved, e.g.
# FC_CONNECTION=tcp -> tcp://FC_IP:FC_MAVLINK_TCP_PORT), unless that is the router.
if [ -z "$(quiver_get MAVLINK_ROUTER_UPSTREAM)" ]; then
    CURRENT=$(python3 "$SCRIPT_DIR/companion_config.py" get "$ENV_FILE" FC_CONNECTION 2>/dev/null || true)
    case "$CURRENT" in tcp://*|tcpout://*|serial://*) quiver_set MAVLINK_ROUTER_UPSTREAM "$CURRENT" ;; esac
fi
printf 'The router holds the only link to the FC; the services share it over UDP.\n'
quiver_prompt MAVLINK_ROUTER_UPSTREAM "FC link (tcp://<FC_IP>:5760 or serial:///dev/ttyAMA0:921600)"
[ -n "$(quiver_get MAVLINK_ROUTER_UPSTREAM)" ] || { echo "MAVLINK_ROUTER_UPSTREAM is required." >&2; exit 1; }
quiver_set MAVLINK_ROUTER_LISTEN "$LISTEN"
# Every MAVSDK service now reaches the FC through the router.
quiver_set FC_CONNECTION "$ROUTER_LINK"
quiver_set MAVLINK_URL "$ROUTER_LINK"
quiver_set MISSION_FC_CONNECTION "$ROUTER_LINK"
quiver_validate_config
printf 'Services (FC_CONNECTION, MAVLINK_URL, MISSION_FC_CONNECTION) -> %s\n' "$ROUTER_LINK"
printf '\nInstall directory: %s\nShared configuration: %s\n' "$INSTALL_DIR" "$ENV_FILE"
quiver_confirm "Proceed with installation?" Y || { echo "Aborted."; exit 0; }

quiver_copy mavlink_router.py
quiver_install_helpers
usermod -aG dialout "$SERVICE_USER"
runuser --user "$SERVICE_USER" -- /usr/bin/python3 -s "$INSTALL_DIR/installer_support.py" service-run "$ENV_FILE" /usr/bin/python3 -s "$INSTALL_DIR/mavlink_router.py" --check

mkdir -p -- "$SYSTEMD_DIR"
UNIT_STAGING=$(mktemp -d)
trap 'rm -rf -- "$UNIT_STAGING"' EXIT
cat > "$UNIT_STAGING/$SERVICE_NAME.service" <<EOF
[Unit]
Description=Quiver MAVLink router (one FC link shared by the companion services)
Documentation=https://github.com/Pan-Robotics/Arrow-Quiver-Hub
After=network-online.target
Wants=network-online.target
Before=telemetry-forwarder.service logs-ota.service mission-planner.service
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=simple
User=$SERVICE_USER
Group=$SERVICE_GROUP
SupplementaryGroups=dialout
WorkingDirectory=$(quiver_systemd_directory "$INSTALL_DIR")
EnvironmentFile=$(quiver_systemd_environment_file "$ENV_FILE")
Environment=$(quiver_systemd_path "QUIVER_ENV_FILE=$ENV_FILE")
Environment=PYTHONUNBUFFERED=1
Environment=PYTHONNOUSERSITE=1
ExecStart=/usr/bin/python3 -s $(quiver_systemd_path "$INSTALL_DIR/mavlink_router.py")
Restart=always
RestartSec=2
StandardOutput=journal
StandardError=journal
SyslogIdentifier=mavlink-router
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=read-only

[Install]
WantedBy=multi-user.target
EOF
quiver_install_units "$UNIT_STAGING"
systemctl daemon-reload
if [ "$NO_START" = true ]; then
    printf '\nMAVLink router installed but not started (--no-start).\n'
else
    systemctl enable "$SERVICE_NAME.service"
    systemctl restart "$SERVICE_NAME.service"
    # Services already running still hold their old direct FC link.
    for unit in telemetry-forwarder logs-ota mission-planner; do
        if systemctl is-active --quiet "$unit.service" 2>/dev/null; then systemctl restart "$unit.service"; fi
    done
fi
printf '\nMAVLink router installed. Status and logs:\n  sudo systemctl status mavlink-router\n  sudo journalctl -u mavlink-router -f\n'
