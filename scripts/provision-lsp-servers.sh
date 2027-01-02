#!/usr/bin/env bash
# The one install recipe for the language servers that pi-lens's own installer
# does not fetch (#6498). The LSP nightly on GitHub and the local container
# both call it, so a version or a checksum has one home.
#
#   provision-lsp-servers.sh <server id>...   install and link these servers
#   provision-lsp-servers.sh --list           print the ids it knows
#
# Ids are the registry's (clients/lsp/server.ts). Payloads go to
# $PI_LENS_HOME/tools/extra-lsps and links to $PI_LENS_HOME/bin; a payload whose
# install completed is linked again and not reinstalled. A server that fails to
# install loses its links, so it reads as unavailable and never as a stale
# pass; the others still run, and the exit status is 1.
#
# Linux x64 only. The caller provides the runtimes: Elixir for elixir, .NET for
# omnisharp, JDK 25 (JDTLS_JAVA_HOME) for java, a JDK for groovy.
# shellcheck disable=SC2329 # the install_ and publish_ functions run by name
set -uo pipefail

SERVERS="docker-official elixir groovy haskell java lean nix ocaml omnisharp shuck swift"

if [ "${1:-}" = "--list" ]; then
  tr ' ' '\n' <<<"$SERVERS"
  exit 0
fi

: "${PI_LENS_HOME:?PI_LENS_HOME names the tool tree to install into}"
bin="$PI_LENS_HOME/bin"
extra="$PI_LENS_HOME/tools/extra-lsps"
downloads="${PI_LENS_LSP_DOWNLOADS:-$extra/downloads}"

DOCKER="$extra/docker-language-server-v0.20.1"
ELIXIR="$extra/elixir-ls-v0.31.1"
GROOVY="$extra/groovy-language-server-347d098a"
HASKELL="$extra/haskell-hls-2.15.0.0-ghc-9.10.3"
JDTLS="$extra/jdtls-1.63.0"
LEAN="$extra/lean-4.37.1-linux"
NIXD="/nix/store/7c38j6f205gayfb69clncqb1n6z2hicx-nixd-2.9.1"
OCAML="$extra/ocaml-5.2.1"
OMNISHARP="$extra/omnisharp-v2.0.0"
SHUCK="$extra/shuck-v0.2.13"
SWIFT="$extra/swift-6.4.4"

# fetch <url> <sha256>: print the path of the verified file. The digest is
# checked on a cached file too. The steps are one `&&` chain because `set -e`
# does not reach a function called in `$(...)`: a file that fails its digest
# must never get the name the install reads.
fetch() {
  local url="$1" sha="$2" file
  file="$downloads/$sha-${url##*/}"
  mkdir -p "$downloads" || return 1
  if ! { [ -f "$file" ] && sha256sum --check --status <<<"$sha  $file"; }; then
    rm -f "$file" "$file.part"
    curl --fail --location --proto '=https' --proto-redir '=https' --tlsv1.2 \
      --silent --show-error --retry 5 --retry-all-errors --retry-delay 5 \
      --output "$file.part" "$url" >&2 &&
      sha256sum --check --quiet <<<"$sha  $file.part" >&2 &&
      mv "$file.part" "$file" ||
      {
        rm -f "$file.part"
        return 1
      }
  fi
  echo "$file"
}

# need <package=command>...: install the packages whose command is missing.
need() {
  local pair missing=()
  for pair in "$@"; do
    command -v "${pair#*=}" >/dev/null 2>&1 || missing+=("${pair%=*}")
  done
  [ "${#missing[@]}" -eq 0 ] && return 0
  sudo apt-get update
  sudo apt-get install --yes "${missing[@]}"
}

# wrapper <name> <line>...: write an executable launcher.
wrapper() {
  local file="$bin/$1"
  shift
  rm -f "$file"
  printf '%s\n' '#!/bin/sh' \
    '# provision-lsp-servers.sh owns this launcher; --refresh refuses it' \
    "$@" >"$file"
  chmod +x "$file"
}

# One pair per server. install_<id> fills the payload directory; publish_<id>
# proves the payload starts and links it. Both run under `set -e` and a bound.

install_docker_official() {
  local file
  file="$(fetch https://github.com/docker/docker-language-server/releases/download/v0.20.1/docker-language-server-linux-amd64-v0.20.1 \
    01907aa5b0eae11e44cffea0a993d08aa155542a9af570295dd1dff39e67692a)"
  mkdir -p "$DOCKER"
  install -m 755 "$file" "$DOCKER/docker-language-server"
}
publish_docker_official() {
  "$DOCKER/docker-language-server" --version
  ln -sf "$DOCKER/docker-language-server" "$bin/docker-language-server"
}

