// flake-shape: real-process-spawn — the subject is the provisioning step's own bash run block executed under GitHub's default bash -e shell with stubbed server binaries; only the real shell shows whether a failing version probe ends the step or degrades to a warning.
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";

const ROOT = resolve(import.meta.dirname, "../..");
const WORKFLOW = resolve(ROOT, ".github/workflows/tool-smoke.yml");
const OCAML_LINKS = [
	"dune",
	"ocamlc",
	"ocamldep",
	"ocamllsp",
	"ocamlopt",
] as const;
const LINK_NAMES = [
	...OCAML_LINKS,
	"elixir-ls",
	"lake",
	"lean",
	"shuck",
].sort();
const OCAML_BIN = join("ocaml-5.2.1", "_opam", "bin");
const PAYLOAD_DIRS = [
	"elixir-ls-v0.31.1",
	"lean-4.37.1-linux",
	"ocaml-5.2.1",
	"shuck-v0.2.13",
] as const;

function loadWorkflow(): any {
	return yaml.load(readFileSync(WORKFLOW, "utf8"));
}
function extraStep(): any {
	const steps = loadWorkflow().jobs["tool-smoke"].steps as any[];
	const step = steps.find((s) =>
		String(s.name ?? "").startsWith("Provision extra LSP servers"),
	);
	expect(step).toBeDefined();
	return step;
}
function helperStep(tool: string): any {
	const steps = loadWorkflow().jobs["tool-smoke"].steps as any[];
	const step = steps.find(
		(s) =>
			s.uses === "./.github/actions/fetch-verified" && s.with?.tool === tool,
	);
	expect(step).toBeDefined();
	return step;
}

function namedStep(name: string): any {
	const steps = loadWorkflow().jobs["tool-smoke"].steps as any[];
	const step = steps.find((s) => s.name === name);
	expect(step, `workflow step ${name}`).toBeDefined();
	return step;
}

function writeExecutable(file: string, body: string): void {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, body, { mode: 0o755 });
	chmodSync(file, 0o755);
}

type StubOptions = {
	sudo?: "ok" | "fail";
	elixir?: "ok" | "exit5" | "exit7";
	unzip?: "ok" | "fail";
	tar?: "ok" | "fail";
	hangBudget?: string;
	lnFailFor?: string;
};

type RunContext = {
	root: string;
	home: string;
	bin: string;
	extra: string;
	runnerTemp: string;
	stubDir: string;
	makeExecutable: (path: string, body: string) => void;
};

function installStubs(stubDir: string, options: StubOptions): void {
	writeExecutable(
		join(stubDir, "sudo"),
		options.sudo === "ok" ? "#!/bin/sh\nexit 0\n" : "#!/bin/sh\nexit 1\n",
	);
	const elixirExit =
		options.elixir === "exit7" ? 7 : options.elixir === "exit5" ? 5 : 0;
	writeExecutable(
		join(stubDir, "elixir"),
		elixirExit === 0
			? "#!/bin/sh\necho 'Elixir 1.18.4'\nexit 0\n"
			: `#!/bin/sh\nexit ${elixirExit}\n`,
	);
	writeExecutable(
		join(stubDir, "unzip"),
		options.unzip === "ok" ? "#!/bin/sh\nexit 0\n" : "#!/bin/sh\nexit 1\n",
	);
	writeExecutable(
		join(stubDir, "tar"),
		options.tar === "ok" ? "#!/bin/sh\nexit 0\n" : "#!/bin/sh\nexit 1\n",
	);
	// Default timeout stub: discard the workflow's options and duration, run
	// the wrapped command with its own errexit and status, and resolve no
	// host-specific path (F3). A hangBudget row exits 124 for that duration.
	const timeoutScript = [
		"#!/bin/sh",
		'while [ "$#" -gt 0 ]; do',
		'  case "$1" in',
		"    --*) shift ;;",
		"    -*) shift ;;",
		"    *) break ;;",
		"  esac",
		"done",
		'duration="$1"',
		"shift",
		...(options.hangBudget
			? [`if [ "$duration" = "${options.hangBudget}" ]; then exit 124; fi`]
			: []),
		'exec "$@"',
		"",
	].join("\n");
	writeExecutable(join(stubDir, "timeout"), timeoutScript);
	if (options.lnFailFor) {
		writeExecutable(
			join(stubDir, "ln"),
			[
				"#!/bin/sh",
				'for last in "$@"; do :; done',
				`if [ "\${last##*/}" = "${options.lnFailFor}" ]; then exit 9; fi`,
				'command -p ln "$@"',
				"",
			].join("\n"),
		);
	}
}

