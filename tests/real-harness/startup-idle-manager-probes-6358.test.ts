// flake-shape: real-process-spawn — the idle startup process inventory exists only in a real pi host's spawn trace; an in-process mock cannot see what the loaded extension spawns.
// flake-shape: raw-timer-wait — the 32-second idle window, host readiness and early-exit check run against a real child process's clock and exit, which no fake timer advances.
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
 * and the appendix spawn-counting preload. The fixture pins the project trust
 * store to deny the scratch repo, so the design's unapproved idle posture
 * holds on every host (a trusted repo would start the dominant-language LSP
 * prewarm, whose Python resolution demands global-bin lookup in the same
 * window — real demand owned by later slices, not the removed prime). The
 * extension case must start Git tracked discovery (the startup scan's real
 * work) and no manager discovery; the no-extension control starts nothing at
 * all. A failed host load or early exit fails the case instead of reading as
 * zero starts.
 *
 * Does not prove: Windows/macOS startup counts (Linux is the measured lane), or
 * that a later real tool lookup resolves global bins (the demand case in
 * package-manager.test.ts drives `findNodeToolBinary` through the production
 * fallback path).
 */
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { setupTestEnvironment } from "../clients/test-utils.js";
import { gitExecFileSync } from "../support/git-fixture-env.js";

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
const PI_ENTRY = (() => {
	const packageDir = path.join(
		REPO_ROOT,
		"node_modules",
		"@earendil-works",
		"pi-coding-agent",
	);
	const manifest = JSON.parse(
		fs.readFileSync(path.join(packageDir, "package.json"), "utf8"),
	) as { bin: { pi: string } };
	return path.join(packageDir, manifest.bin.pi);
})();

const WINDOW_MS = 32_000;
const STOP_GRACE_MS = 3_000;
const MANAGER_NAMES = new Set(["npm", "pnpm", "yarn", "bun"]);
const READY_PATTERN = /"statusKey":"pi-lens-lsp"|"message":"pi-lens:/;

interface TraceRow {
	readonly kind: string;
	readonly time: string;
	readonly file?: string;
	readonly args?: readonly string[];
}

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

/**
 * One package-manager discovery start: a `which`/`where` finder for a
 * manager, or a manager's global-bin config query (`npm config get prefix`,
 * `pnpm bin -g`, `yarn global bin`).
 */
function isManagerDiscovery(row: TraceRow): boolean {
	const name = shellName(row.file);
	const args = (row.args ?? []).map(String);
	if (name === "which" || name === "where") {
		return args.some((arg) => MANAGER_NAMES.has(arg));
	}
	if (!MANAGER_NAMES.has(name)) return false;
	if (name === "npm") {
		const at = args.indexOf("config");
		return at >= 0 && args[at + 1] === "get" && args[at + 2] === "prefix";
	}
	if (name === "pnpm") {
		const at = args.indexOf("bin");
		return at >= 0 && args.includes("-g");
	}
	const at = args.indexOf("global");
	return at >= 0 && args[at + 1] === "bin";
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

async function runIdle(
	root: string,
	repo: string,
	label: string,
	withExtension: boolean,
): Promise<IdleRun> {
	const dir = path.join(root, label);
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
	const traceFile = path.join(dir, "spawns.ndjson");
	// Deterministic idle posture: pi trusts a project with no trust-requiring
	// resources unless the trust store says otherwise, so without this denial
	// the scratch repo is trusted on CI (where no ancestor ~/.agents/skills
	// exists) and the dominant-language Python LSP prewarm starts. The design's
	// idle witness is the unapproved fixture; the trusted LSP case is separate.
	fs.writeFileSync(
		path.join(dir, "pi", "trust.json"),
		JSON.stringify({ [repo]: false }),
	);
	const startedAt = Date.now();
	const args = [
		"--import",
		PRELOAD,
		PI_ENTRY,
		"--mode",
		"rpc",
		"--no-session",
		"--no-extensions",
		...(withExtension ? ["-e", EXTENSION_ENTRY] : []),
	];
	const child = spawn(process.execPath, args, {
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
		it("starts Git tracked discovery but no finder or prefix query in an idle session", async () => {
			const env = setupTestEnvironment("pi-lens-startup-6358-");
			try {
				const repo = path.join(env.tmpDir, "repo");
				fs.mkdirSync(repo, { recursive: true });
				gitExecFileSync("git", ["init", "-q"], { cwd: repo });
				fs.writeFileSync(path.join(repo, "main.py"), "value = 1\n");

				const withExtension = await runIdle(env.tmpDir, repo, "with", true);
				const control = await runIdle(env.tmpDir, repo, "without", false);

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
			} finally {
				env.cleanup();
			}
		}, 120_000);
	},
);