install_elixir() {
  local file
  file="$(fetch https://github.com/elixir-lsp/elixir-ls/releases/download/v0.31.1/elixir-ls-v0.31.1.zip \
    bac08322ea3698157eb2373bb5b65e38c15df9dd41e1c06f142f874367fa472f)"
  unzip -q -o "$file" -d "$ELIXIR"
  chmod +x "$ELIXIR/language_server.sh" "$ELIXIR/launch.sh"
  # No pipe: an elixir that ends before it reads would fail the install (141).
  # The launcher sets MIX_ENV=prod before quiet_install.exs, so provisioning
  # builds the same prod cache the server starts from and installs nothing then.
  MIX_ENV=prod MIX_INSTALL_DIR="$ELIXIR/mix-installs" \
    elixir "$ELIXIR/quiet_install.exs" <<<""
}
publish_elixir() {
  local version runtime
  version="$(cat "$ELIXIR/VERSION")"
  runtime="$(elixir --version | tail -1)"
  # The launcher finds the pre-built dependencies through MIX_INSTALL_DIR.
  wrapper elixir-ls "export MIX_INSTALL_DIR='$ELIXIR/mix-installs'" \
    "exec '$ELIXIR/language_server.sh' \"\$@\""
  echo "elixir-ls version $version (elixir $runtime)"
}

# No release exists: build the pinned commit with a pinned Gradle.
install_groovy() {
  local gradle src
  gradle="$(fetch https://services.gradle.org/distributions/gradle-9.1.0-bin.zip \
    a17ddd85a26b6a7f5ddb71ff8b05fc5104c0202c6e64782429790c933686c806)"
  src="$(mktemp -d)"
  unzip -q "$gradle" -d "$src"
  git init -q "$src/repo"
  git -C "$src/repo" fetch -q --depth 1 \
    https://github.com/GroovyLanguageServer/groovy-language-server.git \
    347d098a928707223ce44b52cc45174a6327a5f3
  git -C "$src/repo" checkout -q FETCH_HEAD
  GRADLE_USER_HOME="$src/gradle-home" "$src/gradle-9.1.0/bin/gradle" \
    --no-daemon --project-dir "$src/repo" shadowJar
  mkdir -p "$GROOVY"
  install -m 755 "$src/repo/build/libs/repo-all.jar" "$GROOVY/groovy-language-server-all.jar"
  rm -rf "${src:?}"
}
publish_groovy() {
  java -version
  wrapper groovy-language-server \
    "exec java -jar '$GROOVY/groovy-language-server-all.jar' \"\$@\""
}

# HLS is built per compiler, so the payload is one GHC, cabal and HLS.
install_haskell() {
  local ghc cabal hls src
  need make=make gcc=gcc
  ghc="$(fetch https://downloads.haskell.org/~ghc/9.10.3/ghc-9.10.3-x86_64-ubuntu20_04-linux.tar.xz \
    b6200c32a56f26f5d2ff77c92481a47a53bb3d43cbc82b59a997aed2ad5fd937)"
  cabal="$(fetch https://downloads.haskell.org/~cabal/cabal-install-3.16.1.0/cabal-install-3.16.1.0-x86_64-linux-ubuntu24_04.tar.xz \
    f7284888f523ff0bb3d8bfc9e7b8c89ab3b95fe87792aefc06019801b9f6ef74)"
  hls="$(fetch https://github.com/haskell/haskell-language-server/releases/download/2.15.0.0/haskell-language-server-2.15.0.0-x86_64-linux-ubuntu2404.tar.xz \
    1aa483b5bfb5d199246fd84944dd2cce1cb72115411cdf1a9940e5ab688ebe5d)"
  src="$(mktemp -d)"
  tar -xJf "$ghc" -C "$src"
  (cd "$src"/ghc-9.10.3-* && ./configure --prefix="$HASKELL" && make install)
  tar -xJf "$hls" -C "$src"
  make -C "$src/haskell-language-server-2.15.0.0" PREFIX="$HASKELL" install
  tar -xJf "$cabal" -C "$HASKELL/bin" cabal
  rm -rf "${src:?}"
}
publish_haskell() {
  local name
  PATH="$HASKELL/bin:$PATH" haskell-language-server-9.10.3 --version
  for name in ghc ghc-pkg cabal; do ln -sf "$HASKELL/bin/$name" "$bin/$name"; done
  # The wrapper looks on PATH for the server built for the project's compiler.
  wrapper haskell-language-server-wrapper "export PATH='$HASKELL/bin':\"\$PATH\"" \
    "exec '$HASKELL/bin/haskell-language-server-wrapper' \"\$@\""
}