function runBashScript(
	script: string,
	env: Record<string, string>,
): { status: number | null; stdout: string; stderr: string } {
	const result = spawnSync("bash", ["-e", "-c", script], {
		env,
		encoding: "utf8",
	});
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
	};
}

function runProvision(
	options: StubOptions,
	setup?: (context: RunContext) => void,
): {
	status: number | null;
	stdout: string;
	stderr: string;
	warnings: string[];
	binFiles: string[];
	extraDirs: string[];
	binPath: string;
	githubPath: string;
	githubEnv: string;
} {
	const root = mkdtempSync(join(tmpdir(), "pi-lens-extra-lsp-"));
	try {
		const home = join(root, "lens-home");
		const bin = join(home, "bin");
		const extra = join(home, "tools", "extra-lsps");
		const runnerTemp = join(root, "runner-temp");
		const stubDir = join(root, "stubs");
		const githubPath = join(root, "github-path");
		const githubEnv = join(root, "github-env");
		mkdirSync(runnerTemp, { recursive: true });
		mkdirSync(stubDir, { recursive: true });
		installStubs(stubDir, options);
		setup?.({
			root,
			home,
			bin,
			extra,
			runnerTemp,
			stubDir,
			makeExecutable: writeExecutable,
		});
		const script = String(extraStep().run);
		const result = runBashScript(script, {
			PATH: [stubDir, "/usr/bin", "/bin"].join(delimiter),
			HOME: root,
			TMPDIR: root,
			PI_LENS_HOME: home,
			RUNNER_TEMP: runnerTemp,
			GITHUB_PATH: githubPath,
			GITHUB_ENV: githubEnv,
		});
		const stdout = result.stdout;
		const stderr = result.stderr;
		return {
			status: result.status,
			stdout,
			stderr,
			warnings: stdout
				.split("\n")
				.filter((line) => line.startsWith("::warning::")),
			binFiles: LINK_NAMES.filter((name) => existsSync(join(bin, name))),
			extraDirs: PAYLOAD_DIRS.filter((name) => existsSync(join(extra, name))),
			binPath: bin,
			githubPath: existsSync(githubPath)
				? readFileSync(githubPath, "utf8")
				: "",
			githubEnv: existsSync(githubEnv) ? readFileSync(githubEnv, "utf8") : "",
		};
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

/**
 * The cached local switch. The dune stub does what real dune does for the
 * publish probe: it takes `ocamlc` from PATH and writes its version.
 */
function seedOcamlSwitch(context: RunContext): void {
	const stubs: Record<(typeof OCAML_LINKS)[number], string> = {
		ocamllsp: "echo 'ocaml-lsp-server 1.21.0'",
		dune: [
			'if [ "$1" = build ]; then',
			'  mkdir -p "$3/_build/default"',
			'  v="$(ocamlc -version)" || exit 1',
			'  printf %s "$v" > "$3/_build/default/v"',
			"  exit 0",
			"fi",
			"echo 'dune 3.25.0'",
		].join("\n"),
		ocamlc: "echo 5.2.1",
		ocamlopt: "exit 0",
		ocamldep: "exit 0",
	};
	for (const name of OCAML_LINKS) {
		context.makeExecutable(
			join(context.extra, OCAML_BIN, name),
			`#!/bin/sh\n${stubs[name]}\n`,
		);
	}
}

function seedServers(context: RunContext): void {
	const elixirDir = join(context.extra, "elixir-ls-v0.31.1");
	context.makeExecutable(
		join(elixirDir, "language_server.sh"),
		"#!/bin/sh\nexit 0\n",
	);
	writeFileSync(join(elixirDir, "VERSION"), "0.31.1\n");
	context.makeExecutable(
		join(context.extra, "lean-4.37.1-linux", "bin", "lake"),
		"#!/bin/sh\necho 'Lean (version 4.37.1)'\nexit 0\n",
	);
	context.makeExecutable(
		join(context.extra, "lean-4.37.1-linux", "bin", "lean"),
		"#!/bin/sh\nexit 0\n",
	);
	seedOcamlSwitch(context);
	context.makeExecutable(
		join(context.extra, "shuck-v0.2.13", "shuck"),
		"#!/bin/sh\necho 'shuck 0.2.13'\nexit 0\n",
	);
}

/**
 * Leave the partial payload each failed installer can produce before it exits
 * non-zero (the F2 state): an executable binary that an unguarded publish gate
 * would link even though the install warning says the server is unavailable.
 */
function seedPartialInstall(key: string, context: RunContext): void {
	if (key === "elixir") {
		const dir = join(context.extra, "elixir-ls-v0.31.1");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "language_server.sh"), "#!/bin/sh\nexit 0\n");
		writeFileSync(join(dir, "launch.sh"), "#!/bin/sh\nexit 0\n");
		writeFileSync(join(dir, "VERSION"), "0.31.1\n");
		return;
	}
	if (key === "lean") {
		context.makeExecutable(
			join(context.stubDir, "unzip"),
			[
				"#!/bin/sh",
				"for last; do :; done",
				'mkdir -p "$last/lean-4.37.1-linux/bin"',
				`printf '#!/bin/sh\\nexit 0\\n' > "$last/lean-4.37.1-linux/bin/lake"`,
				'chmod +x "$last/lean-4.37.1-linux/bin/lake"',
				"exit 1",
				"",
			].join("\n"),
		);
		return;
	}
	if (key === "shuck") {
		context.makeExecutable(
			join(context.stubDir, "tar"),
			[
				"#!/bin/sh",
				'dest=""',
				'while [ "$#" -gt 0 ]; do',
				'  if [ "$1" = "-C" ]; then dest="$2"; shift 2; continue; fi',
				"  shift",
				"done",
				`printf '#!/bin/sh\\nexit 0\\n' > "$dest/shuck"`,
				'chmod +x "$dest/shuck"',
				"exit 1",
				"",
			].join("\n"),
		);
	}
}

