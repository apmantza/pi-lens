// flake-shape: real-process-spawn — the subject is a bash script; only a real shell shows that a failed download or install leaves a server without its links.
/**
 * The shared install recipe (#6498). A server that did not install must read as
 * unavailable: #6247 F2 linked the partial payload of a failed install, and the
 * nightly then judged a broken server.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = resolve(
	import.meta.dirname,
	"../../scripts/provision-lsp-servers.sh",
);
const SHUCK = "tools/extra-lsps/shuck-v0.2.13/shuck";
const OCAML = "tools/extra-lsps/ocaml-5.2.1/_opam/bin";
const LAKE = "tools/extra-lsps/lean-4.37.1-linux/bin/lake";
const ELIXIR = "tools/extra-lsps/elixir-ls-v0.31.1";
const IDS =
	process.platform === "linux"
		? spawnSync("bash", [SCRIPT, "--list"], { encoding: "utf8" })
				.stdout.trim()
				.split("\n")
		: [];

// What a recipe may run besides bash. A fetcher that is not here (wget, a
// Python one-liner's interpreter, ...) is "command not found" in the sweep.
const TOOLS = [
	"bash",
	"cat",
	"chmod",
	"cp",
	"env",
	"install",
	"ln",
	"mkdir",
	"mktemp",
	"mv",
	"rm",
	"sh",
	"sha256sum",
	"tail",
	"timeout",
];

// The only downloads the sweep does not require a pinned digest for, each with
// what checks the content instead. A new one fails until it is named here.
const OTHER_FETCHERS: Record<string, string[]> = {
	// The fetched commit id is pinned in the recipe; git checks the content.
	groovy: ["git"],
	// cache.nixos.org signs the store path.
	nix: ["nix-store"],
	// opam checks each package against its repository's checksums.
	ocaml: ["opam"],
};

/**
 * Stand-ins that let every recipe run to its end with no network. Each archive
 * tool writes every file any payload needs into its destination, so a download
 * that nothing verified still ends as a linked server.
 */
const STUBS: Record<string, string> = {
	curl: `out=""; prev=""
for a; do [ "$prev" = --output ] && out=$a; prev=$a; done
if [ -n "$out" ]; then printf '#!/bin/sh\\nexit 0\\n' >"$out"; echo "$out" >>"$PI_LENS_HOME/../curl.log"
else echo "no --output: $*" >>"$PI_LENS_HOME/../curl.log"; fi`,
	unpack: `dest=$PWD; prev=""
for a; do case $prev in -C | -d) dest=$a ;; esac; prev=$a; done
for f in language_server.sh launch.sh VERSION quiet_install.exs OmniSharp shuck cabal \
  bin/jdtls usr/bin/swift usr/bin/sourcekit-lsp ghc-9.10.3-x/configure \
  haskell-language-server-2.15.0.0/Makefile gradle-9.1.0/bin/gradle \
  lean-4.37.1-linux/bin/lake lean-4.37.1-linux/bin/lean; do
  case $f in */*) mkdir -p "$dest/\${f%/*}" ;; *) mkdir -p "$dest" ;; esac
  printf '#!/bin/sh\\nexit 0\\n' >"$dest/$f"
  chmod +x "$dest/$f"
done
printf '%s\\n' '#!/bin/sh' 'while [ "$1" != --project-dir ]; do shift; done' \
  'mkdir -p "$2/build/libs"; echo jar >"$2/build/libs/repo-all.jar"' >"$dest/gradle-9.1.0/bin/gradle"`,
	make: `for a; do case $a in PREFIX=*)
  mkdir -p "\${a#PREFIX=}/bin"
  for f in haskell-language-server-wrapper haskell-language-server-9.10.3 ghc ghc-pkg; do
    printf '#!/bin/sh\\nexit 0\\n' >"\${a#PREFIX=}/bin/$f"; chmod +x "\${a#PREFIX=}/bin/$f"
  done ;; esac; done`,
	git: `echo git >>"$PI_LENS_HOME/../fetchers.log"
[ "$1" != init ] || mkdir -p "$3"`,
	"nix-store": `echo nix-store >>"$PI_LENS_HOME/../fetchers.log"`,
	opam: `echo opam >>"$PI_LENS_HOME/../fetchers.log"
[ "$1 $2" = "switch create" ] || exit 0
mkdir -p "$3/_opam/bin"
for f in ocamllsp ocamlc ocamlopt ocamldep; do
  printf '#!/bin/sh\\necho 5.2.1\\n' >"$3/_opam/bin/$f"; chmod +x "$3/_opam/bin/$f"
done
printf '%s\\n' '#!/bin/sh' '[ "$1" = build ] || exit 0' \
  'mkdir -p "$3/_build/default"; echo 5.2.1 >"$3/_build/default/v"' >"$3/_opam/bin/dune"
chmod +x "$3/_opam/bin/dune"`,
	// A download through sudo is a fetcher too; apt's packages are signed.
	sudo: `[ "$1" = apt-get ] || echo "sudo $*" >>"$PI_LENS_HOME/../fetchers.log"`,
	elixir: "echo Elixir 1.18",
	java: "exit 0",
};

