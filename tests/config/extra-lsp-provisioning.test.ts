// flake-shape: real-process-spawn — the subject is the provisioning step's own bash run block executed under GitHub's default bash -e shell with stubbed server binaries; only the real shell shows whether a failing version probe ends the step or degrades to a warning.
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";

const ROOT = resolve(import.meta.dirname, "../..");
const WORKFLOW = resolve(ROOT, ".github/workflows/tool-smoke.yml");
const LINK_NAMES = ["elixir-ls", "lake", "lean", "ocamllsp", "shuck"] as const;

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

function writeExecutable(file: string, body: string): void {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, body, { mode: 0o755 });
	chmodSync(file, 0o755);
}

type StubOptions = {
	sudo?: "ok" | "fail";
	elixir?: "ok" | "exit7";
	unzip?: "ok" | "fail";
	tar?: "ok" | "fail";
	timeout?: "real" | "exit124";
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
	writeExecutable(
		join(stubDir, "elixir"),
		options.elixir === "exit7"
			? "#!/bin/sh\nexit 7\n"
			: "#!/bin/sh\necho 'Elixir 1.18.4'\nexit 0\n",
	);
	writeExecutable(
		join(stubDir, "unzip"),
		options.unzip === "ok" ? "#!/bin/sh\nexit 0\n" : "#!/bin/sh\nexit 1\n",
	);
	writeExecutable(
		join(stubDir, "tar"),
		options.tar === "ok" ? "#!/bin/sh\nexit 0\n" : "#!/bin/sh\nexit 1\n",
	);
	writeExecutable(
		join(stubDir, "timeout"),
		options.timeout === "exit124"
			? "#!/bin/sh\nexit 124\n"
			: '#!/bin/sh\nexec /usr/bin/timeout "$@"\n',
	);
	if (options.lnFailFor) {
		writeExecutable(
			join(stubDir, "ln"),
			[
				"#!/bin/sh",
				'for last in "$@"; do :; done',
				`if [ "\${last##*/}" = "${options.lnFailFor}" ]; then exit 9; fi`,
				'exec /usr/bin/ln "$@"',
				"",
			].join("\n"),
		);
	}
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
		const result = spawnSync("bash", ["-e", "-c", script], {
			env: {
				PATH: [stubDir, "/usr/bin", "/bin"].join(delimiter),
				HOME: root,
				TMPDIR: root,
				PI_LENS_HOME: home,
				RUNNER_TEMP: runnerTemp,
				GITHUB_PATH: githubPath,
				GITHUB_ENV: githubEnv,
			},
			encoding: "utf8",
		});
		const stdout = result.stdout ?? "";
		const stderr = result.stderr ?? "";
		return {
			status: result.status,
			stdout,
			stderr,
			warnings: stdout
				.split("\n")
				.filter((line) => line.startsWith("::warning::")),
			binFiles: LINK_NAMES.filter((name) => existsSync(join(bin, name))),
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
	context.makeExecutable(
		join(context.extra, "ocamllsp-1.21.0", "ocamllsp"),
		"#!/bin/sh\necho 'ocaml-lsp-server 1.21.0'\nexit 0\n",
	);
	context.makeExecutable(
		join(context.extra, "shuck-v0.2.13", "shuck"),
		"#!/bin/sh\necho 'shuck 0.2.13'\nexit 0\n",
	);
}

const SERVERS = [
	{
		key: "elixir",
		warning: "elixir-ls",
		bins: ["elixir-ls"],
		remaining: ["lake", "lean", "ocamllsp", "shuck"],
		lnTarget: "elixir-ls",
		failVersion: undefined,
		options: { elixir: "exit7" } as StubOptions,
	},
	{
		key: "lean",
		warning: "Lean",
		bins: ["lake", "lean"],
		remaining: ["elixir-ls", "ocamllsp", "shuck"],
		lnTarget: "lake",
		failVersion: join("lean-4.37.1-linux", "bin", "lake") as string | undefined,
		options: {} as StubOptions,
	},
	{
		key: "ocamllsp",
		warning: "ocaml-lsp-server",
		bins: ["ocamllsp"],
		remaining: ["elixir-ls", "lake", "lean", "shuck"],
		lnTarget: "ocamllsp",
		failVersion: join("ocamllsp-1.21.0", "ocamllsp") as string | undefined,
		options: {} as StubOptions,
	},
	{
		key: "shuck",
		warning: "shuck",
		bins: ["shuck"],
		remaining: ["elixir-ls", "lake", "lean", "ocamllsp"],
		lnTarget: "shuck",
		failVersion: join("shuck-v0.2.13", "shuck") as string | undefined,
		options: {} as StubOptions,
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

	it("bounds the opam install inside the provisioning step", () => {
		const step = extraStep();
		const run = String(step.run);
		const match = run.match(/timeout --kill-after=\d+s (\d+)m bash -e -s -- /);
		expect(match, "opam install needs an inner timeout").not.toBeNull();
		const opamMinutes = Number(match?.[1]);
		expect(opamMinutes).toBeGreaterThan(0);
		expect(opamMinutes).toBeLessThan(step["timeout-minutes"]);
	});

	it("drops nixd and pins working installs of the other four servers", () => {
		const run = String(extraStep().run);
		expect(run).not.toMatch(/cargo install.*nixd/);
		expect(run).not.toMatch(/\bnixd\b.*\/nixd|bin\/nixd/);
		expect(run).toContain("ocaml-lsp-server.1.21.0");
		expect(run).toContain("ocaml-base-compiler.5.2.1");
		expect(run).not.toContain("ocaml-lsp-server.1.26.1");
		expect(run).toContain("--strip-components=1");
		expect(run).toContain('"$bin/shuck" --version');
		expect(run).toContain('"$bin/lake" --version');
		expect(run).toContain('"$bin/ocamllsp" --version');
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

	it("refuses any --version or ln -sf call outside a guarded if chain", () => {
		const run = String(extraStep().run);
		const lines = run.split("\n");
		const versionLines = lines
			.map((line, index) => ({ line, number: index + 1 }))
			.filter(({ line }) => line.includes("--version"));
		expect(versionLines.length).toBeGreaterThanOrEqual(4);
		for (const { line, number } of versionLines) {
			expect(
				line,
				`--version at line ${number} must sit in a guarded if chain`,
			).toMatch(/^\s*(?:if\b.*&&|&&).*--version.*;\s*then\s*$/);
		}
		const linkLines = lines
			.map((line, index) => ({ line, number: index + 1 }))
			.filter(({ line }) => /\bln -sf\b/.test(line));
		expect(linkLines.length).toBeGreaterThanOrEqual(5);
		for (const { line, number } of linkLines) {
			expect(
				line,
				`ln -sf at line ${number} must sit in a guarded if chain`,
			).toMatch(/^\s*(?:if|&&)\s+ln -sf\b/);
		}
		expect(run).not.toMatch(/\n\s*exit 1/);
		for (const server of ["elixir-ls", "Lean", "ocaml-lsp-server", "shuck"]) {
			expect(run).toContain(`::warning::${server}`);
			expect(run).toMatch(
				new RegExp(
					`::warning::${server.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^\\n]*\\(exit \\$rc\\)`,
				),
			);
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
			it("state row 1: successful servers report versions and land on PATH", () => {
				const result = runProvision({}, seedServers);
				expect(result.status, result.stderr).toBe(0);
				expect(result.warnings).toEqual([]);
				expect(result.binFiles).toEqual([
					"elixir-ls",
					"lake",
					"lean",
					"ocamllsp",
					"shuck",
				]);
				expect(result.stdout).toContain("elixir-ls version 0.31.1");
				expect(result.stdout).toContain("Lean (version 4.37.1)");
				expect(result.stdout).toContain("ocaml-lsp-server 1.21.0");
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

			it("state row 5: an opam build failure warns once and leaves ocamllsp unavailable", () => {
				const result = runProvision({ sudo: "fail" }, (context) => {
					seedServers(context);
					rmSync(join(context.extra, "ocamllsp-1.21.0"), {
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
				expect(result.binFiles).toEqual(
					expect.arrayContaining(["elixir-ls", "lake", "lean", "shuck"]),
				);
			});

			it("state row 5: an opam timeout warns once instead of failing the step", () => {
				const result = runProvision({ timeout: "exit124" }, (context) => {
					seedServers(context);
					rmSync(join(context.extra, "ocamllsp-1.21.0"), {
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
				expect(result.binFiles).toEqual(
					expect.arrayContaining(["elixir-ls", "lake", "lean", "shuck"]),
				);
			});
		},
	);
});
