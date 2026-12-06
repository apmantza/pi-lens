/**
 * #5410: trivy, helm, golangci-lint, detekt and java each had two or more
 * private availability checkers; they now ask the one registry resolver
 * (`resolveToolCommandWithInstallFallback`).
 *
 * Driven through the production entries (`dispatchForFile` over the real
 * runners, `runAutofix`, `runIacPass`), the real checker, the real trust seam
 * and the real installer lookups. Only the child process (`safe-spawn`) is
 * doubled; installs stay off through the suite's `PI_LENS_DISABLE_TOOL_INSTALL`
 * default.
 *
 * Recurrence pinned: two checkers for one binary kept two latches per cwd, so
 * the lint runner and its sibling (the autofix lane, the render pass, the
 * second runner) each spawned the same `--version` probe, and a verdict one
 * of them reached (trust change, timeout cooldown) was invisible to the other.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	RunnerRegistry,
	createDispatchContext,
	dispatchForFile,
} from "../../../../clients/dispatch/dispatcher.js";
import { FactStore } from "../../../../clients/dispatch/fact-store.js";
import type { RunnerDefinition } from "../../../../clients/dispatch/types.js";
import {
	createAvailabilityChecker,
	resetDispatchAvailabilityState,
	resolveRubocopCommand,
	resolveToolCommandWithInstallFallback,
	toolBinaryVerdict,
	toolOnPath,
} from "../../../../clients/dispatch/runners/utils/runner-helpers.js";
import { resetProjectLensConfigCache } from "../../../../clients/project-lens-config.js";
import { runAutofix } from "../../../../clients/pipeline.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../../clients/project-trust.js";
import { resetWorkspaceTopology } from "../../../../clients/workspace-topology.js";
import { RuffClient } from "../../../../clients/ruff-client.js";
import { setupTestEnvironment } from "../../test-utils.js";

const {
	safeSpawnAsync,
	spawnCalls,
	probeMode,
	probeGate,
	probeGates,
	probeSignals,
} = vi.hoisted(() => {
	const spawnCalls: Array<{
		cmd: string;
		args: readonly string[];
		cwd: string | undefined;
		timeout: number | undefined;
	}> = [];
	const probeMode: Record<
		string,
		"ok" | "timeout" | "reject" | "no-globs-missing"
	> = {};
	// When set, a version probe waits on it: the probe is in flight until released.
	const probeGate: { current?: Promise<void> } = {};
	// A gate per probe, taken in spawn order: the first probe waits on the first
	// entry. A probe past the queue waits on `probeGate`, if set.
	const probeGates: Array<Promise<void>> = [];
	const safeSpawnAsync = vi.fn(
		async (
			cmd: string,
			args: readonly string[] = [],
			opts: { cwd?: string; timeout?: number } = {},
		) => {
			spawnCalls.push({
				cmd: String(cmd),
				args,
				cwd: opts.cwd,
				timeout: opts.timeout,
			});
			const fs = await import("node:fs");
			const path = await import("node:path");
			// A relative PATH entry resolves under the child's cwd, as the kernel
			// resolves it (#5891 r7).
			const onDisk = path.isAbsolute(cmd)
				? fs.existsSync(cmd)
				: (process.env.PATH ?? "")
						.split(path.delimiter)
						.some(
							(dir) =>
								dir &&
								fs.existsSync(
									path.resolve(opts.cwd ?? process.cwd(), dir, cmd),
								),
						);
			if (!onDisk) {
				return {
					error: new Error(`spawn ${cmd} ENOENT`),
					status: null,
					stdout: "",
					stderr: "",
					spawnFailure: { kind: "tool-not-found" },
				};
			}
			const isProbe =
				args[0] === "--help" ||
				args.includes("--version") ||
				(args[0] === "--no-globs" && args[1] === "-") ||
				args.includes("-version") ||
				(args[0] === "version" && args[1] === "--short");
			if (isProbe) {
				for (const signal of probeSignals.splice(0)) signal();
				await (probeGates.shift() ?? probeGate.current);
				// Windows plants markdownlint-cli2.cmd (#5891 r1 AFCMG): strip it
				// like .exe/.bat so the mock selects the mode this test set.
				const tool = path.basename(String(cmd)).replace(/\.(exe|bat|cmd)$/, "");
				// helm 4 has no --version flag, an old JVM has no --version and the
				// spotbugs launcher rejects it: each answers only its own spelling, so a registry row
				// with the wrong versionArgs reads as a rejected binary (#4453).
				const spelling =
					tool === "helm"
						? args[0] === "version"
						: tool === "java" || tool === "spotbugs"
							? args.includes("-version")
							: true;
				const mode = spelling ? (probeMode[tool] ?? "ok") : "reject";
				if (mode === "timeout") {
					return {
						error: new Error("timed out"),
						status: null,
						stdout: "",
						stderr: "",
						failure: "timeout",
						spawnFailure: { kind: "timeout" },
					};
				}
				if (mode === "reject") {
					return { error: null, status: 2, stdout: "", stderr: "bad flag" };
				}
				if (args[0] === "--help") {
					return {
						error: null,
						status: 2,
						stdout:
							mode === "no-globs-missing"
								? "markdownlint-cli2 v0.19.0 (markdownlint v0.38.0)\n"
								: 'markdownlint-cli2 v0.24.2 (markdownlint v0.42.2)\n- --no-globs      ignores the "globs" property\n',
						stderr: "",
					};
				}
				return { error: null, status: 0, stdout: "1.0.0\n", stderr: "" };
			}
			return { error: null, status: 0, stdout: "", stderr: "" };
		},
	);
	// Resolvers of callers waiting for the next version probe to be spawned.
	const probeSignals: Array<() => void> = [];
	return {
		safeSpawnAsync,
		spawnCalls,
		probeMode,
		probeGate,
		probeGates,
		probeSignals,
	};
});
vi.mock("../../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../../clients/safe-spawn.js")
	>()),
	safeSpawnAsync,
}));

const WINDOWS_EXT: Record<string, string> = {
	"golangci-lint": ".exe",
	detekt: ".bat",
	helm: ".exe",
	trivy: ".exe",
	java: ".exe",
	spotbugs: ".bat",
	ktfmt: "",
	bundle: ".bat",
	rubocop: "",
};

/**
 * The project-local rung of a tool at exactly `root`: `.venv/bin/<tool>`, or
 * the `binDir` (relative to `root`) a caller names.
 */
