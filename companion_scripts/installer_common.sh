#!/usr/bin/env bash
# Shared companion installers. .env is data; never execute it as shell code.

quiver_privileged() {
    if [ "${EUID}" -eq 0 ]; then "$@"; else sudo "$@"; fi
}

# pip install into the system Python (Raspberry Pi OS marks it externally
# managed). A pinned package that Debian already installed (e.g. python3-requests)
# has no pip RECORD, so pip refuses to upgrade it ("uninstall-no-record-file").
# Only for the package pip names, install pip's pinned copy with
# --ignore-installed --no-deps (it lands in /usr/local and shadows the apt copy
# without touching apt's files), then run the original install again. Applying
# --ignore-installed to the whole requirement set would leave stale pip-owned
# files and metadata behind (e.g. mavsdk 4 metadata beside the pinned 3.x).
quiver_pip_install() {
    local log status attempt name spec requirements="" previous=""
    local args=("$@") i
    for ((i = 0; i < ${#args[@]}; i++)); do
        if [ "${args[$i]}" = "-r" ] && [ $((i + 1)) -lt ${#args[@]} ]; then requirements=${args[$((i + 1))]}; fi
    done
    log=$(mktemp)
    for attempt in 1 2 3 4 5 6; do
        status=0
        quiver_privileged python3 -m pip install --break-system-packages "$@" >"$log" 2>&1 || status=$?
        cat "$log"
        [ "$status" -ne 0 ] || break
        grep -q 'uninstall-no-record-file' "$log" || break
        name=$(sed -n 's/^.*Cannot uninstall \([A-Za-z0-9._-]*\) .*$/\1/p' "$log" | head -n 1)
        if [ -z "$name" ] || [ "$name" = "$previous" ]; then break; fi
        previous=$name
        spec=$name
        if [ -n "$requirements" ] && [ -f "$requirements" ]; then
            spec=$(grep -iE "^[[:space:]]*${name//[-_.]/[-_.]}[[:space:]]*(\[[^]]*\])?[[:space:]]*[=<>~!]" "$requirements" | head -n 1 | sed 's/[[:space:]]*#.*$//')
            spec=${spec:-$name}
        fi
        echo "$name is owned by the OS (apt); installing pip's $spec alongside it."
        quiver_privileged python3 -m pip install --break-system-packages --ignore-installed --no-deps "$spec" || { status=$?; break; }
    done
    rm -f "$log"
    return "$status"
}

# With QUIVER_NONINTERACTIVE=1 (set by the single-command bootstrap, whose
# stdin is the piped script) every prompt takes its default/existing value and
# says so. Otherwise prompts read stdin as before, so answers may still be
# piped in by an operator or a test harness.
quiver_interactive() {
    [ -z "${QUIVER_NONINTERACTIVE:-}" ]
}

# quiver_read VAR "label" "default": read one answer or take the default.
quiver_read() {
    local __target="$1" label="$2" default="${3:-}" answer=""
    if quiver_interactive; then
        # EOF on stdin (piped answers ran out) means "take the default", never a
        # silent exit under set -e.
        read -r -p "$label [$default]: " answer || answer=""
    else
        printf '%s [%s]: (non-interactive, keeping default)\n' "$label" "$default"
    fi
    printf -v "$__target" '%s' "${answer:-$default}"
}

# quiver_confirm "question" Y|N: yes/no with a default; returns 0 for yes.
quiver_confirm() {
    local label="$1" default="${2:-Y}" answer=""
    if quiver_interactive; then
        read -r -p "$label [$([ "$default" = Y ] && printf 'Y/n' || printf 'y/N')]: " answer || answer=""
    else
        printf '%s: (non-interactive, default %s)\n' "$label" "$default"
    fi
    case "${answer:-$default}" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}

quiver_get() {
    quiver_privileged python3 "$SCRIPT_DIR/companion_config.py" get "$ENV_FILE" "$1"
}

quiver_set() {
    quiver_privileged python3 "$SCRIPT_DIR/companion_config.py" set "$ENV_FILE" "$@"
    quiver_privileged chown "$SERVICE_USER:$SERVICE_GROUP" "$ENV_FILE"
    quiver_privileged chmod 600 "$ENV_FILE"
}

quiver_prompt() {
    local key="$1" label="$2" mode="${3:-}" current answer=""
    current=$(quiver_get "$key")
    if ! quiver_interactive; then
        # Keep the configured value (seeded by the bootstrap or an earlier run).
        if [ "$mode" = secret ]; then
            printf '%s: (non-interactive, keeping configured value)\n' "$label"
        else
            printf '%s [%s]: (non-interactive, keeping configured value)\n' "$label" "$current"
        fi
    elif [ "$mode" = secret ]; then
        read -r -s -p "$label (blank keeps existing): " answer || answer=""
        printf '\n'
    else
        read -r -p "$label [$current]: " answer || answer=""
    fi
    answer=${answer:-$current}
    quiver_set "$key" "$answer"
}

quiver_path() {
    python3 "$SCRIPT_DIR/installer_support.py" path "$1"
}

quiver_systemd_path() {
    # Only word-list directives: ExecStart arguments, Environment, ReadWritePaths.
    python3 - "$1" <<'PY'
import sys
value = sys.argv[1]
if any(ord(c) < 32 for c in value):
    raise SystemExit('Unit values cannot contain control characters')
value = value.replace('%', '%%').replace('\\', '\\\\').replace('"', '\\"')
print('"' + value + '"')
PY
}

quiver_systemd_directory() {
    # BOTH WorkingDirectory and EnvironmentFile take a literal single path.
    local path
    path=$(quiver_path "$1") || return $?
    printf '%s\n' "${path//%/%%}"
}

quiver_systemd_environment_file() {
    quiver_systemd_directory "$1"
}

quiver_copy() {
    local name="$1" source="$SCRIPT_DIR/$1" target="$INSTALL_DIR/$1"
    [ -f "$source" ] || { echo "Missing $source; download the complete updated suite." >&2; return 1; }
    quiver_privileged python3 "$SCRIPT_DIR/installer_support.py" copy "$source" "$target"
    # Source code remains installer-owned. Only dedicated data roots are writable.
    if [ "${EUID}" -eq 0 ]; then
        chown root:root "$target"
    fi
}

quiver_install_helpers() {
    quiver_copy installer_support.py
    quiver_copy companion_config.py
    quiver_copy companion-config.example
    quiver_copy installer_common.sh
}

quiver_validate_config() {
    quiver_privileged python3 "$SCRIPT_DIR/companion_config.py" validate "$ENV_FILE"
}

quiver_install_units() {
    quiver_privileged python3 "$SCRIPT_DIR/installer_support.py" install-units "$1" "$SYSTEMD_DIR"
}

quiver_data_directory() {
    local value="$1" path owner
    path=$(quiver_path "$value")
    # Never transfer ownership of an unrelated existing root/system directory.
    case "$path" in "$INSTALL_DIR"/*|/var/lib/quiver/*) ;;
        *)
            if [ -e "$path" ]; then
                owner=$(stat -c %U "$path")
                [ "$owner" = "$SERVICE_USER" ] || { echo "Refusing ownership change of unrelated directory $path ($owner)." >&2; return 1; }
            else
                local parent
                parent=$(dirname "$path")
                while [ ! -d "$parent" ]; do parent=$(dirname "$parent"); done
                [ "$(stat -c %U "$parent")" = "$SERVICE_USER" ] || {
                    echo "Place data under $INSTALL_DIR, /var/lib/quiver, or a user-owned data volume." >&2; return 1;
                }
            fi ;;
    esac
    quiver_privileged mkdir -p -- "$path"
    quiver_privileged chown "$SERVICE_USER:$SERVICE_GROUP" "$path"
    printf '%s\n' "$path"
}

quiver_configure() {
    local default_user default_dir answer probe config_dir parsers_dir uploads_dir
    default_user=${SUDO_USER:-$(id -un)}
    probe=${QUIVER_ENV_FILE:-${QUIVER_CONFIG_PROBE:-$SCRIPT_DIR/.env}}
    if [ -f "$probe" ]; then
        answer=$(quiver_privileged python3 "$SCRIPT_DIR/companion_config.py" get "$probe" SERVICE_USER)
        default_user=${answer:-$default_user}
    fi
    # QUIVER_SERVICE_USER (bootstrap --user) wins over the probe/login default.
    default_user=${QUIVER_SERVICE_USER:-$default_user}
    quiver_read answer "Service user" "$default_user"
    SERVICE_USER=${answer:-$default_user}
    id "$SERVICE_USER" >/dev/null 2>&1 || { echo "Create service user '$SERVICE_USER' first." >&2; return 1; }
    SERVICE_GROUP=$(id -gn "$SERVICE_USER")
    SERVICE_HOME=$(getent passwd "$SERVICE_USER" | cut -d: -f6)
    default_dir=${QUIVER_INSTALL_DIR:-$SERVICE_HOME/quiver}
    if [ -f "$probe" ]; then
        answer=$(quiver_privileged python3 "$SCRIPT_DIR/companion_config.py" get "$probe" INSTALL_DIR)
        default_dir=${QUIVER_INSTALL_DIR:-${answer:-$default_dir}}
    fi
    quiver_read answer "Install directory" "$default_dir"
    INSTALL_DIR=${answer:-$default_dir}
    case "$INSTALL_DIR" in '~/'*) INSTALL_DIR="$SERVICE_HOME/${INSTALL_DIR:2}" ;; esac
    INSTALL_DIR=$(quiver_path "$INSTALL_DIR")
    case "$INSTALL_DIR" in /etc|/etc/*|/usr|/usr/*|/bin|/sbin|/lib|/var|/home|/opt|/srv)
        echo "Choose a dedicated companion folder, not a system directory." >&2; return 1 ;;
    esac
    ENV_FILE=$(quiver_path "${QUIVER_ENV_FILE:-$INSTALL_DIR/.env}")
    SYSTEMD_DIR=$(quiver_path "${SYSTEMD_DIR:-/etc/systemd/system}")
    case "$ENV_FILE" in "$INSTALL_DIR"/*|/etc/quiver/*) ;;
        *) echo "Configuration must be inside the chosen install folder or /etc/quiver." >&2; return 1 ;;
    esac
    quiver_privileged mkdir -p -- "$INSTALL_DIR" "$(dirname "$ENV_FILE")"
    if [ "$EUID" -eq 0 ]; then chown root:root "$INSTALL_DIR"; chmod 755 "$INSTALL_DIR"; fi
    if [ ! -f "$ENV_FILE" ]; then
        local legacy
        for legacy in "$probe" "$INSTALL_DIR/forwarder.env" "$SCRIPT_DIR/forwarder.env"; do
            if [ -f "$legacy" ]; then
                quiver_privileged install -m 600 "$legacy" "$ENV_FILE"
                echo "Migrated $legacy to $ENV_FILE (original retained)."
                break
            fi
        done
    fi
    quiver_install_helpers
    quiver_privileged python3 "$SCRIPT_DIR/companion_config.py" init "$ENV_FILE"
    quiver_set INSTALL_DIR "$INSTALL_DIR" SERVICE_USER "$SERVICE_USER" SERVICE_GROUP "$SERVICE_GROUP"
    config_dir=$(quiver_get CONFIG_DIR); config_dir=${config_dir:-$INSTALL_DIR/config}
    parsers_dir=$(quiver_get PARSERS_DIR); parsers_dir=${parsers_dir:-$INSTALL_DIR/parsers}
    uploads_dir=$(quiver_get UPLOAD_DIR); uploads_dir=${uploads_dir:-$INSTALL_DIR/uploads}
    config_dir=$(quiver_data_directory "$config_dir")
    parsers_dir=$(quiver_data_directory "$parsers_dir")
    uploads_dir=$(quiver_data_directory "$uploads_dir")
    quiver_set CONFIG_DIR "$config_dir" PARSERS_DIR "$parsers_dir" UPLOAD_DIR "$uploads_dir"
    echo "Shared configuration: $ENV_FILE"
}