const SERVERS = [
	{
		key: "elixir",
		warning: "elixir-ls",
		bins: ["elixir-ls"],
		remaining: [...OCAML_LINKS, "lake", "lean", "shuck"],
		lnTarget: "elixir-ls",
		failVersion: undefined,
		options: { elixir: "exit7" } as StubOptions,
		failureOptions: { unzip: "ok", elixir: "exit5" } as StubOptions,
		payload: "elixir-ls-v0.31.1",
		installBudget: "4m",
	},
	{
		key: "lean",
		warning: "Lean",
		bins: ["lake", "lean"],
		remaining: [...OCAML_LINKS, "elixir-ls", "shuck"],
		lnTarget: "lake",
		failVersion: join("lean-4.37.1-linux", "bin", "lake") as string | undefined,
		options: {} as StubOptions,
		failureOptions: {} as StubOptions,
		payload: "lean-4.37.1-linux",
		installBudget: "1m",
	},
	{
		key: "ocamllsp",
		warning: "ocaml-lsp-server",
		bins: OCAML_LINKS,
		remaining: ["elixir-ls", "lake", "lean", "shuck"],
		lnTarget: "ocamllsp",
		failVersion: join(OCAML_BIN, "ocamllsp") as string | undefined,
		options: {} as StubOptions,
		failureOptions: { sudo: "fail" } as StubOptions,
		payload: "ocaml-5.2.1",
		installBudget: "14m",
	},
	{
		key: "shuck",
		warning: "shuck",
		bins: ["shuck"],
		remaining: [...OCAML_LINKS, "elixir-ls", "lake", "lean"],
		lnTarget: "shuck",
		failVersion: join("shuck-v0.2.13", "shuck") as string | undefined,
		options: {} as StubOptions,
		failureOptions: {} as StubOptions,
		payload: "shuck-v0.2.13",
		installBudget: "1m",
	},
] as const;

