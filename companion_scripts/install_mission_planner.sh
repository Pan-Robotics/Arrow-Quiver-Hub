#!/usr/bin/env bash
# Install the Mission Planner service: executes the Hub's mission jobs
# (upload / arm / start / pause / RTL) on the flight controller via MAVSDK.
set -euo pipefail
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
SYSTEMD_DIR=${QUIVER_SYSTEMD_DIR:-/etc/systemd/system}
SERVICE_NAME=mission-planner
NO_START=false
while [ "$#" -gt 0 ]; do
    case "$1" in
        --no-start) NO_START=true ;;
        --uninstall)
            [ "$EUID" -eq 0 ] || { echo "Run with sudo." >&2; exit 1; }
            source "$SCRIPT_DIR/installer_common.sh"
            quiver_confirm "Stop and remove mission-planner (keep configuration)?" N || { echo "Aborted."; exit 0; }
            systemctl stop "$SERVICE_NAME.service" 2>/dev/null || true
            systemctl disable "$SERVICE_NAME.service" 2>/dev/null || true
            rm -f "$SYSTEMD_DIR/$SERVICE_NAME.service"
            systemctl daemon-reload
            echo "Service removed. Configuration and scripts were retained."
            exit 0 ;;
        --help)
            echo "Usage: sudo bash install_mission_planner.sh [--no-start] [--uninstall]"
            echo "Installs mission-planner.service. It needs its own MAVLink link to the FC"
            echo "(MISSION_FC_CONNECTION; blank uses FC_CONNECTION)."
            exit 0 ;;
        *) echo "Unknown option: $1" >&2; exit 2 ;;
    esac
    shift
done
if [ "$EUID" -ne 0 ]; then
    echo "Run with sudo: sudo bash $SCRIPT_DIR/install_mission_planner.sh" >&2
    exit 1
fi
for required in installer_common.sh installer_support.py companion_config.py companion-config.example requirements-companion.txt mission_planner.py; do
    [ -f "$SCRIPT_DIR/$required" ] || { echo "Missing $required. Download the complete current suite." >&2; exit 2; }
done
source "$SCRIPT_DIR/installer_common.sh"
printf '\nQuiver Mission Planner installer\n\n'
quiver_configure
quiver_prompt WEB_SERVER_URL "Quiver Hub URL"
quiver_prompt DRONE_ID "Drone ID"
quiver_prompt API_KEY "API key" secret
if [ -z "$(quiver_get API_KEY)" ]; then echo "API_KEY is required." >&2; exit 1; fi
printf '\nThe mission service needs a MAVLink link to the FC that no other process holds.\n'
printf 'FC_CONNECTION is %s.\n' "$(quiver_get FC_CONNECTION)"
printf 'With the MAVLink router installed this is udpout://127.0.0.1:14550 (shared safely).\n'
printf 'Otherwise leave blank to share FC_CONNECTION (only if logs-ota is not using it), or give a\n'
printf 'dedicated link, e.g. tcp://<FC_IP>:5761 or serial:///dev/ttyAMA2:921600.\n'
quiver_prompt MISSION_FC_CONNECTION "Mission FC connection"
quiver_prompt MISSION_POLL_INTERVAL "Job poll interval (seconds)"
quiver_validate_config
MISSION_LINK=$(quiver_get MISSION_FC_CONNECTION)
if [ -z "$MISSION_LINK" ] && systemctl is-enabled --quiet logs-ota.service 2>/dev/null; then
    echo "WARNING: logs-ota is installed and MISSION_FC_CONNECTION is blank, so both services"
    echo "         would open FC_CONNECTION. Set a dedicated MISSION_FC_CONNECTION unless"
    echo "         FC_CONNECTION is a link both can share (e.g. UDP from mavlink-router)."
fi
printf '\nInstall directory: %s\nShared configuration: %s\n' "$INSTALL_DIR" "$ENV_FILE"
quiver_confirm "Proceed with installation?" Y || { echo "Aborted."; exit 0; }

apt-get update
apt-get install -y python3 python3-pip
quiver_pip_install -r "$SCRIPT_DIR/requirements-companion.txt"
quiver_copy mission_planner.py
quiver_install_helpers
# Serial FC links need the dialout group; harmless otherwise.
usermod -aG dialout "$SERVICE_USER"
# Offline configuration/dependency check with the service account and interpreter settings.
runuser --user "$SERVICE_USER" -- /usr/bin/python3 -s "$INSTALL_DIR/installer_support.py" service-run "$ENV_FILE" /usr/bin/python3 -s "$INSTALL_DIR/mission_planner.py" --check

mkdir -p -- "$SYSTEMD_DIR"
UNIT_STAGING=$(mktemp -d)
trap 'rm -rf -- "$UNIT_STAGING"' EXIT
cat > "$UNIT_STAGING/$SERVICE_NAME.service" <<EOF
[Unit]
Description=Quiver Mission Planner (executes Hub mission jobs on the flight controller)
Documentation=https://github.com/Pan-Robotics/Arrow-Quiver-Hub
After=network-online.target
Wants=network-online.target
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
ExecStart=/usr/bin/python3 -s $(quiver_systemd_path "$INSTALL_DIR/mission_planner.py")
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal
SyslogIdentifier=mission-planner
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
    printf '\nMission Planner installed but not started (--no-start).\n'
else
    systemctl enable "$SERVICE_NAME.service"
    systemctl restart "$SERVICE_NAME.service"
fi
printf '\nMission Planner installed. Status and logs:\n  sudo systemctl status mission-planner\n  sudo journalctl -u mission-planner -f\n'
printf 'ArduCopter: AUTO_OPTIONS must include 2 (take off in AUTO without raising throttle) for\n'
printf 'Hub-started missions; start within DISARM_DELAY seconds of arming.\n'
