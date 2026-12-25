// flake-shape: real-process-spawn — the idle startup process inventory exists only in a real pi host's spawn trace; an in-process mock cannot see what the loaded extension spawns.
// flake-shape: raw-timer-wait — the 11.5-second idle window, host readiness and early-exit check run against a real child process's clock and exit, which no fake timer advances.
/**
 * #6358 slice 1: an idle session must not probe package managers.
 *
 * The startup manager inventory (four `which <manager>` finders and
 * `npm config get prefix`) was primed at `session_start` with no consumer.
 * The scoped, single-flight `allAvailableGlobalBinDirs` serves real fallback
 * demand, so no manager discovery should start before a tool lookup needs it.
 *
 * This is the design's red-first startup witness: a real pi child in RPC mode
 * with no prompt or RPC request, a pinned home and one-file Git repository,
 * and the appendix spawn-counting preload. The fixture pins pi's trust store to
 * deny the scratch repo and asserts that decision before the idle window, so
 * the design's unapproved idle posture holds on every host. The child also
 * runs with `--no-lsp` so the existing dominant-language Python LSP prewarm
 * (whose bare server resolution still demands global-bin lookup on a trusted
 * repo, owned by later slices and the design's separate trusted LSP case) is
 * out of this idle-prime witness without disabling the extension. The
 * extension case must start Git tracked discovery (the startup scan's real
 * work) and no manager
 * discovery; the no-extension control starts nothing at all. A failed host
 * load or early exit fails the case instead of reading as zero starts.
 *
 * Does not prove: Windows/macOS startup counts (Linux is the measured lane), or
 * that a later real tool lookup resolves global bins (the demand case in
 * package-manager.test.ts drives `findNodeToolBinary` through the production
 * fallback path).
 */
import {
	spawn,
	type ChildProcess,
	type SpawnOptions,
} from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { decodeShellWords } from "../../clients/bash-file-access.js";
import { setupTestEnvironment } from "../clients/test-utils.js";
import { gitExecFileSync } from "../support/git-fixture-env.js";
import { childClock, REAL_CHILD_SPEED } from "../support/fast-clock.js";
import { readNdjsonRows } from "../support/ndjson-rows.js";

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);
const EXTENSION_ENTRY = path.join(REPO_ROOT, "index.js");
const PRELOAD = pathToFileURL(
	path.join(
		REPO_ROOT,
		"tests/fixtures/startup-idle-manager-probes-6358/preload.mjs",
	),
).href;
const PI_PACKAGE_DIR = path.join(
	REPO_ROOT,
	"node_modules",
	"@earendil-works",
	"pi-coding-agent",
);
const PI_ENTRY = (() => {
	const manifest = JSON.parse(
		fs.readFileSync(path.join(PI_PACKAGE_DIR, "package.json"), "utf8"),
	) as { bin: { pi: string } };
	return path.join(PI_PACKAGE_DIR, manifest.bin.pi);
})();

// The pi child runs on `childClock`, so the 30 s startup timers (managed-tool
// refresh, orphan backstop) fire 7.5 s after they are set. The 4 s after that
// cover the child's own start (measured 1 to 1.5 s), so a spawn from either
// lands inside the window with 2.5 s to spare.
const WINDOW_MS = 30_000 / REAL_CHILD_SPEED + 4_000;
const STOP_GRACE_MS = 3_000;
const MANAGER_NAMES = new Set(["npm", "pnpm", "yarn", "bun"]);
const READY_PATTERN = /"statusKey":"pi-lens-lsp"|"message":"pi-lens:/;

type TraceRow = {
	readonly kind: string;
	readonly time: string;
	readonly file?: string;
	readonly args?: readonly string[];
};

interface IdleRun {
	readonly label: string;
	readonly starts: readonly TraceRow[];
	readonly ready: boolean;
	readonly exitedEarly: string | undefined;
	readonly stderr: string;
	readonly allStarts: readonly TraceRow[];
}

