#!/usr/bin/env bash
# Headless GNOME Shell integration test against a mock Home Assistant.
# Needs: gnome-shell, gjs, glib-compile-schemas, gsettings, dbus-run-session.
# Never touches the caller's session: private D-Bus, keyfile GSettings, temp XDG dirs.
# On hosts without dbus-run-session (e.g. Silverblue) use tests/headless/container.sh.
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
OUT=$(realpath -m "${1:-$ROOT/tests/headless/out}")
UUID=hass-panel@alexanderkehr.local

if [[ "${HASS_TEST_IN_BUS:-}" != 1 ]]; then
    command -v dbus-run-session >/dev/null || { echo "dbus-run-session missing; use tests/headless/container.sh" >&2; exit 2; }
    exec dbus-run-session -- env HASS_TEST_IN_BUS=1 "$0" "$OUT"
fi

WORK=$(mktemp -d)
trap 'kill ${MOCK_PID:-} 2>/dev/null || true; rm -rf "$WORK"' EXIT
mkdir -p "$OUT" "$WORK"/{config,data/gnome-shell/extensions,cache,state,runtime}
chmod 700 "$WORK/runtime"
rm -f "$OUT"/*.png "$OUT"/*.log

export XDG_CONFIG_HOME=$WORK/config XDG_DATA_HOME=$WORK/data XDG_CACHE_HOME=$WORK/cache XDG_STATE_HOME=$WORK/state
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR_OVERRIDE:-$WORK/runtime}
mkdir -p "$WORK/shots"
export GSETTINGS_BACKEND=keyfile HASS_TEST_OUT=$OUT HASS_TEST_SHOTS=$WORK/shots MOCK_HA_PORT=${MOCK_HA_PORT:-18123}
unset WAYLAND_DISPLAY DISPLAY

EXTDIR=$XDG_DATA_HOME/gnome-shell/extensions
cp -r "$ROOT/extension" "$EXTDIR/$UUID"
cp -r "$ROOT/tests/headless/driver@hass-panel.test" "$EXTDIR/"
glib-compile-schemas "$EXTDIR/$UUID/schemas"

G=(gsettings --schemadir "$EXTDIR/$UUID/schemas")
gsettings set org.gnome.shell disable-user-extensions false
gsettings set org.gnome.shell enabled-extensions "['$UUID', 'driver@hass-panel.test']"
gsettings set org.gnome.shell welcome-dialog-last-shown-version '999'
"${G[@]}" set org.gnome.shell.extensions.hass-panel ha-url "http://127.0.0.1:$MOCK_HA_PORT"
"${G[@]}" set org.gnome.shell.extensions.hass-panel ha-token good
"${G[@]}" set org.gnome.shell.extensions.hass-panel items "$(cat "$ROOT/tests/headless/items.json")"

gjs -m "$ROOT/tests/headless/mock-ha.js" > "$OUT/mock.log" 2>&1 &
MOCK_PID=$!
sleep 1

set +e
timeout "${HASS_TEST_TIMEOUT:-180}" gnome-shell --headless --wayland --no-x11 \
    --virtual-monitor 1600x900 --wayland-display hass-test-0 > "$OUT/shell.log" 2>&1
SHELL_RC=$?
set -e

echo "gnome-shell exited with $SHELL_RC"
cp "$WORK"/shots/*.png "$OUT"/ 2>/dev/null || true
ls -la "$OUT"
cat "$OUT/driver.log" 2>/dev/null || echo "(no driver log)"
grep -E "JS ERROR|JS WARNING" "$OUT/shell.log" | grep -v "driver@" || true

fail=0
grep -q '^RESULT OK$' "$OUT/driver.log" 2>/dev/null || { echo "FAIL: driver did not report RESULT OK"; fail=1; }
for expect in '"service":"turn_off".*sideboard_wand' '"service":"turn_on".*schreibtisch' '"brightness_pct":30' \
              '"service":"set_temperature".*"temperature":19.5' '"service":"set_hvac_mode".*"hvac_mode":"off"' \
              'HTTP GET /api/camera_proxy/camera.kobra_x \{"width":"[0-9]+","height":"[0-9]+"\}'; do
    grep -Eq "$expect" "$OUT/mock.log" && echo "PASS mock saw $expect" || { echo "FAIL mock did not see $expect"; fail=1; }
done
if grep -E "JS ERROR" "$OUT/shell.log" | grep -q "hass-panel@"; then
    echo "FAIL: JS errors from hass-panel in shell log"; fail=1
fi
exit $fail
