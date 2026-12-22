#!/usr/bin/env bash
# The container side of the local LSP nightly (#6498). `scripts/local-nightly.mjs`
# starts it with the source under test as a tar on stdin. It prepares that
# source, provides the servers the plan needs, and runs the nightly's own
# harness, `scripts/smoke-tools.mjs`, layer by layer.
#
#   run.sh <seconds> <cpus> <passes> <layer,layer> [name...]
#
# Results are flat files in /out: `plan.json`, and per pass and layer
# `pass<N>.<layer>.{log,rows.jsonl,exit}`. A layer with no `exit` file never
# finished, and the host reads its rows as not run.
set -uo pipefail

# The bound holds when the host process is gone too: a killed launcher cannot
# stop the container, so the container stops itself.
if [ "${1:-}" != "--inner" ]; then
  bound="$1" cpus="$2"
  shift 2
  # A quota alone leaves every host CPU visible, and a server sizes its thread
  # pool from that count; the affinity makes it see what a runner has.
  exec timeout --kill-after=20s "$bound" \
    taskset --cpu-list "0-$((cpus - 1))" "$0" --inner "$@"
fi
shift
passes="$1" layers="$2"
shift 2

here=/opt/local-nightly
src=/work/src
say() { echo "[$(date -u +%H:%M:%S)] $*"; }
stop() {
  say "setup failed: $*"
  exit 70
}

mkdir -p "$src" "$HOME" "$PI_LENS_HOME" /cache/nix /cache/nm
tar -x -C "$src" || stop "the source archive did not unpack"
cd "$src" || stop "no source"

# The runner keeps `tools` and `bin` from night to night and nothing else, so
# no log, census or project cache of an earlier run reaches this one.
fresh_state() {
  find "$PI_LENS_HOME" -mindepth 1 -maxdepth 1 ! -name tools ! -name bin \
    -exec rm -rf {} +
}
fresh_state

say "dependencies and build"
modules="/cache/nm/$(sha256sum package-lock.json | cut -c1-16)"
if [ ! -f "$modules/complete" ]; then
  npm ci --no-audit --no-fund --ignore-scripts >/out/setup.log 2>&1 ||
    stop "npm ci (setup.log)"
  rm -rf "$modules" && mkdir -p "$modules" &&
    mv node_modules "$modules/node_modules" && touch "$modules/complete" ||
    stop "node_modules could not be kept"
fi
ln -s "$modules/node_modules" node_modules
npm run build:dist >>/out/setup.log 2>&1 || stop "npm run build:dist (setup.log)"

node "$here/plan.mjs" "$src" "$layers" "$@" >/out/plan.json || exit 64

# A server the recipe does not list comes from pi-lens's own installer.
mapfile -t wanted < <(jq -r '.servers[]' /out/plan.json |
  grep -Fxf <("$here/provision-lsp-servers.sh" --list))
if [ "${#wanted[@]}" -gt 0 ]; then
  say "servers: ${wanted[*]}"
  # The archives stay out of the volume; only what they install is kept.
  PI_LENS_LSP_DOWNLOADS=/work/downloads \
    "$here/provision-lsp-servers.sh" "${wanted[@]}" >/out/provision.log 2>&1 ||
    say "a server is not provisioned (provision.log); its rows will read not run"
fi

for pass in $(seq 1 "$passes"); do
  fresh_state
  for layer in $(jq -r '.layers | keys_unsorted[]' /out/plan.json); do
    mapfile -t langs < <(jq -r --arg layer "$layer" '.layers[$layer][]' /out/plan.json)
    say "pass $pass/$passes: $layer (${#langs[@]} fixtures)"
    extra=(--install --verbose)
    [ "$layer" = lsp-cascade ] && extra+=("--times-out=/out/pass$pass.times.json")
    (
      # The nightly gives the budgets layer a home of its own.
      if [ "$layer" = lsp-budgets ]; then
        export HOME=/cache/budgets-home TMPDIR=/work/budgets-tmp
        mkdir -p "$HOME" "$TMPDIR"
      fi
      PI_LENS_SMOKE_ROWS="/out/pass$pass.$layer.rows.jsonl" \
        PI_LENS_SERVER_TEXT="/out/pass$pass.$layer.servers.jsonl" \
        node --import "$here/server-text.mjs" scripts/smoke-tools.mjs "--$layer" "${extra[@]}" "${langs[@]}"
    ) >"/out/pass$pass.$layer.log" 2>&1 </dev/null
    echo "$?" >"/out/pass$pass.$layer.exit"
  done
  cp "$PI_LENS_HOME"/*.log /out/ 2>/dev/null || true
done
say "done"