install_java() {
  local file
  file="$(fetch https://download.eclipse.org/jdtls/milestones/1.63.0/jdt-language-server-1.63.0-202610191322.tar.gz \
    b1f2abe0b3cccb462cf64fb4a5587c7d09df60cf8be7748b152cbd89d018bdc4)"
  mkdir -p "$JDTLS"
  tar -xzf "$file" -C "$JDTLS"
  chmod +x "$JDTLS/bin/jdtls"
}
publish_java() {
  # Its bundles need JavaSE 25, which is not the default JDK of either caller.
  "${JDTLS_JAVA_HOME:?JDTLS_JAVA_HOME names a JDK 25}/bin/java" -version
  wrapper jdtls "export JAVA_HOME='$JDTLS_JAVA_HOME'" \
    "exec '$JDTLS/bin/jdtls' \"\$@\""
}

install_lean() {
  local file
  file="$(fetch https://github.com/leanprover/lean4/releases/download/v4.37.1/lean-4.37.1-linux.zip \
    989267d989e6fa830df3106dc5fccddc97abf63e3ad9e19e697f47df62e5094c)"
  unzip -q -o "$file" -d "$extra"
}
publish_lean() {
  "$LEAN/bin/lake" --version
  ln -sf "$LEAN/bin/lake" "$bin/lake"
  ln -sf "$LEAN/bin/lean" "$bin/lean"
}

# nixd has no release file. The store path names the exact build, and Nix
# accepts it only with the signature of cache.nixos.org.
install_nix() {
  need nix-bin=nix-store
  # Without a daemon Nix would pick a private store under HOME, and the paths
  # in the binaries would not exist; `local` is /nix/store.
  NIX_REMOTE=local nix-store --realise "$NIXD"
}
publish_nix() {
  "$NIXD/bin/nixd" --version
  ln -sf "$NIXD/bin/nixd" "$bin/nixd"
}

# ocamllsp runs `dune ocaml-merlin` for a dune project and answers -32600 to
# every request without dune, so dune is installed and linked beside it.
# 1.22 and later need OCaml 5.3. The local switch keeps the compiler,
# ocamllsp and dune in one directory at a fixed path.
install_ocaml() {
  need opam=opam m4=m4 make=make gcc=gcc
  OPAMROOT="$(mktemp -d)"
  export OPAMROOT
  opam init --bare --disable-sandboxing -y
  opam repository set-url default https://opam.ocaml.org
  mkdir -p "$OCAML"
  opam switch create "$OCAML" ocaml-base-compiler.5.2.1 -y
  opam install --switch="$OCAML" -y ocaml-lsp-server.1.21.0 dune.3.25.0
  # The unpacked sources are 540 MB nothing needs.
  rm -rf "${OCAML:?}/_opam/.opam-switch/sources" "${OPAMROOT:?}"
}
publish_ocaml() {
  local sw="$OCAML/_opam/bin" name probe found built
  "$sw/ocamllsp" --version
  "$sw/dune" --version
  for name in ocamllsp dune ocamlc ocamlopt ocamldep; do
    ln -sf "$sw/$name" "$bin/$name"
  done
  # ocamllsp reads only what its own switch's compiler built, so ask dune
  # which compiler it takes from this PATH.
  probe="$(mktemp -d)"
  echo '(lang dune 3.0)' >"$probe/dune-project"
  echo '(rule (with-stdout-to v (echo %{ocaml_version})))' >"$probe/dune"
  found="$(PATH="$bin:$PATH" dune build --root "$probe" ./v && cat "$probe/_build/default/v")" || found=""
  rm -rf "${probe:?}"
  built="$("$sw/ocamlc" -version)"
  if [ "$found" != "$built" ]; then
    echo "::warning::ocamllsp was built for OCaml $built but dune finds OCaml ${found:-none}"
    return 1
  fi
}

install_omnisharp() {
  local file
  file="$(fetch https://github.com/OmniSharp/omnisharp-roslyn/releases/download/v2.0.0/omnisharp-linux-x64.tar.gz \
    0e756249cdc61950aabd50c9a74fb97d6aa77a05e4d76f26589caf96c639c013)"
  mkdir -p "$OMNISHARP"
  tar -xzf "$file" -C "$OMNISHARP"
  chmod +x "$OMNISHARP/OmniSharp"
}
publish_omnisharp() {
  # It has no version option, and `--version` starts a server that waits.
  "$OMNISHARP/OmniSharp" --help >/dev/null
  ln -sf "$OMNISHARP/OmniSharp" "$bin/OmniSharp"
}