function shellName(file: string | undefined): string {
	return path
		.basename(file ?? "")
		.toLowerCase()
		.replace(/\.(?:exe|cmd|bat|ps1)$/, "");
}

/** Every spawn variant the preload records, one row per start. */
function isStart(row: TraceRow): boolean {
	return (
		row.kind === "spawn" ||
		row.kind === "spawnSync" ||
		row.kind === "execFileSync" ||
		row.kind === "execSync"
	);
}

const SHELL_NAMES = new Set(["sh", "bash", "dash", "zsh", "ash", "ksh"]);

/** Does one command word plus its argv invoke a package manager? Fail closed
 * on any manager invocation, and classify `which`/`where` only when it looks
 * up a manager. */
function classifiesCommand(file: string, argv: readonly string[]): boolean {
	const name = shellName(file);
	if (MANAGER_NAMES.has(name)) return true;
	return (
		(name === "which" || name === "where") &&
		argv.some((arg) => MANAGER_NAMES.has(arg))
	);
}

function shellCommandText(argv: readonly string[]): string | undefined {
	const at = argv.findIndex((arg) => /^-[a-z]*c[a-z]*$/i.test(arg));
	return at >= 0 ? argv[at + 1] : undefined;
}

/**
 * One package-manager discovery start: any direct manager invocation, a
 * `which`/`where` finder for a manager, or the same through a POSIX shell's
 * `-c` command string. Unrelated shells are not discovery.
 */
function isManagerDiscovery(row: TraceRow): boolean {
	const name = shellName(row.file);
	const args = (row.args ?? []).map(String);
	if (classifiesCommand(row.file ?? "", args)) return true;
	if (!SHELL_NAMES.has(name)) return false;
	const commandText = shellCommandText(args);
	if (!commandText) return false;
	for (const segment of decodeShellWords(commandText)) {
		const words = segment.words
			.filter((word) => word.hidden === undefined)
			.map((word) => word.text);
		let start = 0;
		while (
			start < words.length &&
			/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[start])
		)
			start += 1;
		const command = words[start];
		if (command && classifiesCommand(command, words.slice(start + 1)))
			return true;
	}
	return false;
}

function describeStart(row: TraceRow): string {
	const args = (row.args ?? []).map(String).join(" ");
	return `${row.file ?? "<unknown>"}${args ? ` ${args}` : ""} (${row.kind})`;
}

function waitForExit(child: ChildProcess, ms: number): Promise<boolean> {
	if (child.exitCode !== null || child.signalCode !== null)
		return Promise.resolve(true);
	return new Promise((resolve) => {
		let settled = false;
		const finish = (exited: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			child.off("exit", onExit);
			resolve(exited);
		};
		const onExit = () => finish(true);
		const timer = setTimeout(() => finish(false), ms);
		child.once("exit", onExit);
	});
}

async function stopChild(child: ChildProcess): Promise<void> {
	child.stdin?.destroy();
	if (await waitForExit(child, 0)) return;
	child.kill("SIGINT");
	if (await waitForExit(child, STOP_GRACE_MS)) return;
	child.kill("SIGTERM");
	if (await waitForExit(child, 1_000)) return;
	child.kill("SIGKILL");
	if (!(await waitForExit(child, STOP_GRACE_MS)))
		throw new Error("pi child did not exit after SIGKILL");
}

