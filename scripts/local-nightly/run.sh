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
  # The first `cpus` of the CPUs this container may run on: its set need not
  # start at 0.
  allowed=$(awk '/^Cpus_allowed_list:/ {print $2}' /proc/self/status |
    tr ',' '\n' | while IFS=- read -r from to; do seq "$from" "${to:-$from}"; done |
    head -n "$cpus" | paste -sd,)
  exec timeout --kill-after=20s "$bound" \
    taskset --cpu-list "$allowed" "$0" --inner "$@"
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

# docker-language-server gets its findings from `docker buildx build --check`,
# which needs a daemon. This one runs in a user namespace of this container: it
# has no network of its own, and the host's socket is never mounted.
if jq -e '.servers | index("docker-official")' /out/plan.json >/dev/null; then
  mkdir -p /work/docker
  unshare --user --map-root-user --mount sh -c 'mount -t tmpfs none /run &&
    exec dockerd --iptables=false --ip6tables=false --bridge=none --group=root \
      --storage-driver=vfs --data-root=/work/docker -H unix:///work/docker/sock' \
    >/out/dockerd.log 2>&1 &
  export DOCKER_HOST=unix:///work/docker/sock
  for _ in $(seq 30); do docker version >/dev/null 2>&1 && break || sleep 1; done
  docker version >/dev/null 2>&1 ||
    say "no Docker daemon (dockerd.log); dockerfile-official cannot report findings"
fi

# `--refresh`: pi-lens installs a missing program at its newest version. A link
# leads to a pinned install of provision-lsp-servers.sh, which this cannot move.
if [ -n "${REFRESH_PROGRAM:-}" ]; then
  if [[ ! "$REFRESH_PROGRAM" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
    stop "refresh program \"$REFRESH_PROGRAM\" is not a plain file name"
  fi
  program="$PI_LENS_HOME/bin/$REFRESH_PROGRAM"
  if [ -L "$program" ] || [ ! -f "$program" ] ||
    grep -qxF '# provision-lsp-servers.sh owns this launcher; --refresh refuses it' "$program"; then
    stop "$REFRESH_PROGRAM is not a program that pi-lens downloaded into the volume"
  fi
  mapfile -t refreshed < <(jq -r --arg program "$REFRESH_PROGRAM" \
    '.programs[$program][]?' /out/plan.json)
  mapfile -t planned < <(jq -r '.layers[][]?' /out/plan.json)
  used=
  for fixture in "${refreshed[@]}"; do
    for layer_fixture in "${planned[@]}"; do
      [ "$fixture" = "$layer_fixture" ] && used=1 && break 2
    done
  done
  if [ -z "$used" ]; then
    stop "$REFRESH_PROGRAM is not used by any fixture in the plan"
  fi
  say "refresh: $REFRESH_PROGRAM"
  (cd /cache/installed && rm -f -- "${refreshed[@]}") ||
    stop "the refresh markers for $REFRESH_PROGRAM could not be removed"
  rm -- "$program" || stop "$REFRESH_PROGRAM could not be removed"
fi

# pi-lens installs the other servers on their first use, and an install can
# outlast the handshake's own wait. So a fixture's first use is unscored.
mapfile -t cold < <(jq -r '.layers.lsp[]?' /out/plan.json |
  grep -vFxf <(ls /cache/installed 2>/dev/null))
if [ "${#cold[@]}" -gt 0 ]; then
  say "first install of the servers for ${#cold[@]} fixtures"
  PI_LENS_SMOKE_ROWS=/out/install.rows.jsonl \
    node scripts/smoke-tools.mjs --lsp --install --verbose "${cold[@]}" \
    >/out/install.log 2>&1 </dev/null
  # Installed means every row of the fixture passed; a failed, skipped or
  # missing row leaves it cold, so the next run gives it this first use again.
  mkdir -p /cache/installed
  jq -rs '[.[].rows[]] | group_by(.lang)[]
    | select(all(.state == "pass" or .state == "known-defect"
      or .state == "no-diagnostics" or .state == "late")) | .[0].lang' \
    /out/install.rows.jsonl | (cd /cache/installed && xargs -r touch --)
fi

# Credo is a dependency of its fixture, and mix fetches one only with Hex.
if jq -e '.layers | has("linters")' /out/plan.json >/dev/null; then
  mix local.hex --force --if-missing >>/out/setup.log 2>&1 ||
    say "no Hex (setup.log); the credo row will read setup failed"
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
