#!/bin/sh
# Runs the pikuka.memory plugin's tests against the installed Pi Roam, isolated from every live profile:
# a new temporary HOME/XDG/TMPDIR (unique per run, so parallel workers never share state), a temporary copy of
# this plugin, the install's own Node 26. No network, no paid model,
# no live Pi Roam data.
set -eu

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROAM=${PI_ROAM_INSTALL:-}
if [ -z "$ROAM" ]; then
	BIN=$(command -v pi-roam 2>/dev/null || true)
	if [ -n "$BIN" ]; then ROAM=$(CDPATH= cd -- "$(dirname -- "$(readlink -f "$BIN")")/.." && pwd); fi
fi
ROAM=${ROAM:-$HOME/.local/share/pi/install/current}
NODE="$ROAM/node/bin/node"
PKG="$ROAM/node_modules/@earendil-works/pi-roam"
[ -x "$NODE" ] || { echo "Node 26 not found at $NODE (set PI_ROAM_INSTALL)" >&2; exit 1; }
[ -d "$PKG" ] || { echo "Pi Roam not found at $PKG" >&2; exit 1; }

WORK=$(mktemp -d "${TMPDIR:-/tmp}/pikuka-memory-XXXXXX")
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT INT TERM

mkdir -p "$WORK/plugins" "$WORK/node_modules/@earendil-works" "$WORK/home" "$WORK/tmp"
cp -R "$HERE/.." "$WORK/plugins/memory"
rm -rf "$WORK/plugins/memory/node_modules"
ln -s "$PKG" "$WORK/node_modules/@earendil-works/pi-roam"

RUN="env -i PATH=/usr/bin:/bin HOME=$WORK/home XDG_CONFIG_HOME=$WORK/home/.config XDG_DATA_HOME=$WORK/home/.local/share XDG_CACHE_HOME=$WORK/home/.cache TMPDIR=$WORK/tmp PI_ROAM_INSTALL=$ROAM"

cd "$WORK"
# shellcheck disable=SC2086
$RUN "$NODE" --disable-warning=ExperimentalWarning \
	--import @earendil-works/pi-roam/v1/testing/register \
	--test --test-concurrency=1 --test-timeout=180000 --test-force-exit "plugins/memory/test/*.test.ts"
