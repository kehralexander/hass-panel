#!/usr/bin/env bash
# Run the headless integration test in a throwaway Fedora container (rootless podman).
# Usage: tests/headless/container.sh [fedora-image]
set -euo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
IMAGE=${1:-registry.fedoraproject.org/fedora:45}
mkdir -p "$ROOT/tests/headless/out"
exec podman run --rm --security-opt label=disable \
    -v "$ROOT:/src:ro" -v "$ROOT/tests/headless/out:/out" \
    "$IMAGE" bash /src/tests/headless/ci.sh /out