install_shuck() {
  local file
  file="$(fetch https://github.com/ewhauser/shuck/releases/download/v0.2.13/shuck-cli-x86_64-unknown-linux-gnu.tar.xz \
    b181785d342bf263ca89e4f79d8edec2983de8d451f310e7823b23f3716f6383)"
  mkdir -p "$SHUCK"
  tar -xJf "$file" -C "$SHUCK" --strip-components=1
}
publish_shuck() {
  "$SHUCK/shuck" --version
  ln -sf "$SHUCK/shuck" "$bin/shuck"
}

# The digest was recorded from a file whose signature by the Swift 6.x release
# key verified on 2026-12-22.
install_swift() {
  local file
  file="$(fetch https://download.swift.org/swift-6.4.4-release/ubuntu2404/swift-6.4.4-RELEASE/swift-6.4.4-RELEASE-ubuntu24.04.tar.gz \
    d43c5cd756284117b617ffc7a2bfa262073c2777eb13c26ef5f2fc68b6e28ef6)"
  mkdir -p "$SWIFT"
  tar -xzf "$file" -C "$SWIFT" --strip-components=1
}
publish_swift() {
  "$SWIFT/usr/bin/swift" --version
  ln -sf "$SWIFT/usr/bin/swift" "$bin/swift"
  ln -sf "$SWIFT/usr/bin/sourcekit-lsp" "$bin/sourcekit-lsp"
}

# The bounded steps run in a child of this script, so `timeout` can stop them
# and `set -e` ends them at the first failing command.
if [ "${1:-}" = "--step" ]; then
  set -e
  "$2"
  exit 0
fi

# provision <id> <install bound> <marker> <payload> <link>...
provision() {
  local id="$1" budget="$2" marker="$3" payload="$4" name why="" rc=0
  local step="${id//-/_}"
  shift 4
  # Old links go first: whatever fails below leaves the server unavailable.
  for name in "$@"; do rm -f "${bin:?}/${name:?}"; done
  # A killed install leaves an executable marker, so only the record written
  # after the install says the payload is whole.
  local record="$extra/$id.complete"
  if [ ! -x "$marker" ] || [ "$(cat "$record" 2>/dev/null)" != "$marker" ]; then
    rm -f "$record"
    [ -z "$payload" ] || rm -rf "${payload:?}"
    timeout --kill-after=30s "$budget" bash "$0" --step "install_$step" || rc=$?
    if [ "$rc" -ne 0 ]; then
      why="install failed (exit $rc)"
      [ -z "$payload" ] || rm -rf "${payload:?}"
    elif [ ! -x "$marker" ]; then
      why="binary missing after the install"
    else
      echo "$marker" >"$record"
    fi
  fi
  if [ -z "$why" ]; then
    timeout --kill-after=15s 60s bash "$0" --step "publish_$step" || rc=$?
    if [ "$rc" -ne 0 ]; then
      why="link or version check failed (exit $rc)"
      for name in "$@"; do rm -f "${bin:?}/${name:?}"; done
    fi
  fi
  if [ -n "$why" ]; then
    echo "::warning::$id is not provisioned: $why"
    failed=1
  else
    echo "provisioned $id"
  fi
}

failed=0
mkdir -p "$bin" "$extra" || exit 1
for id in "$@"; do
  case "$id" in
    docker-official) provision "$id" 2m "$DOCKER/docker-language-server" "$DOCKER" docker-language-server ;;
    elixir) provision "$id" 4m "$ELIXIR/language_server.sh" "$ELIXIR" elixir-ls ;;
    groovy) provision "$id" 10m "$GROOVY/groovy-language-server-all.jar" "$GROOVY" groovy-language-server ;;
    haskell) provision "$id" 20m "$HASKELL/bin/cabal" "$HASKELL" ghc ghc-pkg cabal haskell-language-server-wrapper ;;
    java) provision "$id" 3m "$JDTLS/bin/jdtls" "$JDTLS" jdtls ;;
    lean) provision "$id" 5m "$LEAN/bin/lake" "$LEAN" lake lean ;;
    nix) provision "$id" 10m "$NIXD/bin/nixd" "" nixd ;;
    ocaml) provision "$id" 14m "$OCAML/_opam/bin/dune" "$OCAML" ocamllsp dune ocamlc ocamlopt ocamldep ;;
    omnisharp) provision "$id" 3m "$OMNISHARP/OmniSharp" "$OMNISHARP" OmniSharp ;;
    shuck) provision "$id" 2m "$SHUCK/shuck" "$SHUCK" shuck ;;
    swift) provision "$id" 15m "$SWIFT/usr/bin/sourcekit-lsp" "$SWIFT" swift sourcekit-lsp ;;
    *)
      echo "::warning::$id is not provisioned: no recipe (see --list)"
      failed=1
      ;;
  esac
done
exit "$failed"