function fixtureEnv(
	dir: string,
	traceFile: string,
): Record<string, string | undefined> {
	return {
		...process.env,
		VITEST: undefined,
		NODE_OPTIONS: childClock(),
		HOME: path.join(dir, "home"),
		USERPROFILE: path.join(dir, "home"),
		PI_LENS_HOME: path.join(dir, "lens"),
		PILENS_DATA_DIR: path.join(dir, "data"),
		XDG_CONFIG_HOME: path.join(dir, "config"),
		XDG_CACHE_HOME: path.join(dir, "cache"),
		PI_CODING_AGENT_DIR: path.join(dir, "pi"),
		TMPDIR: path.join(dir, "tmp"),
		TMP: path.join(dir, "tmp"),
		TEMP: path.join(dir, "tmp"),
		PI_LENS_TEST_MODE: "0",
		PI_LENS_TEST_SCANNER_TMPDIR: path.join(dir, "scanner-tmp"),
		PI_LENS_TEST_SCANNER_HARNESS: "1",
		PI_LENS_DISABLE_ORPHAN_BACKSTOP: undefined,
		SPAWN_TRACE: traceFile,
		SPAWN_TRACE_RESTRICT_PROCESS_TABLE: "1",
	};
}

async function pinUntrustedTrustStore(
	agentDir: string,
	repo: string,
): Promise<void> {
	const { ProjectTrustStore } = await import(
		pathToFileURL(path.join(PI_PACKAGE_DIR, "dist", "core", "trust-manager.js"))
			.href
	);
	new ProjectTrustStore(agentDir).set(repo, false);
	const reopened = new ProjectTrustStore(agentDir);
	expect(
		reopened.get(repo),
		"fixture trust store must read the scratch repo untrusted before the idle window",
	).toBe(false);
}

function prepareRunDir(dir: string): void {
	for (const leaf of [
		"home",
		"lens",
		"data",
		"config",
		"cache",
		"pi",
		"tmp",
		"scanner-tmp",
	])
		fs.mkdirSync(path.join(dir, leaf), { recursive: true });
}

function spawnNode(
	args: readonly string[],
	options: SpawnOptions,
): ChildProcess {
	return spawn(process.execPath, args, options);
}

