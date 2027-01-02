#!/usr/bin/env bash
# The linters and formatters pi-lens does not install, for the nightly (#6475): the
# local image and `.github/workflows/tool-smoke.yml` both run this. Each goes
# under <dir>, and <dir>/bin must be on PATH. typos is the version lint.yml
# runs; phpstan is the version of the captured runner fixture.
#
#   provision-linters.sh <dir>
set -euo pipefail

dir="$(mkdir -p "$1/bin" && cd "$1" && pwd)"
script="$(realpath "$0")"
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

# vulture and govulncheck, for the whole-project rows: pi-lens does not install
# vulture, and its own govulncheck install is `@latest`.
echo 'vulture==2.16 --hash=sha256:6e0f1c312cef1c87856957e5c2ca9608834a7c794c2180477f30bf0e4cc58eee' >vulture.txt
python3 -m pip install --no-deps --require-hashes --target "$dir/vulture" -r vulture.txt
printf '#!/bin/sh\nPYTHONPATH="%s" exec python3 -m vulture "$@"\n' "$dir/vulture" >"$dir/bin/vulture"
chmod +x "$dir/bin/vulture"
GOPATH="$work/go" GOFLAGS=-modcacherw GOBIN="$dir/bin" \
  go install golang.org/x/vuln/cmd/govulncheck@v1.11.0

npm install --global --prefix "$dir" eslint@9 prisma@7 --no-audit --no-fund

# PSScriptAnalyzer 1.25.0 for the PowerShell linter and format rows. The
# PowerShell Gallery lists this release's PackageHash as SHA-512
# (5/tXMmLmBLqymRSuYpIdJLl8L4i1GbQSd7QD72zhY/FLfRs23HNEmmjlrlqNlQKJGxDCZBMf0YE63ym/ExwWYw==);
# the .nupkg is a zip, and its SHA-256 is recorded here too. Both are of the
# file as downloaded on 2027-01-02.
get PSScriptAnalyzer.1.25.0.nupkg 14e634c828eb98efb9f40b2918ba90f139ed5eccdf663a2a747736d996995d60 \
  https://www.powershellgallery.com/api/v2/package/PSScriptAnalyzer/1.25.0
printf '%s  %s\n' e7fb573262e604bab29914ae62921d24b97c2f88b519b41277b403ef6ce163f14b7d1b36dc73449a68e5ae5a8d9502891b10c264131fd1813adf29bf131c1663 \
  PSScriptAnalyzer.1.25.0.nupkg | sha512sum --check
mkdir -p "$dir/psmodules/PSScriptAnalyzer/1.25.0"
unzip -q PSScriptAnalyzer.1.25.0.nupkg -d "$dir/psmodules/PSScriptAnalyzer/1.25.0"

# The formatters pi-lens does not install, for the format rows (#6475).
get terraform.zip 33ac217458ba8b44ce2813553083bc132c9a07e41a79c2e3627977682d283093 \
  https://releases.hashicorp.com/terraform/1.14.0/terraform_1.14.0_linux_amd64.zip
unzip -q terraform.zip terraform -d "$dir/bin"
get ormolu.zip 367eb4969986504cf171f71f91e24ea5d7d9d97c41701e8e6eef9b642fd0d201 \
  https://github.com/tweag/ormolu/releases/download/0.9.0.0/ormolu-x86_64-linux.zip
unzip -q ormolu.zip ormolu -d "$dir/bin"
chmod +x "$dir/bin/ormolu"
echo 'clang-format==23.1.8 --hash=sha256:c19d177badee30701cdfc7d943102a806bf8455bd5061efda2082f68752ef843' >clang-format.txt
python3 -m pip install --no-deps --require-hashes --target "$dir/clang-format" -r clang-format.txt
ln -sf "$dir/clang-format/clang_format/data/bin/clang-format" "$dir/bin/clang-format"
# NuGet and RubyGems verify what they download; the version is the pin.
dotnet tool install csharpier --version 1.4.3 --tool-path "$dir/bin"
dotnet tool install fantomas --version 8.1.8 --tool-path "$dir/bin"
gem install standard --version 1.57.0 --install-dir "$dir/gems" --no-document
printf '#!/bin/sh\nGEM_PATH="%s:$(ruby -e "puts Gem.path.join(%%q(:))")" exec "%s/bin/standardrb" "$@"\n' \
  "$dir/gems" "$dir/gems" >"$dir/bin/standardrb"
chmod +x "$dir/bin/standardrb"
get nixfmt aa029247ab89c897e2f3948463967553f902f86e86e3402fa28cb29c4a44f745 \
  https://github.com/NixOS/nixfmt/releases/download/v1.5.0/nixfmt
