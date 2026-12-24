#!/bin/sh
# Runs the combined integration test (pikuka.teams + pikuka.memory + pikuka.scheduler in one Pi Roam) isolated from
# every live profile: a new temporary HOME/XDG/TMPDIR, a temporary copy of the repo's plugins and the test, the
# install's own Node 26. No network, no paid model, no live Pi Roam data.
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

WORK=$(mktemp -d "${TMPDIR:-/tmp}/pikuka-integration-XXXXXX")
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT INT TERM

mkdir -p "$WORK/tests/integration" "$WORK/plugins" "$WORK/node_modules/@earendil-works" "$WORK/home/.local/state" "$WORK/tmp"
cp "$HERE"/*.test.ts "$WORK/tests/integration/"
cp -R "$HERE/../../plugins/memory" "$WORK/plugins/memory"
cp -R "$HERE/../../plugins/scheduler" "$WORK/plugins/scheduler"
cp -R "$HERE/../../plugins/teams" "$WORK/plugins/teams"
for p in "$WORK/plugins/memory" "$WORK/plugins/scheduler" "$WORK/plugins/teams"; do rm -rf "$p/node_modules"; done
ln -s "$PKG" "$WORK/node_modules/@earendil-works/pi-roam"

RUN="env -i PATH=/usr/bin:/bin HOME=$WORK/home XDG_CONFIG_HOME=$WORK/home/.config XDG_DATA_HOME=$WORK/home/.local/share XDG_STATE_HOME=$WORK/home/.local/state XDG_CACHE_HOME=$WORK/home/.cache TMPDIR=$WORK/tmp PI_ROAM_INSTALL=$ROAM"

cd "$WORK"
# shellcheck disable=SC2086
$RUN "$NODE" --disable-warning=ExperimentalWarning \
	--import @earendil-works/pi-roam/v1/testing/register \
	--test --test-concurrency=1 --test-timeout=180000 --test-force-exit "tests/integration/combined-plugins.test.ts" "$@"
