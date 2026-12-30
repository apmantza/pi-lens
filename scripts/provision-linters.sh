#!/usr/bin/env bash
# The linters pi-lens does not install, for the linter nightly (#6475): the
# local image and `.github/workflows/tool-smoke.yml` both run this. Each goes
# under <dir>, and <dir>/bin must be on PATH. typos is the version lint.yml
# runs; phpstan is the version of the captured runner fixture.
#
#   provision-linters.sh <dir>
set -euo pipefail

dir="$(mkdir -p "$1/bin" && cd "$1" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cd "$work"
export COMPOSER_ALLOW_SUPERUSER=1

get() {
  curl -fsSL --retry 5 --retry-all-errors -o "$1" "$3"
  echo "$2  $1" | sha256sum --check
}

# detekt publishes no digest for this release; this one is of the file as
# downloaded on 2026-12-30.
get detekt.zip ff9f9258879ff2ec4349114740221498afec46a85cf6302c9f80b06eb4429501 \
  https://github.com/detekt/detekt/releases/download/v1.23.8/detekt-cli-1.23.8.zip
unzip -q detekt.zip -d "$dir"
ln -sf "$dir/detekt-cli-1.23.8/bin/detekt-cli" "$dir/bin/detekt"

get typos.tar.gz e9f7ad767336661a22b4977e929bdb8fef3d3d1ddb630e0cace651058e762681 \
  https://github.com/crate-ci/typos/releases/download/v1.53.0/typos-v1.53.0-x86_64-unknown-linux-musl.tar.gz
tar -xzf typos.tar.gz -C "$dir/bin" ./typos

COMPOSER_HOME="$dir/composer" composer global require --no-interaction --no-progress \
  phpstan/phpstan:2.2.8
ln -sf "$dir/composer/vendor/bin/phpstan" "$dir/bin/phpstan"

npm install --global --prefix "$dir" eslint@9 prisma@7 --no-audit --no-fund