describe("tool-smoke extra LSP provisioning (#6247 r2)", () => {
	it("bounds the provisioning step and keeps the job bound above it", () => {
		const step = extraStep();
		const job = loadWorkflow().jobs["tool-smoke"];
		expect(typeof step["timeout-minutes"]).toBe("number");
		expect(step["timeout-minutes"]).toBeGreaterThanOrEqual(15);
		expect(job["timeout-minutes"]).toBeGreaterThanOrEqual(
			step["timeout-minutes"] + 110,
		);
	});

	it("bounds every install and publish inside the provisioning step", () => {
		const step = extraStep();
		const run = String(step.run);
		expect(run).toContain('timeout --kill-after=30s "$budget" "${install[@]}"');
		expect(run).toMatch(/timeout --kill-after=15s 30s "\$\{publish\[@\]\}"/);
		const budgets = [
			...run.matchAll(/^provision_server "[^"]+" (\d+)m /gm),
		].map((match) => Number(match[1]));
		expect(budgets, "one install budget per server").toHaveLength(4);
		const worstMinutes =
			budgets.reduce((total, minutes) => total + minutes, 0) +
			SERVERS.length * ((30 + 15) / 60);
		expect(worstMinutes).toBeLessThan(step["timeout-minutes"]);
	});

	it("routes every server through one provisioning function with one warning per failure", () => {
		const run = String(extraStep().run);
		expect(run.match(/^provision_server\(\) \{$/gm)).toHaveLength(1);
		const routed = [...run.matchAll(/^provision_server "([^"]+)"/gm)].map(
			(match) => match[1],
		);
		expect(routed).toEqual([
			"elixir-ls v0.31.1",
			"Lean v4.37.1",
			"ocaml-lsp-server 1.21.0",
			"shuck v0.2.13",
		]);
		expect(
			run.match(/::warning::\$\{label\} install failed \(exit \$rc\)/g),
		).toHaveLength(1);
		expect(
			run.match(/::warning::\$\{label\} binary missing after unpack/g),
		).toHaveLength(1);
		expect(
			run.match(
				/::warning::\$\{label\} link or version check failed \(exit \$rc\); leaving it unavailable/g,
			),
		).toHaveLength(1);
		expect(
			run.match(/timeout --kill-after=30s "\$budget" "\$\{install\[@\]\}"/g),
		).toHaveLength(1);
		expect(
			run.match(/timeout --kill-after=15s 30s "\$\{publish\[@\]\}"/g),
		).toHaveLength(1);
	});

	it("test stubs resolve host tools from PATH instead of /usr/bin", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lens-extra-lsp-stubs-"));
		try {
			installStubs(dir, { hangBudget: "1m", lnFailFor: "lake" });
			for (const name of ["timeout", "ln"]) {
				expect(
					readFileSync(join(dir, name), "utf8"),
					`${name} stub must not hardcode /usr/bin`,
				).not.toMatch(/\/usr\/bin\//);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("provisions dune beside ocamllsp and gates the ocaml row on dune on PATH (#6247 S7)", () => {
		const run = String(extraStep().run);
		expect(run).toContain("dune.3.25.0");
		expect(run).toContain('"$sw/dune" --version');
		expect(run).toMatch(
			/provision_server "ocaml-lsp-server 1\.21\.0" 14m \\\n\s+"\$extra\/ocaml-5\.2\.1\/_opam\/bin\/dune" \\\n\s+"\$extra\/ocaml-5\.2\.1" ocamllsp dune ocamlc ocamlopt ocamldep ---/,
		);
		const precondition = namedStep("Verify ocaml-lsp dune on PATH");
		const script = String(precondition.run);
		expect(script).toContain("command -v dune");
		expect(script).toContain("::warning::");
		expect(script).not.toContain("::error::");
		expect(script).not.toContain("exit 1");
		expect(script).toContain(
			'rm -f "$PI_LENS_HOME/bin/ocamllsp" "$PI_LENS_HOME/bin/dune"',
		);
		expect(script).toContain(
			'echo "ocamllsp not installed; dune precondition skipped"',
		);
	});

	it("drops nixd and pins working installs of the other four servers", () => {
		const run = String(extraStep().run);
		expect(run).not.toMatch(/cargo install.*nixd/);
		expect(run).not.toMatch(/\bnixd\b.*\/nixd|bin\/nixd/);
		expect(run).toContain("ocaml-lsp-server.1.21.0");
		expect(run).toContain("ocaml-base-compiler.5.2.1");
		expect(run).not.toContain("ocaml-lsp-server.1.26.1");
		expect(run).toContain("--strip-components=1");
		expect(run).toContain('"$1/shuck" --version');
		expect(run).toContain('"$1/bin/lake" --version');
		expect(run).toContain('"$sw/ocamllsp" --version');
		expect(run).toContain("elixir --version");
		expect(run).toContain("quiet_install.exs");
		expect(run).toContain('bash -e -s -- "$extra/ocaml-5.2.1"');
		expect(run).toContain("<<'OPAM_INSTALL'");
	});

	it("keeps payloads inside the cached PI_LENS_HOME/tools tree and verifies checksums", () => {
		const run = String(extraStep().run);
		expect(run).toContain('extra="$PI_LENS_HOME/tools/extra-lsps"');
		expect(run).not.toMatch(/extra="\$PI_LENS_HOME\/extra-lsps"/);
		const pins: Array<[string, string]> = [
			[
				"elixir-ls",
				"bac08322ea3698157eb2373bb5b65e38c15df9dd41e1c06f142f874367fa472f",
			],
			[
				"lean",
				"989267d989e6fa830df3106dc5fccddc97abf63e3ad9e19e697f47df62e5094c",
			],
			[
				"shuck",
				"b181785d342bf263ca89e4f79d8edec2983de8d451f310e7823b23f3716f6383",
			],
		];
		for (const [tool, sha256] of pins) {
			const step = helperStep(tool);
			expect(step.with.sha256).toBe(sha256);
			expect(step.with.url).toMatch(/\/releases\/download\//);
		}
	});

	// lane: ubuntu-24.04 Unit tests; runProvision spawns bash with a POSIX PATH
	// and the provisioning step itself runs only on ubuntu-24.04, not Windows.
	it.skipIf(process.platform === "win32")(
		"degrades each install failure to a warning and never exits non-zero",
		() => {
			const result = runProvision({
				sudo: "fail",
				unzip: "fail",
				tar: "fail",
			});
			expect(result.status, result.stderr).toBe(0);
			expect(result.warnings).toHaveLength(4);
			for (const server of ["elixir-ls", "Lean", "ocaml-lsp-server", "shuck"]) {
				const matching = result.warnings.filter((line) =>
					line.startsWith(`::warning::${server}`),
				);
				expect(matching, `one warning for ${server}`).toHaveLength(1);
				expect(matching[0]).toMatch(/\(exit \d+\)/);
			}
			expect(result.binFiles).toEqual([]);
		},
	);

	describe.skipIf(process.platform === "win32")(
		"provisioning under bash -e walks the state table (#6247 F1)",
		() => {
			it("state row 1: every successful server reports its version and lands on PATH", () => {
				const result = runProvision({}, seedServers);
				expect(result.status, result.stderr).toBe(0);
				expect(result.warnings).toEqual([]);
				expect(result.binFiles).toEqual(LINK_NAMES);
				expect(result.stdout).toContain("elixir-ls version 0.31.1");
				expect(result.stdout).toContain("Lean (version 4.37.1)");
				expect(result.stdout).toContain("ocaml-lsp-server 1.21.0");
				expect(result.stdout).toContain("dune 3.25.0");
				expect(result.stdout).toContain("shuck 0.2.13");
				expect(result.githubPath.trim()).toBe(result.binPath);
				expect(result.githubEnv).toContain("MIX_INSTALL_DIR=");
			});

			it("state row 3: a download that unpacks no binary warns once per server", () => {
				const result = runProvision({ sudo: "fail", unzip: "ok", tar: "ok" });
				expect(result.status, result.stderr).toBe(0);
				expect(result.warnings).toHaveLength(4);
				for (const server of [
					"elixir-ls",
					"Lean",
					"ocaml-lsp-server",
					"shuck",
				]) {
					expect(
						result.warnings.filter((line) =>
							line.startsWith(`::warning::${server}`),
						),
						`one warning for ${server}`,
					).toHaveLength(1);
				}
				expect(
					result.warnings.find((line) => line.startsWith("::warning::Lean")),
				).toContain("binary missing after unpack");
				expect(
					result.warnings.find((line) => line.startsWith("::warning::shuck")),
				).toContain("binary missing after unpack");
				expect(result.binFiles).toEqual([]);
			});

			it.each(SERVERS)(
				"state row 2 ($key): a hanging install warns once with its deadline and stays off PATH",
				(server) => {
					const result = runProvision(
						{ hangBudget: server.installBudget },
						(context) => {
							seedServers(context);
							rmSync(join(context.extra, server.payload), {
								recursive: true,
								force: true,
							});
						},
					);
					expect(result.status, result.stderr).toBe(0);
					const matching = result.warnings.filter((line) =>
						line.startsWith(`::warning::${server.warning}`),
					);
					expect(matching, `one warning for ${server.warning}`).toHaveLength(1);
					expect(matching[0]).toContain("install failed (exit 124)");
					expect(result.extraDirs).not.toContain(server.payload);
					for (const name of server.bins)
						expect(result.binFiles).not.toContain(name);
					for (const name of server.remaining)
						expect(result.binFiles).toContain(name);
				},
			);

			it.each(SERVERS)(
				"state row 2 ($key): a failed install warns once, removes the payload and stays off PATH",
				(server) => {
					const result = runProvision(server.failureOptions, (context) => {
						seedServers(context);
						rmSync(join(context.extra, server.payload), {
							recursive: true,
							force: true,
						});
						seedPartialInstall(server.key, context);
					});
					expect(result.status, result.stderr).toBe(0);
					const matching = result.warnings.filter((line) =>
						line.startsWith(`::warning::${server.warning}`),
					);
					expect(matching, `one warning for ${server.warning}`).toHaveLength(1);
					expect(matching[0]).toMatch(
						/install failed \(exit \d+\)|link or version check failed/,
					);
					expect(result.extraDirs).not.toContain(server.payload);
					for (const name of server.bins)
						expect(result.binFiles).not.toContain(name);
					for (const name of server.remaining)
						expect(result.binFiles).toContain(name);
				},
			);

			it.each(SERVERS)(
				"state row 4 ($key): a binary whose version check fails warns once with its exit code and stays off PATH",
				(server) => {
					const result = runProvision(server.options, (context) => {
						seedServers(context);
						if (server.failVersion) {
							context.makeExecutable(
								join(context.extra, server.failVersion),
								"#!/bin/sh\nexit 7\n",
							);
						}
					});
					expect(result.status, result.stderr).toBe(0);
					const matching = result.warnings.filter((line) =>
						line.startsWith(`::warning::${server.warning}`),
					);
					expect(matching, `one warning for ${server.warning}`).toHaveLength(1);
					expect(matching[0]).toContain(
						"link or version check failed (exit 7)",
					);
					expect(matching[0]).toContain("leaving it unavailable");
					for (const name of server.bins)
						expect(result.binFiles).not.toContain(name);
					for (const name of server.remaining)
						expect(result.binFiles).toContain(name);
				},
			);

			it.each(SERVERS)(
				"state row 4 ($key): a failing ln -sf warns once with its exit code and stays off PATH",
				(server) => {
					const result = runProvision(
						{ lnFailFor: server.lnTarget },
						seedServers,
					);
					expect(result.status, result.stderr).toBe(0);
					const matching = result.warnings.filter((line) =>
						line.startsWith(`::warning::${server.warning}`),
					);
					expect(matching, `one warning for ${server.warning}`).toHaveLength(1);
					expect(matching[0]).toContain(
						"link or version check failed (exit 9)",
					);
					expect(matching[0]).toContain("leaving it unavailable");
					for (const name of server.bins)
						expect(result.binFiles).not.toContain(name);
					for (const name of server.remaining)
						expect(result.binFiles).toContain(name);
				},
			);

			it("state row 4 (ocamllsp): a failing dune version check warns once and removes both links", () => {
				const result = runProvision({}, (context) => {
					seedServers(context);
					context.makeExecutable(
						join(context.extra, OCAML_BIN, "dune"),
						"#!/bin/sh\nexit 7\n",
					);
				});
				expect(result.status, result.stderr).toBe(0);
				const matching = result.warnings.filter((line) =>
					line.startsWith("::warning::ocaml-lsp-server"),
				);
				expect(matching).toHaveLength(1);
				expect(matching[0]).toContain("link or version check failed (exit 7)");
				expect(result.binFiles).not.toContain("ocamllsp");
				expect(result.binFiles).not.toContain("dune");
			});

			// Recurrence (#6475, run 51105596274): dune took apt's 4.14.1 while
			// ocamllsp came from the 5.2.1 switch, and nothing compared them.
			it.each([
				["another compiler", "printf 4.14.1", "4.14.1"],
				["no compiler", "exit 1", "none"],
			])(
				"dune finding %s warns with both versions and withdraws ocamllsp",
				(_name, probe, found) => {
					const result = runProvision({}, (context) => {
						seedServers(context);
						context.makeExecutable(
							join(context.extra, OCAML_BIN, "dune"),
							[
								"#!/bin/sh",
								'[ "$1" = build ] || exit 0',
								'mkdir -p "$3/_build/default"',
								`${probe} > "$3/_build/default/v"`,
								"",
							].join("\n"),
						);
					});
					expect(result.status, result.stderr).toBe(0);
					expect(result.warnings).toContain(
						`::warning::ocamllsp was built for OCaml 5.2.1 but dune finds OCaml ${found}`,
					);
					for (const name of OCAML_LINKS)
						expect(result.binFiles).not.toContain(name);
				},
			);

			// Recurrence (#6475): a cached tree holding only ocamllsp and dune
			// skipped the install on a runner with no compiler.
			it("a cached tree without the switch reinstalls", () => {
				const result = runProvision({ hangBudget: "14m" }, (context) => {
					seedServers(context);
					rmSync(join(context.extra, "ocaml-5.2.1"), {
						recursive: true,
						force: true,
					});
					for (const name of ["ocamllsp", "dune"]) {
						context.makeExecutable(
							join(context.extra, "ocamllsp-1.21.0", name),
							"#!/bin/sh\nexit 0\n",
						);
					}
				});
				expect(result.status, result.stderr).toBe(0);
				expect(result.warnings).toContain(
					"::warning::ocaml-lsp-server 1.21.0 install failed (exit 124)",
				);
			});

			it("state row 5: an opam build failure warns once and leaves ocamllsp unavailable", () => {
				const result = runProvision({ sudo: "fail" }, (context) => {
					seedServers(context);
					rmSync(join(context.extra, "ocaml-5.2.1"), {
						recursive: true,
						force: true,
					});
				});
				expect(result.status, result.stderr).toBe(0);
				const matching = result.warnings.filter((line) =>
					line.startsWith("::warning::ocaml-lsp-server"),
				);
				expect(matching).toHaveLength(1);
				expect(matching[0]).toContain("(exit 1)");
				expect(result.binFiles).not.toContain("ocamllsp");
				expect(result.binFiles).not.toContain("dune");
				expect(result.binFiles).toEqual(
					expect.arrayContaining(["elixir-ls", "lake", "lean", "shuck"]),
				);
			});

			it("state row 5: an opam timeout warns once instead of failing the step", () => {
				const result = runProvision({ hangBudget: "14m" }, (context) => {
					seedServers(context);
					rmSync(join(context.extra, "ocaml-5.2.1"), {
						recursive: true,
						force: true,
					});
				});
				expect(result.status, result.stderr).toBe(0);
				const matching = result.warnings.filter((line) =>
					line.startsWith("::warning::ocaml-lsp-server"),
				);
				expect(matching).toHaveLength(1);
				expect(matching[0]).toContain("(exit 124)");
				expect(result.binFiles).not.toContain("ocamllsp");
				expect(result.binFiles).not.toContain("dune");
				expect(result.binFiles).toEqual(
					expect.arrayContaining(["elixir-ls", "lake", "lean", "shuck"]),
				);
			});
		},
	);
});

function runDunePrecondition(
	setup: (context: { bin: string; pathDir: string; extra: string }) => void,
): {
	status: number | null;
	output: string;
	warnings: string[];
	bin: string;
	binFiles: string[];
	resolvedDune: string;
} {
	const step = namedStep("Verify ocaml-lsp dune on PATH");
	const root = mkdtempSync(join(tmpdir(), "pi-lens-ocaml-precondition-"));
	try {
		const home = join(root, "lens-home");
		const bin = join(home, "bin");
		const extra = join(home, "tools", "extra-lsps");
		const pathDir = join(root, "stubs");
		mkdirSync(bin, { recursive: true });
		mkdirSync(pathDir, { recursive: true });
		setup({ bin, pathDir, extra });
		const env = {
			PATH: [bin, pathDir, "/usr/bin", "/bin"].join(delimiter),
			HOME: root,
			TMPDIR: root,
			PI_LENS_HOME: home,
		};
		const result = runBashScript(String(step.run), env);
		const resolved = runBashScript("command -v dune", env);
		const output = `${result.stdout}${result.stderr}`;
		return {
			status: result.status,
			output,
			warnings: output
				.split("\n")
				.filter((line) => line.startsWith("::warning::")),
			bin,
			binFiles: ["dune", "ocamllsp"].filter((name) =>
				existsSync(join(bin, name)),
			),
			resolvedDune: resolved.status === 0 ? resolved.stdout.trim() : "",
		};
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

describe("ocaml-lsp dune on PATH precondition (#6247 S7)", () => {
	it.skipIf(process.platform === "win32")(
		"warns once and withdraws ocamllsp when ocamllsp is installed but dune is not on PATH",
		() => {
			const result = runDunePrecondition(({ bin, extra }) => {
				const payload = join(extra, "ocamllsp-1.21.0");
				writeExecutable(join(payload, "ocamllsp"), "#!/bin/sh\nexit 0\n");
				symlinkSync(join(payload, "ocamllsp"), join(bin, "ocamllsp"));
			});
			expect(result.status, result.output).toBe(0);
			expect(result.output).not.toContain("::error::");
			expect(result.warnings).toHaveLength(1);
			expect(result.warnings[0]).toContain("ocaml-lsp-server");
			expect(result.warnings[0]).toContain("dune");
			expect(result.binFiles).not.toContain("ocamllsp");
		},
	);

	it.skipIf(process.platform === "win32")(
		"resolves dune from PI_LENS_HOME/bin and prints an explicit skip when ocamllsp is absent",
		() => {
			const missing = runDunePrecondition(() => {});
			expect(missing.status, missing.output).toBe(0);
			expect(missing.output).toContain(
				"ocamllsp not installed; dune precondition skipped",
			);
			expect(missing.warnings).toEqual([]);

			const present = runDunePrecondition(({ bin, extra }) => {
				const payload = join(extra, "ocamllsp-1.21.0");
				writeExecutable(join(payload, "ocamllsp"), "#!/bin/sh\nexit 0\n");
				writeExecutable(
					join(payload, "dune"),
					"#!/bin/sh\necho 'dune 3.25.0'\n",
				);
				symlinkSync(join(payload, "ocamllsp"), join(bin, "ocamllsp"));
				symlinkSync(join(payload, "dune"), join(bin, "dune"));
			});
			expect(present.status, present.output).toBe(0);
			expect(present.output).toContain("dune 3.25.0");
			expect(present.binFiles).toEqual(["dune", "ocamllsp"]);
			expect(present.resolvedDune).toBe(join(present.bin, "dune"));
		},
	);
});