// lane: ubuntu-24.04 Unit tests; the recipe installs Linux x64 servers with GNU tools.
describe.skipIf(process.platform !== "linux")("provision-lsp-servers", () => {
	let root = "";
	let home = "";
	let stubs = "";
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pi-lens-provision-"));
		home = join(root, "home");
		stubs = join(root, "stubs");
		// No case may reach the network: curl leaves a file with the wrong bytes.
		executable(
			join(stubs, "curl"),
			'for last; do :; done\nwhile [ "$1" != --output ]; do shift; done\necho tampered >"$2"',
		);
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	function executable(file: string, body: string) {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	}
	function provision(...ids: string[]) {
		const result = spawnSync("bash", [SCRIPT, ...ids], {
			encoding: "utf8",
			env: {
				PATH: [stubs, "/usr/bin", "/bin"].join(delimiter),
				HOME: root,
				TMPDIR: root,
				PI_LENS_HOME: home,
			},
		});
		return {
			status: result.status,
			output: `${result.stdout}${result.stderr}`,
			warnings: result.stdout
				.split("\n")
				.filter((line) => line.startsWith("::warning::")),
		};
	}
	const linked = (name: string) => existsSync(join(home, "bin", name));
	/** A payload an earlier run installed to its end. */
	function installed(marker: string, body: string, id: string) {
		executable(join(home, marker), body);
		writeFileSync(
			join(home, "tools/extra-lsps", `${id}.complete`),
			`${join(home, marker)}\n`,
		);
	}

	it("links a payload that is already there and installs nothing", () => {
		installed(SHUCK, "echo shuck 0.2.13", "shuck");
		const result = provision("shuck");
		expect(result.status, result.output).toBe(0);
		expect(result.output).toContain("shuck 0.2.13");
		expect(linked("shuck")).toBe(true);
	});

	// Recurrence: #6501 review. A run killed during an install left an
	// executable marker, and the next run linked the partial payload.
	it("reinstalls a payload whose install never completed", () => {
		executable(join(home, SHUCK), "echo partial");
		const result = provision("shuck");
		expect(result.warnings).toEqual([
			"::warning::shuck is not provisioned: install failed (exit 1)",
		]);
		expect(existsSync(join(home, SHUCK))).toBe(false);
		expect(linked("shuck")).toBe(false);
	});

	it("installs once and then reuses what completed", () => {
		executable(join(stubs, "sha256sum"), "exit 0");
		executable(
			join(stubs, "tar"),
			`echo install >>"$TMPDIR/installs"
mkdir -p "$PI_LENS_HOME/${dirname(SHUCK)}"
printf '#!/bin/sh\\n' >"$PI_LENS_HOME/${SHUCK}"
chmod +x "$PI_LENS_HOME/${SHUCK}"`,
		);
		expect(provision("shuck").status).toBe(0);
		expect(provision("shuck").status).toBe(0);
		expect(readFileSync(join(root, "installs"), "utf8")).toBe("install\n");
	});

	it("refuses a download with another digest and drops the old link", () => {
		executable(join(home, "bin/shuck"), "echo stale");
		const result = provision("shuck");
		expect(result.status).toBe(1);
		expect(result.warnings).toEqual([
			"::warning::shuck is not provisioned: install failed (exit 1)",
		]);
		expect(linked("shuck")).toBe(false);
		expect(existsSync(join(home, dirname(SHUCK)))).toBe(false);
	});

	it("keeps no payload of an install that failed half way", () => {
		// The download is good, tar writes the binary and then fails.
		executable(join(stubs, "sha256sum"), "exit 0");
		executable(
			join(stubs, "tar"),
			`mkdir -p "$PI_LENS_HOME/${dirname(SHUCK)}"
printf '#!/bin/sh\\n' >"$PI_LENS_HOME/${SHUCK}"
chmod +x "$PI_LENS_HOME/${SHUCK}"
exit 9`,
		);
		const result = provision("shuck");
		expect(result.status).toBe(1);
		expect(result.warnings).toEqual([
			"::warning::shuck is not provisioned: install failed (exit 9)",
		]);
		expect(linked("shuck")).toBe(false);
		expect(existsSync(join(home, SHUCK))).toBe(false);
	});

	it("links nothing for a payload whose version check fails", () => {
		installed(SHUCK, "exit 7", "shuck");
		const result = provision("shuck");
		expect(result.status).toBe(1);
		expect(result.warnings).toEqual([
			"::warning::shuck is not provisioned: link or version check failed (exit 7)",
		]);
		expect(linked("shuck")).toBe(false);
	});

	it("still provides the servers after one that failed", () => {
		installed(LAKE, "echo Lake 5", "lean");
		const result = provision("shuck", "nope", "lean");
		expect(result.status).toBe(1);
		expect(result.warnings).toEqual([
			"::warning::shuck is not provisioned: install failed (exit 1)",
			"::warning::nope is not provisioned: no recipe (see --list)",
		]);
		expect(linked("lake")).toBe(true);
	});

	it("ends an install that hangs at its bound", () => {
		// The stub answers for `timeout`, so the case does not wait two minutes.
		executable(
			join(stubs, "timeout"),
			'shift\n[ "$1" = 2m ] && exit 124\nshift\nexec "$@"',
		);
		const result = provision("shuck");
		expect(result.status).toBe(1);
		expect(result.warnings).toEqual([
			"::warning::shuck is not provisioned: install failed (exit 124)",
		]);
	});

	it("withdraws the first link when the second one fails", () => {
		installed(LAKE, "echo Lake 5", "lean");
		executable(
			join(stubs, "ln"),
			'for last; do :; done\n[ "$last" = "$PI_LENS_HOME/bin/lean" ] && exit 9\nexec /usr/bin/ln "$@"',
		);
		const result = provision("lean");
		expect(result.status).toBe(1);
		expect(result.warnings).toEqual([
			"::warning::lean is not provisioned: link or version check failed (exit 9)",
		]);
		expect(linked("lake")).toBe(false);
	});

	// Recurrence (#6475, run 51105596274): dune took apt's compiler while
	// ocamllsp came from the 5.2.1 switch, and nothing compared them.
	it.each([
		["another compiler", "printf 4.14.1", "4.14.1"],
		["no compiler", "exit 1", "none"],
		["its own compiler", "ocamlc -version", ""],
	])("ocaml: dune finds %s", (_name, probe, found) => {
		const names = ["ocamllsp", "dune", "ocamlc", "ocamlopt", "ocamldep"];
		for (const name of names) executable(join(home, OCAML, name), "echo 5.2.1");
		installed(`${OCAML}/dune`, "exit 0", "ocaml");
		executable(
			join(home, OCAML, "dune"),
			`[ "$1" = build ] || exit 0
mkdir -p "$3/_build/default"
{ ${probe}; } >"$3/_build/default/v"`,
		);
		const result = provision("ocaml");
		expect(result.status, result.output).toBe(found ? 1 : 0);
		if (found)
			expect(result.warnings).toContain(
				`::warning::ocamllsp was built for OCaml 5.2.1 but dune finds OCaml ${found}`,
			);
		for (const name of names) expect(linked(name)).toBe(!found);
	});

	it("reuses a verified download", () => {
		// `fetch` names the file by its digest and checks it again before use.
		const url = /https:\/\/github\.com\/docker\/docker-language-server\S+/.exec(
			readFileSync(SCRIPT, "utf8"),
		)?.[0];
		expect(url).toBeDefined();
		const body = "#!/bin/sh\necho docker-language-server 0.20.1\n";
		const digest = createHash("sha256").update(body).digest("hex");
		const copy = join(root, "recipe.sh");
		writeFileSync(
			copy,
			readFileSync(SCRIPT, "utf8").replace(
				/01907aa5b0eae11e44cffea0a993d08aa155542a9af570295dd1dff39e67692a/,
				digest,
			),
		);
		const cached = join(
			home,
			"tools/extra-lsps/downloads",
			`${digest}-docker-language-server-linux-amd64-v0.20.1`,
		);
		mkdirSync(dirname(cached), { recursive: true });
		writeFileSync(cached, body);
		const result = spawnSync("bash", [copy, "docker-official"], {
			encoding: "utf8",
			env: {
				PATH: [stubs, "/usr/bin", "/bin"].join(delimiter),
				PI_LENS_HOME: home,
			},
		});
		expect(result.status, result.stderr).toBe(0);
		expect(linked("docker-language-server")).toBe(true);
	});

	// Recurrence: #6501 review F1. The downloads left the workflow, where the
	// fetch-verified census covered them, and an unverified `curl` in a recipe
	// kept every test green.
	describe.each(IDS)("%s downloads nothing it does not verify", (id) => {
		function sweep(digests: "real" | "accepted") {
			const toolbox = join(root, "toolbox");
			mkdirSync(toolbox, { recursive: true });
			for (const tool of TOOLS)
				symlinkSync(join("/usr/bin", tool), join(toolbox, tool));
			for (const [name, body] of Object.entries(STUBS))
				if (name !== "unpack") executable(join(stubs, name), body);
			for (const name of ["tar", "unzip"])
				executable(join(stubs, name), STUBS.unpack);
			if (digests === "accepted")
				executable(
					join(stubs, "sha256sum"),
					'cat >>"$PI_LENS_HOME/../checked"',
				);
			executable(join(root, "jdk/bin/java"), "exit 0");
			const result = spawnSync("/usr/bin/bash", [SCRIPT, id], {
				encoding: "utf8",
				env: {
					PATH: [stubs, toolbox].join(delimiter),
					HOME: root,
					TMPDIR: root,
					PI_LENS_HOME: home,
					JDTLS_JAVA_HOME: join(root, "jdk"),
				},
			});
			const lines = (name: string) =>
				existsSync(join(root, name))
					? readFileSync(join(root, name), "utf8").split("\n").filter(Boolean)
					: [];
			return {
				output: `${result.stdout}${result.stderr}`,
				warnings: result.stdout
					.split("\n")
					.filter((line) => line.startsWith("::warning::")),
				links: existsSync(join(home, "bin"))
					? readdirSync(join(home, "bin"))
					: [result.stderr],
				downloads: lines("curl.log"),
				checked: lines("checked"),
				fetchers: [...new Set(lines("fetchers.log"))],
			};
		}

		it("links nothing when a download has the wrong bytes", () => {
			const run = sweep("real");
			// ocaml and nix fetch only through their own package managers; every
			// other recipe must have tried a download for this to mean anything.
			expect(run.downloads.length > 0, run.output).toBe(
				id !== "ocaml" && id !== "nix",
			);
			if (run.downloads.length > 0) expect(run.links, run.output).toEqual([]);
		});

		it("checks a digest for every file it downloads", () => {
			const run = sweep("accepted");
			// The recipe ran to its end, so no later download went unseen. nixd's
			// store path cannot exist here, so its link step does not run.
			expect(
				run.warnings.filter(
					(line) =>
						line !==
						"::warning::nix is not provisioned: binary missing after the install",
				),
				run.output,
			).toEqual([]);
			for (const file of run.downloads)
				expect(
					run.checked.some((line) => line.endsWith(`  ${file}`)),
					`no digest check of ${file}`,
				).toBe(true);
			expect(run.fetchers).toEqual(OTHER_FETCHERS[id] ?? []);
		});
	});

	// Recurrence: #6501 review F4, a bound and an export the move left untested.
	it("ends a link step that hangs at its bound", () => {
		installed(SHUCK, "echo shuck 0.2.13", "shuck");
		executable(
			join(stubs, "timeout"),
			'shift\n[ "$1" = 60s ] && exit 124\nshift\nexec "$@"',
		);
		const result = provision("shuck");
		expect(result.status).toBe(1);
		expect(result.warnings).toEqual([
			"::warning::shuck is not provisioned: link or version check failed (exit 124)",
		]);
		expect(linked("shuck")).toBe(false);
	});

	it("points the elixir-ls launcher at the dependencies it pre-built", () => {
		installed(
			`${ELIXIR}/language_server.sh`,
			'echo "deps=$MIX_INSTALL_DIR"',
			"elixir",
		);
		writeFileSync(join(home, ELIXIR, "VERSION"), "0.31.1\n");
		executable(join(stubs, "elixir"), "echo Elixir 1.18");
		const result = provision("elixir");
		expect(result.status, result.output).toBe(0);
		const launched = spawnSync(join(home, "bin/elixir-ls"), {
			encoding: "utf8",
			env: { PATH: "/usr/bin:/bin" },
		});
		expect(launched.stdout.trim()).toBe(
			`deps=${join(home, ELIXIR, "mix-installs")}`,
		);
	});

	// The launcher runs quiet_install.exs with MIX_ENV=prod. Provisioning in dev
	// built a separate cache, so the first real start recompiled 577 files.
	it("provisions elixir into the prod mix cache its launcher starts from", () => {
		executable(join(stubs, "sha256sum"), "exit 0");
		executable(join(stubs, "unzip"), STUBS.unpack);
		executable(
			join(stubs, "elixir"),
			`if [ "$1" = --version ]; then
  echo Elixir 1.18
  echo "Erlang/OTP 27"
else
  printf '%s\n%s\n' "$MIX_ENV" "$MIX_INSTALL_DIR" >"$PI_LENS_HOME/../mix-env"
fi`,
		);
		const result = provision("elixir");
		expect(result.status, result.output).toBe(0);
		const [env, dir] = readFileSync(join(root, "mix-env"), "utf8")
			.trim()
			.split("\n");
		expect(env).toBe("prod");
		expect(dir).toBe(join(home, ELIXIR, "mix-installs"));
	});

	it("knows a recipe for every id it lists", () => {
		const listed = spawnSync("bash", [SCRIPT, "--list"], { encoding: "utf8" });
		expect(listed.status).toBe(0);
		const source = readFileSync(SCRIPT, "utf8");
		const ids = listed.stdout.trim().split("\n");
		expect(ids.length).toBeGreaterThan(5);
		for (const id of ids) {
			expect(source).toContain(`\n    ${id}) provision "$id"`);
			expect(source).toContain(`\ninstall_${id.replaceAll("-", "_")}() {`);
			expect(source).toContain(`\npublish_${id.replaceAll("-", "_")}() {`);
		}
	});
});
