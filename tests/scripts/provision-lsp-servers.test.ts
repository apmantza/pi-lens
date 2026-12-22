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
	readFileSync,
	rmSync,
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

	it("links a payload that is already there and installs nothing", () => {
		executable(join(home, SHUCK), "echo shuck 0.2.13");
		const result = provision("shuck");
		expect(result.status, result.output).toBe(0);
		expect(result.output).toContain("shuck 0.2.13");
		expect(linked("shuck")).toBe(true);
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
		executable(join(home, SHUCK), "exit 7");
		const result = provision("shuck");
		expect(result.status).toBe(1);
		expect(result.warnings).toEqual([
			"::warning::shuck is not provisioned: link or version check failed (exit 7)",
		]);
		expect(linked("shuck")).toBe(false);
	});

	it("still provides the servers after one that failed", () => {
		executable(join(home, LAKE), "echo Lake 5");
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
		executable(join(home, LAKE), "echo Lake 5");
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
