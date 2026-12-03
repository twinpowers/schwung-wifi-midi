#!/usr/bin/env bash
# Build the WiFi MIDI chain effect.
#
# The Move is aarch64 on glibc 2.35, and nothing on the device can compile, so
# this cross-builds in Docker against the SAME glibc: Ubuntu 22.04's gcc is
# 2.35, which is what /lib/libc.so.6 reports on the Move. Building in a newer
# image would link symbols the device's loader does not have.
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

mkdir -p dist

docker run --rm --platform linux/arm64 \
    -v "$SCRIPT_DIR":/src -w /src \
    ubuntu:22.04 bash -lc '
        set -e
        export DEBIAN_FRONTEND=noninteractive
        apt-get update -qq >/dev/null
        apt-get install -y -qq --no-install-recommends gcc libc6-dev >/dev/null
        gcc -O2 -g -shared -fPIC -Wall -Wextra \
            -o dist/dsp.so wifi_midi.c
        echo "built: $(gcc --version | head -n 1), glibc $(ldd --version | head -n 1 | awk "{print \$NF}")"
    '

echo "Output: $SCRIPT_DIR/dist/dsp.so"