install -m 755 nixfmt "$dir/bin/nixfmt"
get swiftformat.zip 948ceac1e546861725c884027d67af936ceeea0e28ef52d269893e625559ce32 \
  https://github.com/nicklockwood/SwiftFormat/releases/download/0.64.8/swiftformat_linux.zip
unzip -q swiftformat.zip
install -m 755 swiftformat_linux "$dir/bin/swiftformat"

# ocamlformat has no published binary and Ubuntu 24.04 no package: opam builds
# it with the system compiler (the `ocaml` and `opam` apt packages), about 80 s.
# opam names the package after the first `ocamlc` on PATH, and the GitHub job has
# the OCaml server's own 5.2.1 compiler there, so it sees the system's alone.
(
  export PATH=/usr/bin:/bin OPAMROOT="$work/opam"
  opam init --bare --disable-sandboxing --yes --no-setup
  opam switch create "$work/ocf" ocaml-system --yes
  opam install --switch="$work/ocf" --yes ocamlformat.0.28.1
)
install -m 755 "$work/ocf/_opam/bin/ocamlformat" "$dir/bin/ocamlformat"

# The test runners' rows (#6475): what they need so no row downloads anything.
printf '%s\n' "$dir" >"$dir/bin/nightly-tools-root"
gem install rspec --version 3.13.2 --install-dir "$dir/gems" --no-document
printf '#!/bin/sh\nPATH="%s/bin:$PATH" GEM_PATH="%s:$(ruby -e "puts Gem.path.join(%%q(:))")" exec "%s" "$@"\n' \
  "$dir/gems" "$dir/gems" "$(command -v bundle)" >"$dir/bin/bundle"
get phpunit.phar 9d488cd5e62b8eea20dd50ea1e2b65ff6e3837183922f152c7264407f82c368e \
  https://phar.phpunit.de/phpunit-11.5.58.phar
install -m 644 phpunit.phar "$dir/phpunit.phar"
printf '#!/bin/sh\nexec php "%s/phpunit.phar" "$@"\n' "$dir" >"$dir/bin/phpunit"

mkdir -p "$dir/jvm"
get junit-4.13.2.jar 8e495b634469d64fb8acfa3495a065cbacc8a0fff55ce1e31007be4c16dc57d3 \
  https://repo1.maven.org/maven2/junit/junit/4.13.2/junit-4.13.2.jar
get hamcrest-core-1.3.jar 66fdef91e9739348df7a096aa384a5685f4e875584cce89386a7a47251c4d8e9 \
  https://repo1.maven.org/maven2/org/hamcrest/hamcrest-core/1.3/hamcrest-core-1.3.jar
cp junit-4.13.2.jar hamcrest-core-1.3.jar "$dir/jvm/"
get gradle.zip b2e9488498a2495d12f499d55c9a16fc48b1961ef051d384e13276e333de9f9b \
  https://services.gradle.org/distributions/gradle-9.9.4-bin.zip
unzip -q gradle.zip -d "$dir"
printf '#!/bin/sh\nexec "%s/gradle-9.9.4/bin/gradle" "$@"\n' "$dir" >"$dir/bin/gradle"

# Maven and NuGet verify what they fetch for a project; its versions are the pin.
get maven.tar.gz 80ffca22aed9e8b9713a232f3394fd81d7f20322df75efdb2b047dbd3e3a23bb \
  https://repo1.maven.org/maven2/org/apache/maven/apache-maven/3.9.16/apache-maven-3.9.16-bin.tar.gz
tar -xzf maven.tar.gz -C "$dir"
printf '#!/bin/sh\nexec "%s/apache-maven-3.9.16/bin/mvn" -o -Dmaven.repo.local="%s/m2" "$@"\n' \
  "$dir" "$dir" >"$dir/bin/mvn"
chmod +x "$dir/bin/bundle" "$dir/bin/phpunit" "$dir/bin/gradle" "$dir/bin/mvn"

# One test run of each row's project fills the Maven and NuGet caches.
manifests="$(dirname "$script")/lib/test-runner-manifests"
mkdir -p "$work/warm-mvn/src/test/java" "$work/warm-net"
cp "$manifests/pom.xml" "$work/warm-mvn/"
cp "$manifests/CalcTest.java" "$work/warm-mvn/src/test/java/"
cp "$manifests/Calc.Tests.csproj" "$manifests/CalcTest.cs" "$work/warm-net/"
"$dir/apache-maven-3.9.16/bin/mvn" -q -B -f "$work/warm-mvn/pom.xml" \
  -Dmaven.repo.local="$dir/m2" test
NUGET_PACKAGES="$dir/nuget" dotnet restore "$work/warm-net"