function plantTool(
	root: string,
	tool: string,
	binDir: string = path.join(".venv", "bin"),
): string {
	const bin = path.join(root, binDir);
	fs.mkdirSync(bin, { recursive: true });
	const file = path.join(
		bin,
		process.platform === "win32"
			? `${tool}${WINDOWS_EXT[tool] ?? ".cmd"}`
			: tool,
	);
	fs.writeFileSync(file, "#!/bin/sh\n");
	fs.chmodSync(file, 0o755);
	return file;
}

const probesOf = (binary: string) =>
	spawnCalls.filter(
		(call) =>
			call.cmd === binary &&
			(call.args.includes("--version") ||
				call.args.includes("-version") ||
				call.args[0] === "version"),
	);

/** Resolves once `binary` has been probed `count` times (the probe is spawned, so in flight). */
async function untilProbed(binary: string, count: number): Promise<void> {
	while (probesOf(binary).length < count) {
		await new Promise<void>((resolve) => probeSignals.push(resolve));
	}
}

describe("one availability ladder per binary (#5410)", () => {
	let pathEnv: ReturnType<typeof setupTestEnvironment>;
	let workspace: ReturnType<typeof setupTestEnvironment>;
	const dbgLines: string[] = [];

	beforeEach(() => {
		pathEnv = setupTestEnvironment("pi-lens-5410fold-path-");
		workspace = setupTestEnvironment("pi-lens-5410fold-ws-");
		vi.stubEnv("PATH", pathEnv.tmpDir);
		setProjectTrustState("trusted");
		resetDispatchAvailabilityState();
		resetProjectLensConfigCache();
		resetWorkspaceTopology();
		spawnCalls.length = 0;
		dbgLines.length = 0;
		for (const key of Object.keys(probeMode)) delete probeMode[key];
		probeGate.current = undefined;
		probeGates.length = 0;
		safeSpawnAsync.mockClear();
	});
	afterEach(() => {
		pathEnv.cleanup();
		workspace.cleanup();
		resetProjectTrust();
		resetProjectLensConfigCache();
		resetWorkspaceTopology();
		resetDispatchAvailabilityState();
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	const autofix = (file: string, cwd: string, acquire?: () => void) =>
		runAutofix(
			file,
			cwd,
			() => false,
			(line: string) => dbgLines.push(line),
			{
				ruffClient: new RuffClient(),
				biomeClient: {} as never,
				fixedThisTurn: new Set(),
			},
			undefined,
			acquire
				? {
						acquire: async () => acquire(),
						enter: async () => {},
						release: () => {},
					}
				: undefined,
		);

	async function dispatch(
		file: string,
		cwd: string,
		runner: RunnerDefinition,
	): Promise<void> {
		const registry = new RunnerRegistry();
		registry.register(runner);
		await dispatchForFile(
			createDispatchContext(
				file,
				cwd,
				{ getFlag: () => false },
				new FactStore(),
			),
			[{ mode: "all", runnerIds: [runner.id] }],
			registry,
		);
	}

	// Recurrence: #5891 r7 (Greptile AS8VN, CodeRabbit AS-wc). The lockfile
	// route probed the bare PATH name in the session cwd, then r6 ran --fix
	// from the config base, where a relative PATH entry names another binary.
	/** The lockfile route's evidence: CLI2 declared and locked at `root`. */
	function declareLockedCli2(root: string): void {
		fs.writeFileSync(
			path.join(root, "package.json"),
			JSON.stringify({ devDependencies: { "markdownlint-cli2": "^0.23.2" } }),
		);
		fs.writeFileSync(
			path.join(root, "package-lock.json"),
			JSON.stringify({
				lockfileVersion: 3,
				packages: {
					"": {},
					"node_modules/markdownlint-cli2": { version: "0.23.2" },
				},
			}),
		);
	}

	it("runs the lockfile route's --fix with the binary its probe verified", async () => {
		const root = workspace.tmpDir;
		declareLockedCli2(root);
		const docs = path.join(root, "docs");
		const probed = fs.realpathSync(plantTool(docs, "markdownlint-cli2", "bin"));
		plantTool(root, "markdownlint-cli2", "bin");
		const file = path.join(docs, "README.md");
		fs.writeFileSync(file, "# Title\n");
		vi.stubEnv("PATH", path.join(".", "bin"));

		await autofix(file, docs);

		const cli2 = spawnCalls.filter((call) =>
			path.basename(call.cmd).startsWith("markdownlint-cli2"),
		);
		expect(cli2.map((call) => [call.cmd, call.args.at(-1), call.cwd])).toEqual([
			[probed, "-", fs.realpathSync(docs)],
			[probed, "docs/README.md", fs.realpathSync(root)],
		]);
	});

	// Recurrence: #5891 r8 (CodeRabbit ATpun). Only PATH-only checkers kept
	// the binary their probe ran, so the lockfile route's cached PATH verdict
	// kept running the old CLI2 after PATH named another.
	it("probes the new CLI2 on the lockfile route after PATH changes", async () => {
		const root = workspace.tmpDir;
		declareLockedCli2(root);
		const first = plantTool(pathEnv.tmpDir, "markdownlint-cli2", "first");
		const second = plantTool(pathEnv.tmpDir, "markdownlint-cli2", "second");
		const file = path.join(root, "README.md");
		fs.writeFileSync(file, "# Title\n");
		vi.stubEnv("PATH", path.dirname(first));
		await autofix(file, root);
		vi.stubEnv("PATH", path.dirname(second));
		await autofix(file, root);
		const fixes = spawnCalls.filter((call) => call.args.includes("--fix"));
		expect(fixes.map((call) => call.cmd)).toEqual([
			fs.realpathSync(first),
			fs.realpathSync(second),
		]);
	});

	// #5891 r8: a managed verdict on the bound ladder is not a PATH verdict, so
	// a CLI2 on PATH never sends it back to a probe.
	it("probes a managed CLI2 once on the bound managed-first ladder", async () => {
		const home = setupTestEnvironment("pi-lens-5410fold-home-");
		try {
			vi.stubEnv("PI_LENS_HOME", home.tmpDir);
			const managed = plantTool(
				home.tmpDir,
				"markdownlint-cli2",
				path.join("tools", "node_modules", ".bin"),
			);
			plantTool(pathEnv.tmpDir, "markdownlint-cli2", ".");
			const root = workspace.tmpDir;
			const probes = () =>
				spawnCalls.filter((call) => call.cmd === managed).length;
			const first = await resolveToolCommandWithInstallFallback(
				root,
				"markdownlint",
			);
			const afterFirst = probes();
			const second = await resolveToolCommandWithInstallFallback(
				root,
				"markdownlint",
			);
			expect([first, second]).toEqual([managed, managed]);
			expect(afterFirst).toBeGreaterThan(0);
			expect(probes()).toBe(afterFirst);
		} finally {
			home.cleanup();
		}
	});

	// #5891 r7: the bound managed-first ladder keeps the PATH-change check off
	// its project and managed verdicts, or every lint would probe again.
	it("probes a project CLI2 once on the bound managed-first ladder", async () => {
		const root = workspace.tmpDir;
		const project = plantTool(
			root,
			"markdownlint-cli2",
			path.join("node_modules", ".bin"),
		);
		plantTool(pathEnv.tmpDir, "markdownlint-cli2", ".");
		const first = await resolveToolCommandWithInstallFallback(
			root,
			"markdownlint",
		);
		const second = await resolveToolCommandWithInstallFallback(
			root,
			"markdownlint",
		);
		expect([first, second]).toEqual([project, project]);
		expect(
			spawnCalls.filter((call) => call.cmd === project && call.args[1] === "-"),
		).toHaveLength(1);
	});

	describe("markdownlint PATH autofix", () => {
		let root: string;
		let executable: string;
		let config: string;
		let file: string;

		beforeEach(() => {
			root = workspace.tmpDir;
			executable = plantTool(pathEnv.tmpDir, "markdownlint-cli2", ".");
			config = path.join(root, ".markdownlint-cli2.jsonc");
			file = path.join(root, "README.md");
			fs.writeFileSync(config, "{}\n");
			fs.writeFileSync(file, "# Title\n");
		});

		function declarePackage(): void {
			fs.writeFileSync(
				path.join(root, "package.json"),
				JSON.stringify({ devDependencies: { "markdownlint-cli2": "^0.23.2" } }),
			);
		}

		const callsFor = (command: string) =>
			spawnCalls.filter((call) => call.cmd === command);
		const fixesFor = (command: string) =>
			callsFor(command).filter((call) => call.args.includes("--fix"));

		it.each(["absolute", "relative"])(
			"binds the CLI2 command on %s PATH",
			async (spelling) => {
				plantTool(root, "markdownlint-cli2", path.join("node_modules", ".bin"));
				if (spelling === "relative") {
					vi.stubEnv("PATH", path.relative(root, pathEnv.tmpDir));
				}
				await autofix(file, root);
				expect(callsFor(executable).map((call) => call.args)).toEqual([
					["--help"],
					["--no-globs", "--fix", "README.md"],
				]);
			},
		);

		it("resolves a relative PATH entry against the project cwd, not process.cwd() (F5)", async () => {
			const projectBinTool = plantTool(
				root,
				"markdownlint-cli2",
				"project-bin",
			);
			vi.stubEnv("PATH", "./project-bin");
			await autofix(file, root);
			expect(callsFor(projectBinTool).map((call) => call.args)).toEqual([
				["--help"],
				["--no-globs", "--fix", "README.md"],
			]);
		});

		it("probes the new CLI2 command after PATH changes", async () => {
			const second = plantTool(pathEnv.tmpDir, "markdownlint-cli2", "second");
			await autofix(file, root);
			vi.stubEnv("PATH", path.dirname(second));
			await autofix(file, root);
			expect(fixesFor(executable)).toHaveLength(1);
			expect(callsFor(second).map((call) => call.args)).toEqual([
				["--help"],
				["--no-globs", "--fix", "README.md"],
			]);
		});

		// Recurrence: #5891 r6 (Greptile AMtkW). A failed probe cleared the
		// checker's command, so the PATH-change check had nothing to compare and
		// the old binary's refusal held for the new one.
		it("probes the new CLI2 command after PATH changes past a failed probe", async () => {
			const second = plantTool(pathEnv.tmpDir, "markdownlint-cli2", "second");
			probeMode["markdownlint-cli2"] = "no-globs-missing";
			await autofix(file, root);
			delete probeMode["markdownlint-cli2"];
			vi.stubEnv("PATH", path.dirname(second));
			await autofix(file, root);
			expect(fixesFor(executable)).toEqual([]);
			expect(callsFor(second).map((call) => call.args)).toEqual([
				["--help"],
				["--no-globs", "--fix", "README.md"],
			]);
		});

		// Recurrence: #5891 r7 (CodeRabbit AS-wY). The memo kept the command the
		// caller saw before the probe's cwd stat, while the flight probed what
		// PATH named after it; PATH turning back then matched the memo, so the
		// cached verdict for the other binary declined every later fix.
		it("probes the restored CLI2 command after PATH changed during the probe", async () => {
			const second = plantTool(pathEnv.tmpDir, "markdownlint-cli2", "second");
			const stat = fs.promises.stat;
			let switched = false;
			vi.spyOn(fs.promises, "stat").mockImplementation(((
				target: fs.PathLike,
			) => {
				if (!switched && String(target) === root) {
					switched = true;
					vi.stubEnv("PATH", path.dirname(second));
				}
				return stat(target);
			}) as typeof stat);
			await autofix(file, root);
			expect(switched).toBe(true);
			vi.stubEnv("PATH", path.dirname(executable));
			await autofix(file, root);
			expect(fixesFor(second)).toEqual([]);
			expect(fixesFor(executable).map((call) => call.args)).toEqual([
				["--no-globs", "--fix", "README.md"],
			]);
		});

		it("declines a PATH CLI2 that does not offer --no-globs", async () => {
			probeMode["markdownlint-cli2"] = "no-globs-missing";
			await autofix(file, root);
			expect(callsFor(executable).map((call) => call.args)).toEqual([
				["--help"],
			]);
		});

		it("rechecks agreement after the file hold", async () => {
			await autofix(file, root, declarePackage);
			expect(callsFor(executable).map((call) => call.args)).toEqual([
				["--help"],
			]);
		});

		it.each(["package declaration", "config removal"])(
			"rechecks agreement before the next fix after %s",
			async (change) => {
				await autofix(file, root);
				if (change === "package declaration") declarePackage();
				else fs.unlinkSync(config);
				await autofix(file, root);
				expect(fixesFor(executable)).toHaveLength(1);
			},
		);

		// #5891 r4 (CodeRabbit AKWZe): discovery now finds the name, so the
		// command is probed, but the admission declines a file CLI2 never reads
		// on this route as on the lockfile route.
		it("declines PATH autofix on a .markdownlint-cli2.yml, which CLI2 never reads", async () => {
			fs.unlinkSync(config);
			fs.writeFileSync(path.join(root, ".markdownlint-cli2.yml"), "{}\n");
			await autofix(file, root);
			expect(fixesFor(executable)).toEqual([]);
		});

		it.each(["absent", ".markdownlintrc", "directory", "no lockfile"])(
			"declines PATH autofix with unusable project evidence: %s",
			async (evidence) => {
				if (evidence === "no lockfile") {
					declarePackage();
				} else {
					fs.unlinkSync(config);
					if (evidence === "directory") fs.mkdirSync(config);
					else if (evidence !== "absent")
						fs.writeFileSync(path.join(root, evidence), "{}\n");
				}
				await autofix(file, root);
				expect(callsFor(executable)).toEqual([]);
			},
		);
	});

	// Recurrence: the lint runner and the autofix lane each held a checker for
	// golangci-lint, so one cwd paid two probes.
	it("probes golangci-lint once across the lint runner and the fix", async () => {
		const root = workspace.tmpDir;
		const tool = plantTool(root, "golangci-lint");
		fs.writeFileSync(path.join(root, ".golangci.yml"), "version: '2'\n");
		fs.writeFileSync(path.join(root, "go.mod"), "module x\n");
		const file = path.join(root, "main.go");
		fs.writeFileSync(file, "package main\n");
		await dispatch(
			file,
			root,
			(await import("../../../../clients/dispatch/runners/golangci-lint.js"))
				.default,
		);
		expect(probesOf(tool)).toHaveLength(1);
		await autofix(file, root);
		expect(probesOf(tool)).toHaveLength(1);
		expect(
			spawnCalls.some((c) => c.cmd === tool && c.args.includes("--fix")),
		).toBe(true);
	});

	// Recurrence: same pair for detekt.
	it("probes detekt once across the lint runner and the fix", async () => {
		const root = workspace.tmpDir;
		const tool = plantTool(root, "detekt");
		fs.writeFileSync(path.join(root, "detekt.yml"), "build:\n");
		const file = path.join(root, "Main.kt");
		fs.writeFileSync(file, "fun main() {}\n");
		await dispatch(
			file,
			root,
			(await import("../../../../clients/dispatch/runners/detekt.js")).default,
		);
		expect(probesOf(tool)).toHaveLength(1);
		await autofix(file, root);
		expect(probesOf(tool)).toHaveLength(1);
		expect(
			spawnCalls.some(
				(c) => c.cmd === tool && c.args.includes("--auto-correct"),
			),
		).toBe(true);
	});

	// Recurrence (#5410 remainder): the ktfmt autofix lane kept a module-level
	// checker of its own, so the registry never held its verdict, the
	// `node_modules/.bin` rung the registry ladder walks was missing from it,
	// and no reader could ask what the lane decided.
	it("resolves a ktfmt autofix through the registry ladder", async () => {
		const root = workspace.tmpDir;
		const shim = plantTool(root, "ktfmt", path.join("node_modules", ".bin"));
		fs.writeFileSync(path.join(root, "build.gradle.kts"), "// ktfmt {}\n");
		fs.writeFileSync(path.join(root, ".ktfmt"), "");
		const file = path.join(root, "Main.kt");
		fs.writeFileSync(file, "fun main() {}\n");
		await autofix(file, root);
		expect(probesOf(shim)).toHaveLength(1);
		expect(
			spawnCalls.some((c) => c.cmd === shim && c.args.includes(file)),
		).toBe(true);
		expect(toolBinaryVerdict("ktfmt", root).outcome).toBe("success");
	});

	// Recurrence: spotbugs held its own checker, so the registry could not
	// answer for it (the spec row is what the runner's checker lacked).
	it("resolves spotbugs through the registry ladder", async () => {
		const root = workspace.tmpDir;
		plantTool(root, "java");
		const shim = plantTool(root, "spotbugs");
		fs.mkdirSync(path.join(root, "target", "classes"), { recursive: true });
		fs.writeFileSync(path.join(root, "target", "classes", "A.class"), "x");
		const file = path.join(root, "A.java");
		fs.writeFileSync(file, "class A {}\n");
		await dispatch(
			file,
			root,
			(await import("../../../../clients/dispatch/runners/spotbugs.js"))
				.default,
		);
		expect(probesOf(shim)).toHaveLength(1);
		expect(toolBinaryVerdict("spotbugs", root).outcome).toBe("success");
	});

	// Recurrence (#4776, moved from the java probe this fold deleted): a caller
	// that arrives after pi's trust answer changed joined the probe a caller
	// under the old answer had in flight, and took its answer for the new
	// trust. The checker's own in-flight table now carries the trust it
	// started under.
	it("starts its own probe when trust changed under an in-flight one", async () => {
		const tool = path.join(
			pathEnv.tmpDir,
			process.platform === "win32" ? "trivy.exe" : "trivy",
		);
		fs.writeFileSync(tool, "#!/bin/sh\n");
		fs.chmodSync(tool, 0o755);
		const checker = createAvailabilityChecker("trivy", ".exe");
		let release: () => void = () => {};
		probeGate.current = new Promise<void>((resolve) => {
			release = resolve;
		});
		setProjectTrustState("untrusted");
		const before = checker.isAvailableAsync(workspace.tmpDir);
		// The first probe is spawned, so it is in flight under the old answer.
		await untilProbed("trivy", 1);
		setProjectTrustState("trusted");
		const after = checker.isAvailableAsync(workspace.tmpDir);
		release();
		await Promise.all([before, after]);
		expect(probesOf("trivy")).toHaveLength(2);
	});

	// Recurrence (#5595 B1, CodeRabbit): a trust change starts a second flight
	// over the cwd's one cache entry, and whichever settled last wrote it. An
	// older failure settling after a newer success left `getCommand` null while
	// the latch read available (one wrong skip, one extra probe); an older
	// success after a newer failure did the reverse. Each row is (older flight's
	// verdict, newer flight's verdict, which settles first); the entry must read
	// as the NEWER flight's verdict in every one, with no third probe.
	describe("a superseded flight settles over a newer one's entry", () => {
		type Mode = "ok" | "reject" | "timeout";
		const AFTER: Record<
			Mode,
			{ command: "tool" | null; outcome: string; available: boolean }
		> = {
			ok: { command: "tool", outcome: "success", available: true },
			reject: { command: null, outcome: "non-installable", available: false },
			timeout: { command: null, outcome: "transient", available: false },
		};
		const MODES: Mode[] = ["ok", "reject", "timeout"];
		const rows = MODES.flatMap((older) =>
			MODES.flatMap((newer) =>
				(["older", "newer"] as const).map(
					(first) => [older, newer, first] as const,
				),
			),
		);
		it.each(rows)(
			"older %s, newer %s, %s settles first",
			async (older, newer, first) => {
				const tool = path.join(
					pathEnv.tmpDir,
					process.platform === "win32" ? "trivy.exe" : "trivy",
				);
				fs.writeFileSync(tool, "#!/bin/sh\n");
				fs.chmodSync(tool, 0o755);
				const checker = createAvailabilityChecker("trivy", ".exe");
				const cwd = workspace.tmpDir;
				const releases: Record<"older" | "newer", () => void> = {
					older: () => {},
					newer: () => {},
				};
				for (const who of ["older", "newer"] as const) {
					probeGates.push(
						new Promise<void>((resolve) => {
							releases[who] = resolve;
						}),
					);
				}
				setProjectTrustState("untrusted");
				const calls = { older: checker.isAvailableAsync(cwd) } as Record<
					"older" | "newer",
					Promise<boolean>
				>;
				await untilProbed("trivy", 1);
				setProjectTrustState("trusted");
				calls.newer = checker.isAvailableAsync(cwd);
				await untilProbed("trivy", 2);

				const modeOf = { older, newer };
				const order =
					first === "older"
						? (["older", "newer"] as const)
						: (["newer", "older"] as const);
				for (const who of order) {
					probeMode.trivy = modeOf[who];
					releases[who]();
					await calls[who];
				}

				const want = AFTER[newer];
				expect({
					command: checker.getCommand(cwd) === null ? null : "tool",
					outcome: checker.getOutcome(cwd),
					available: await checker.isAvailableAsync(cwd),
				}).toEqual(want);
				expect(probesOf("trivy")).toHaveLength(2);
			},
		);
	});

	// Recurrence (#5595 F6): the settle-time `finally` removes the in-flight
	// entry only if it is still its own. A trust change leaves two entries
	// under one key (the newer replaced the older), and the older settling
	// first deleted the newer's, so a third caller probed again instead of
	// joining it.
	it("a third caller joins the newer flight after the older one settled", async () => {
		const tool = path.join(
			pathEnv.tmpDir,
			process.platform === "win32" ? "trivy.exe" : "trivy",
		);
		fs.writeFileSync(tool, "#!/bin/sh\n");
		fs.chmodSync(tool, 0o755);
		const checker = createAvailabilityChecker("trivy", ".exe");
		const cwd = workspace.tmpDir;
		let releaseOlder: () => void = () => {};
		let releaseNewer: () => void = () => {};
		probeGates.push(
			new Promise<void>((resolve) => {
				releaseOlder = resolve;
			}),
			new Promise<void>((resolve) => {
				releaseNewer = resolve;
			}),
		);
		setProjectTrustState("untrusted");
		const older = checker.isAvailableAsync(cwd);
		await untilProbed("trivy", 1);
		setProjectTrustState("trusted");
		const newer = checker.isAvailableAsync(cwd);
		await untilProbed("trivy", 2);
		releaseOlder();
		await older;
		const third = checker.isAvailableAsync(cwd);
		releaseNewer();
		await Promise.all([newer, third]);
		expect(probesOf("trivy")).toHaveLength(2);
	});

	// Recurrence: the LSP launcher hands `java` to jdtls by its bare name, so a
	// project's own `.venv/bin/java` is no answer to "does java run from PATH".
	it("answers whether the bare command runs on PATH, not whether a project has it", async () => {
		// The PATH probe keys on the process's directory; plant the shim there.
		vi.spyOn(process, "cwd").mockReturnValue(workspace.tmpDir);
		plantTool(workspace.tmpDir, "java");
		expect(await toolOnPath("java")).toBe(false);
		const onPath = path.join(
			pathEnv.tmpDir,
			process.platform === "win32" ? "java.exe" : "java",
		);
		fs.writeFileSync(onPath, "#!/bin/sh\n");
		fs.chmodSync(onPath, 0o755);
		resetDispatchAvailabilityState();
		expect(await toolOnPath("java")).toBe(true);
	});

	// Recurrence (#5410 remainder): rubocop's bundler form resolved by spawning
	// `bundle exec rubocop --version` on every run and every fix, with no memo
	// and no decision row, and by a verify that read `bundle` alone; a Gemfile
	// that names rubocop on a host without bundler skipped the runner while a
	// working rubocop sat on PATH.
	describe("rubocop's bundler form", () => {
		const putOnPath = (name: string) => {
			const file = path.join(
				pathEnv.tmpDir,
				process.platform === "win32" ? `${name}.bat` : name,
			);
			fs.writeFileSync(file, "#!/bin/sh\n");
			fs.chmodSync(file, 0o755);
			return file;
		};
		const setup = () => {
			const root = workspace.tmpDir;
			fs.writeFileSync(path.join(root, "Gemfile"), "gem 'rubocop'\n");
			fs.writeFileSync(path.join(root, ".rubocop.yml"), "AllCops: {}\n");
			const file = path.join(root, "a.rb");
			fs.writeFileSync(file, "x = 1\n");
			return { root, file };
		};

		it("probes bundle once across the rubocop runner and the fix", async () => {
			putOnPath("bundle");
			const { root, file } = setup();
			const runner = (
				await import("../../../../clients/dispatch/runners/rubocop.js")
			).default;
			await dispatch(file, root, runner);
			await dispatch(file, root, runner);
			await autofix(file, root);
			expect(probesOf("bundle")).toHaveLength(1);
			expect(
				spawnCalls.filter(
					(c) => c.args.includes("exec") && c.args.includes("-a"),
				),
			).toHaveLength(1);
		});

		// Recurrence (#5595 B4): the removed bundler path probed with a 10000 ms
		// budget; the registry checker's default 5000 ms read a slow Ruby start
		// as a timed-out probe.
		it("gives the bundle and rubocop probes the 10000 ms budget the removed path had", async () => {
			// Bundler absent: its probe is spawned and fails, then rubocop's runs.
			putOnPath("rubocop");
			const { root } = setup();
			const resolved = await resolveRubocopCommand(
				{ cmd: "bundle", args: ["exec", "rubocop"] },
				root,
			);
			expect(resolved?.cmd).toContain("rubocop");
			expect(probesOf("bundle").map((c) => c.timeout)).toEqual([10000]);
			expect(probesOf("rubocop").map((c) => c.timeout)).toEqual([10000]);
		});

		it("runs rubocop itself when the Gemfile does not name it", async () => {
			putOnPath("bundle");
			putOnPath("rubocop");
			const { root, file } = setup();
			fs.writeFileSync(path.join(root, "Gemfile"), "gem 'rails'\n");
			await dispatch(
				file,
				root,
				(await import("../../../../clients/dispatch/runners/rubocop.js"))
					.default,
			);
			expect(
				spawnCalls.some(
					(c) => c.cmd === "rubocop" && c.args.includes("--format"),
				),
			).toBe(true);
			expect(spawnCalls.some((c) => c.args.includes("exec"))).toBe(false);
		});

		it("runs the rubocop on PATH when the Gemfile names it and bundler is absent", async () => {
			putOnPath("rubocop");
			const { root, file } = setup();
			await dispatch(
				file,
				root,
				(await import("../../../../clients/dispatch/runners/rubocop.js"))
					.default,
			);
			expect(
				spawnCalls.some(
					(c) => c.cmd === "rubocop" && c.args.includes("--format"),
				),
			).toBe(true);
		});
	});

	// Recurrence: helm-lint and helm-render each held a helm checker.
	it("probes helm once across helm-lint and helm-render", async () => {
		const root = workspace.tmpDir;
		const tool = plantTool(root, "helm");
		fs.mkdirSync(path.join(root, "chart", "templates"), { recursive: true });
		fs.writeFileSync(
			path.join(root, "chart", "Chart.yaml"),
			"apiVersion: v2\nname: test\nversion: 0.1.0\n",
		);
		const file = path.join(root, "chart", "templates", "deployment.yaml");
		fs.writeFileSync(file, "kind: Deployment\n");
		fs.writeFileSync(
			path.join(root, ".pi-lens.json"),
			JSON.stringify({ helm: { renderValidation: { enabled: true } } }),
		);
		resetProjectLensConfigCache();
		await dispatch(
			file,
			root,
			(await import("../../../../clients/dispatch/runners/helm-lint.js"))
				.default,
		);
		expect(probesOf(tool)).toHaveLength(1);
		await dispatch(
			file,
			root,
			(await import("../../../../clients/dispatch/runners/helm-render.js"))
				.default,
		);
		expect(
			spawnCalls.some((c) => c.cmd === tool && c.args[0] === "template"),
		).toBe(true);
		expect(probesOf(tool)).toHaveLength(1);
	});

	// Recurrence: trivy-config and helm-render's IaC pass each held a trivy
	// checker.
	it("probes trivy once across trivy-config and the rendered-manifest pass", async () => {
		const root = workspace.tmpDir;
		const tool = plantTool(root, "trivy");
		fs.writeFileSync(
			path.join(root, ".pi-lens.json"),
			JSON.stringify({ trivy: { enabled: true } }),
		);
		resetProjectLensConfigCache();
		const file = path.join(root, "main.tf");
		fs.writeFileSync(file, 'resource "x" "y" {}\n');
		await dispatch(
			file,
			root,
			(await import("../../../../clients/dispatch/runners/trivy-config.js"))
				.default,
		);
		expect(probesOf(tool)).toHaveLength(1);
		const { runIacPass } =
			await import("../../../../clients/dispatch/runners/helm-render.js");
		await runIacPass({
			chartRoot: root,
			cwd: root,
			outputDir: root,
			manifests: [],
		});
		// The pass scanned the rendered tree (its `outputDir` is the last argument),
		// so a pass that never resolved trivy cannot satisfy this.
		expect(
			spawnCalls.some(
				(c) =>
					c.cmd === tool && c.args[0] === "config" && c.args.at(-1) === root,
			),
		).toBe(true);
		expect(probesOf(tool)).toHaveLength(1);
	});

	// Control (green before the fold): the wording of an absent helm and a helm
	// whose probe timed out comes from the typed verdict the shared ladder holds.
	it("words an absent and a timed-out helm from the ladder's verdict", async () => {
		const root = workspace.tmpDir;
		fs.mkdirSync(path.join(root, "chart", "templates"), { recursive: true });
		fs.writeFileSync(
			path.join(root, "chart", "Chart.yaml"),
			"apiVersion: v2\nname: test\nversion: 0.1.0\n",
		);
		const file = path.join(root, "chart", "templates", "deployment.yaml");
		fs.writeFileSync(file, "kind: Deployment\n");
		const lint = (
			await import("../../../../clients/dispatch/runners/helm-lint.js")
		).default;
		const absent = await lint.run({
			...createDispatchContext(
				file,
				root,
				{ getFlag: () => false },
				new FactStore(),
			),
			projectRoot: root,
		});
		expect(absent.failureMessage).toBe("helm unavailable (missing)");
		resetDispatchAvailabilityState();
		plantTool(root, "helm");
		probeMode.helm = "timeout";
		const stalled = await lint.run({
			...createDispatchContext(
				file,
				root,
				{ getFlag: () => false },
				new FactStore(),
			),
			projectRoot: root,
		});
		expect(stalled.failureMessage).toBe("helm unavailable (transient)");
	});

	// Control (green before the fold): helm-render and its IaC pass word an
	// unusable binary from the ladder's typed verdict too.
	it("words a helm and a trivy whose probe timed out from the verdict", async () => {
		const root = workspace.tmpDir;
		plantTool(root, "helm");
		plantTool(root, "trivy");
		probeMode.helm = "timeout";
		probeMode.trivy = "timeout";
		fs.mkdirSync(path.join(root, "chart", "templates"), { recursive: true });
		fs.writeFileSync(
			path.join(root, "chart", "Chart.yaml"),
			"apiVersion: v2\nname: test\nversion: 0.1.0\n",
		);
		const file = path.join(root, "chart", "templates", "deployment.yaml");
		fs.writeFileSync(file, "kind: Deployment\n");
		fs.writeFileSync(
			path.join(root, ".pi-lens.json"),
			JSON.stringify({ helm: { renderValidation: { enabled: true } } }),
		);
		resetProjectLensConfigCache();
		const render = (
			await import("../../../../clients/dispatch/runners/helm-render.js")
		).default;
		const rendered = await render.run({
			...createDispatchContext(
				file,
				root,
				{ getFlag: () => false },
				new FactStore(),
			),
			projectRoot: root,
		});
		expect(rendered.failureMessage).toContain("availability probe timed out");
		const { runIacPass } =
			await import("../../../../clients/dispatch/runners/helm-render.js");
		const gaps = await runIacPass({
			chartRoot: root,
			cwd: root,
			outputDir: root,
			manifests: [],
		});
		expect(gaps.map((gap) => gap.message).join("\n")).toContain(
			"availability probe timed out",
		);
	});

	// A tool the runner could not use is worded from the ladder's verdict for
	// that tool id, never from a checker the runner kept for itself.
	describe.each([
		{
			tool: "golangci-lint",
			runner: "golangci-lint",
			// An installable tool with the install switch off.
			absent: "install-disabled",
			file: "main.go",
			setup: (root: string) => {
				fs.writeFileSync(path.join(root, ".golangci.yml"), "version: '2'\n");
				fs.writeFileSync(path.join(root, "go.mod"), "module x\n");
			},
		},
		{
			tool: "detekt",
			runner: "detekt",
			// No installer entry, so the install switch is not the cause.
			absent: "not-installed",
			file: "Main.kt",
			setup: (root: string) =>
				fs.writeFileSync(path.join(root, "detekt.yml"), "build:\n"),
		},
		{
			tool: "trivy",
			runner: "trivy-config",
			absent: "install-disabled",
			file: "main.tf",
			setup: (root: string) => {
				fs.writeFileSync(
					path.join(root, ".pi-lens.json"),
					JSON.stringify({ trivy: { enabled: true } }),
				);
				resetProjectLensConfigCache();
			},
		},
	])("$runner skip reason", ({ tool, runner, absent, file, setup }) => {
		it.each([
			{ label: "absent", mode: undefined, reason: absent },
			{ label: "timed out", mode: "timeout", reason: "probe-incomplete" },
			{
				label: "rejecting its version probe",
				mode: "reject",
				reason: "probe-rejected",
			},
		] as const)(
			"words a tool that is $label as $reason",
			async ({ mode, reason }) => {
				const root = workspace.tmpDir;
				setup(root);
				if (mode) {
					// On PATH, the last rung, so only its verdict is the answer.
					const onPath = path.join(
						pathEnv.tmpDir,
						process.platform === "win32" ? `${tool}${WINDOWS_EXT[tool]}` : tool,
					);
					fs.writeFileSync(onPath, "#!/bin/sh\n");
					fs.chmodSync(onPath, 0o755);
					probeMode[tool] = mode;
				}
				const target = path.join(root, file);
				fs.writeFileSync(target, "x\n");
				const definition = (
					await import(`../../../../clients/dispatch/runners/${runner}.js`)
				).default as RunnerDefinition;
				const result = await definition.run({
					...createDispatchContext(
						target,
						root,
						{ getFlag: () => false },
						new FactStore(),
					),
					projectRoot: root,
				});
				expect(result.skipReason).toBe(reason);
			},
		);
	});

	// Control (green before the fold, moved from the mocked spotbugs-runner
	// test): the Java verdict wording survives the move to the shared id.
	it.each([
		["absent", undefined, "runtime-missing"],
		["timed out", "timeout", "probe-incomplete"],
		["rejecting its version probe", "reject", "probe-rejected"],
	] as const)(
		"words a Java runtime that is %s as %s for spotbugs",
		async (_label, mode, reason) => {
			const root = workspace.tmpDir;
			if (mode) {
				// On PATH, the last rung: a rejecting project shim would fall through
				// to it (#5437 F1), so only the last rung's verdict is the answer.
				const onPath = path.join(
					pathEnv.tmpDir,
					process.platform === "win32" ? "java.exe" : "java",
				);
				fs.writeFileSync(onPath, "#!/bin/sh\n");
				fs.chmodSync(onPath, 0o755);
				probeMode.java = mode;
			}
			fs.mkdirSync(path.join(root, "target", "classes"), { recursive: true });
			fs.writeFileSync(path.join(root, "target", "classes", "A.class"), "x");
			const file = path.join(root, "A.java");
			fs.writeFileSync(file, "class A {}\n");
			const spotbugs = (
				await import("../../../../clients/dispatch/runners/spotbugs.js")
			).default;
			const result = await spotbugs.run({
				...createDispatchContext(
					file,
					root,
					{ getFlag: () => false },
					new FactStore(),
				),
				projectRoot: root,
			});
			expect(result.skipReason).toBe(reason);
		},
	);

	// #5539 review r1, F4: the node_modules/.bin rung is a listed behaviour change
	// for the five folded tools, so each pins it per trust state through the real
	// resolver. Recurrence: a ladder without NODE_MODULES_BIN_DIRS drops the
	// project shim of an npm-installed tool, and no cell read that rung.
	describe.each(Object.keys(WINDOWS_EXT))(
		"%s node_modules/.bin rung",
		(tool) => {
			const nodeModulesBin = path.join("node_modules", ".bin");
			it("resolves the project shim once pi trusts the project", async () => {
				setProjectTrustState("trusted");
				const shim = plantTool(workspace.tmpDir, tool, nodeModulesBin);
				expect(
					await resolveToolCommandWithInstallFallback(workspace.tmpDir, tool),
				).toBe(shim);
			});
			it("refuses the same shim while the project is untrusted", async () => {
				setProjectTrustState("untrusted");
				plantTool(workspace.tmpDir, tool, nodeModulesBin);
				expect(
					await resolveToolCommandWithInstallFallback(workspace.tmpDir, tool),
				).toBeNull();
			});
		},
	);
});
