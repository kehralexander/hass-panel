#!/usr/bin/env sh
# Build dist/<uuid>.shell-extension.zip (schemas compiled). VERSION=1.2.3 sets metadata version-name.
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
UUID=hass-panel@alexanderkehr.local
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT

cp -r "$ROOT/extension/." "$STAGE/"
rm -f "$STAGE/schemas/gschemas.compiled"
glib-compile-schemas --strict "$STAGE/schemas"
if [ -n "${VERSION:-}" ]; then
    jq --arg v "$VERSION" '. + {"version-name": $v}' "$ROOT/extension/metadata.json" > "$STAGE/metadata.json"
fi

# Build the zip outside the checkout, then copy it in (some CI build volumes
# lose files written in place).
ZIPTMP=$(mktemp -d)
trap 'rm -rf "$STAGE" "$ZIPTMP"' EXIT
(cd "$STAGE" && zip -qr -X "$ZIPTMP/out.zip" .)

mkdir -p "$ROOT/dist"
OUT="$ROOT/dist/$UUID.shell-extension.zip"
rm -f "$OUT"
cp "$ZIPTMP/out.zip" "$OUT"
sync
unzip -tq "$OUT" >/dev/null
echo "$OUT ($(wc -c < "$OUT") bytes)"
