#!/usr/bin/env sh
# Build dist/<uuid>.shell-extension.zip (schemas compiled). VERSION=1.2.3 sets metadata version-name.
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
UUID=hass-panel@alexanderkehr.local
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT

cp -r "$ROOT/extension/." "$STAGE/"
cp "$ROOT/LICENSE" "$STAGE/"
rm -f "$STAGE/schemas/gschemas.compiled"
glib-compile-schemas --strict "$STAGE/schemas"
if [ -n "${VERSION:-}" ]; then
    jq --arg v "$VERSION" '. + {"version-name": $v}' "$ROOT/extension/metadata.json" > "$STAGE/metadata.json"
fi

# Write the zip with Python's zipfile: Info-ZIP's temp-file+rename silently
# produced nothing on the CI runner's storage.
mkdir -p "$ROOT/dist"
OUT="$ROOT/dist/$UUID.shell-extension.zip"
rm -f "$OUT"
python3 - "$STAGE" "$OUT" <<'PY'
import os, sys, zipfile
stage, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    for root, dirs, files in os.walk(stage):
        dirs.sort()
        for name in sorted(files):
            path = os.path.join(root, name)
            z.write(path, os.path.relpath(path, stage))
with zipfile.ZipFile(out) as z:
    bad = z.testzip()
    if bad:
        sys.exit(f'corrupt entry {bad}')
    print(f'{out}: {len(z.namelist())} files, {os.path.getsize(out)} bytes')
PY