async function runIdle(
	root: string,
	repo: string,
	label: string,
	withExtension: boolean,
): Promise<IdleRun> {
	const dir = path.join(root, label);
	prepareRunDir(dir);
	const traceFile = path.join(dir, "spawns.ndjson");
	await pinUntrustedTrustStore(path.join(dir, "pi"), repo);
	const startedAt = Date.now();
	const args = [
		"--import",
		PRELOAD,
		PI_ENTRY,
		"--mode",
		"rpc",
		"--no-session",
		"--no-extensions",
		...(withExtension ? ["-e", EXTENSION_ENTRY, "--no-lsp"] : []),
	];
	const child = spawnNode(args, {
		cwd: repo,
		env: fixtureEnv(dir, traceFile),
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout?.on("data", (chunk: Buffer) => {
		stdout += chunk.toString();
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});
	const exited = new Promise<string | undefined>((resolve) => {
		child.once("exit", (code, signal) => {
			resolve(
				`pi exited early: code=${code ?? "null"} signal=${signal ?? "none"}`,
			);
		});
		child.once("error", (error) => {
			resolve(`pi spawn failed: ${error.message}`);
		});
	});
	let exitedEarly: string | undefined;
	const deadline = startedAt + WINDOW_MS;
	let ready = !withExtension;
	while (Date.now() < deadline && exitedEarly === undefined) {
		if (withExtension && READY_PATTERN.test(stdout)) ready = true;
		const remaining = deadline - Date.now();
		if (remaining <= 0) break;
		exitedEarly = await Promise.race([
			new Promise<undefined>((resolve) => {
				setTimeout(() => resolve(undefined), Math.min(100, remaining));
			}),
			exited,
		]);
		if (exitedEarly !== undefined) break;
	}
	if (withExtension && READY_PATTERN.test(stdout)) ready = true;
	const windowEnd = Date.now();
	await stopChild(child);

	const allStarts = (
		fs.existsSync(traceFile)
			? fs
					.readFileSync(traceFile, "utf8")
					.split("\n")
					.filter(Boolean)
					.map((line) => JSON.parse(line) as TraceRow)
			: []
	).filter((row) => isStart(row));
	const starts = allStarts.filter((row) => {
		const at = Date.parse(row.time);
		return at >= startedAt && at <= windowEnd;
	});
	return {
		label,
		starts,
		ready,
		exitedEarly,
		stderr,
		allStarts,
	};
}

// lane: Linux Unit tests (real-harness lane); the Windows/macOS startup
// process inventories are unmeasured in #6358 slice 1.
describe.skipIf(process.platform !== "linux")(
	"idle startup starts no package-manager discovery (#6358)",
	() => {
		it("classifies direct, synchronous and shell manager starts", () => {
			const rows: TraceRow[] = [
				{
					kind: "spawn",
					file: "which",
					args: ["which", "npm"],
					time: "2026-01-01T00:00:00.000Z",
				},
				{
					kind: "spawnSync",
					file: "/usr/bin/which",
					args: ["/usr/bin/which", "pnpm"],
					time: "2026-01-01T00:00:00.000Z",
				},
				{
					kind: "execFileSync",
					file: "npm",
					args: ["npm", "config", "get", "prefix"],
					time: "2026-01-01T00:00:00.000Z",
				},
				{
					kind: "execSync",
					file: "/bin/sh",
					args: ["/bin/sh", "-c", "/usr/bin/which yarn"],
					time: "2026-01-01T00:00:00.000Z",
				},
				{
					kind: "spawn",
					file: "/bin/sh",
					args: ["/bin/sh", "-c", "echo bun && npm config get prefix"],
					time: "2026-01-01T00:00:00.000Z",
				},
				{
					kind: "spawn",
					file: "/bin/sh",
					args: ["/bin/sh", "-c", "echo hi"],
					time: "2026-01-01T00:00:00.000Z",
				},
				{
					kind: "spawn",
					file: "pyright-langserver",
					args: ["pyright-langserver", "--stdio"],
					time: "2026-01-01T00:00:00.000Z",
				},
			];
			expect(rows.filter(isManagerDiscovery)).toHaveLength(5);
			expect(rows.filter(isStart).map((row) => row.kind)).toEqual([
				"spawn",
				"spawnSync",
				"execFileSync",
				"execSync",
				"spawn",
				"spawn",
				"spawn",
			]);
			expect(describeStart(rows[6] as TraceRow)).toContain(
				"pyright-langserver",
			);
		});

		it("classifies a combined shell spawnSync command as manager discovery", async () => {
			const env = setupTestEnvironment("pi-lens-startup-6358-shell-");
			try {
				const dir = path.join(env.tmpDir, "probe");
				prepareRunDir(dir);
				const traceFile = path.join(dir, "spawns.ndjson");
				const child = spawnNode(
					[
						"--import",
						PRELOAD,
						"--input-type=module",
						"-e",
						'import cp from "node:child_process"; cp.spawnSync("npm config get prefix", { shell: true });',
					],
					{
						cwd: dir,
						env: fixtureEnv(dir, traceFile),
						stdio: ["ignore", "pipe", "pipe"],
					},
				);
				let stderr = "";
				child.stderr?.on("data", (chunk: Buffer) => {
					stderr += chunk.toString();
				});
				await new Promise<number | null>((resolve, reject) => {
					child.once("error", reject);
					child.once("close", (code) => resolve(code));
				});
				const trace = readNdjsonRows<TraceRow>(traceFile);
				expect(
					trace.skipped,
					`spawn trace must parse completely: ${stderr}`,
				).toBe(0);
				const syncRow = trace.rows.find((row) => row.kind === "spawnSync");
				expect(
					syncRow,
					`preload must record the synchronous shell call: ${stderr}`,
				).toBeDefined();
				expect(
					isManagerDiscovery(syncRow as TraceRow),
					`spawnSync("npm config get prefix", { shell: true }) must classify as manager discovery: ${describeStart(syncRow as TraceRow)}`,
				).toBe(true);
			} finally {
				env.cleanup();
			}
		});

		it("starts Git tracked discovery but no finder or prefix query in an idle session", async () => {
			const env = setupTestEnvironment("pi-lens-startup-6358-");
			try {
				const repo = path.join(env.tmpDir, "repo");
				fs.mkdirSync(repo, { recursive: true });
				gitExecFileSync("git", ["init", "-q"], { cwd: repo });
				fs.writeFileSync(path.join(repo, "main.py"), "value = 1\n");

				const [withExtension, control] = await Promise.all([
					runIdle(env.tmpDir, repo, "with", true),
					runIdle(env.tmpDir, repo, "without", false),
				]);

				const trustLog = readNdjsonRows<{
					message?: string;
					metadata?: { next?: string };
				}>(path.join(env.tmpDir, "with", "lens", "extension.log"));
				expect(trustLog.skipped, "extension.log must parse completely").toBe(0);
				const trustTransitions = trustLog.rows
					.filter((row) =>
						row.message?.startsWith("project trust state transitioned:"),
					)
					.map((row) => row.metadata?.next);
				expect(
					trustTransitions,
					"the extension session must latch the fixture repo untrusted",
				).toContain("untrusted");
				expect(trustTransitions).not.toContain("trusted");

				for (const run of [withExtension, control]) {
					expect(
						run.exitedEarly,
						`${run.label}: ${run.stderr}`,
					).toBeUndefined();
					expect(
						run.ready,
						`${run.label}: pi-lens did not report readiness`,
					).toBe(true);
					expect(run.stderr, `${run.label} extension error output`).not.toMatch(
						/Failed to load extension|Error:/i,
					);
				}

				expect(
					control.starts.map(describeStart),
					"no-extension control must start no child",
				).toEqual([]);

				const managerStarts = withExtension.starts.filter(isManagerDiscovery);
				expect(
					managerStarts.map(describeStart),
					`idle session started package-manager discovery; all starts: ${
						withExtension.starts.map(describeStart).join("; ") || "<none>"
					}`,
				).toEqual([]);

				const gitDiscovery = withExtension.starts.filter((row) => {
					const args = (row.args ?? []).map(String);
					return shellName(row.file) === "git" && args.includes("ls-files");
				});
				expect(
					gitDiscovery.length,
					`startup Git tracked discovery must run; starts: ${
						withExtension.starts.map(describeStart).join("; ") || "<none>"
					}`,
				).toBeGreaterThan(0);

				// #6358 slice 2: the lazy spawn-usage sampler must not query
				// during the startup window. Git exits well before the 750ms
				// first tick, so its row is explicitly unsampled, never sampled
				// zero or an immediate query.
				const latencyPath = path.join(
					env.tmpDir,
					"with",
					"lens",
					"latency.log",
				);
				const latencyRows = readNdjsonRows<{
					phase?: string;
					metadata?: {
						command?: string;
						sampleCount?: number;
						reason?: string;
					};
				}>(latencyPath);
				expect(latencyRows.skipped, "latency.log must parse completely").toBe(
					0,
				);
				const usageRows = latencyRows.rows.filter(
					(row) => row.phase === "spawn_resource_usage",
				);
				expect(
					usageRows.filter((row) => (row.metadata?.sampleCount ?? 0) > 0),
					`idle startup sampled spawn usage before the first lazy tick: ${JSON.stringify(
						usageRows.map((row) => row.metadata),
					)}`,
				).toEqual([]);
				const gitUsage = usageRows.find((row) =>
					String(row.metadata?.command ?? "").includes("git"),
				);
				expect(
					gitUsage?.metadata,
					`Git child usage row must be explicitly unsampled; rows: ${JSON.stringify(
						usageRows.map((row) => row.metadata),
					)}`,
				).toMatchObject({ sampleCount: 0, reason: "short-lived" });
			} finally {
				env.cleanup();
			}
		}, 120_000);
	},
);
