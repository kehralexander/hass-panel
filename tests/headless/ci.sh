#!/usr/bin/env bash
# Installs the test dependencies on a Fedora image, then runs the headless test.
# Used by GitLab CI and by container.sh.
set -euo pipefail
dnf -y -q install --setopt=install_weak_deps=False \
    gnome-shell gjs glib2 dbus-daemon dbus-tools mesa-dri-drivers mesa-libEGL \
    adwaita-icon-theme procps-ng >/dev/null
# gnome-shell needs a system bus (time limits etc.); containers don't have one.
# Without /run/systemd/seats it uses its dummy login manager instead of logind.
rm -rf /run/systemd/seats
if [[ ! -S /run/dbus/system_bus_socket ]]; then
    mkdir -p /run/dbus
    dbus-daemon --system --fork
fi
# Image decoding goes through glycin, whose bubblewrap sandbox can't start in an
# unprivileged container. The test only loads its own images, so run it without.
export GLYCIN_DISABLE_SANDBOX=i-know-the-risks
exec "$(dirname "${BASH_SOURCE[0]}")/run.sh" "$@"
