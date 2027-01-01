/**
 * Shared MCP stdio harness — spawns the in-place-compiled server and drives the
 * real newline-delimited JSON-RPC transport (initialize → tools/list → tools/call)
 * without needing an MCP client. Used by the protocol smoke and the live-LSP
 * validation smoke.
 *
 * Requires `npm run build` first (resolves mcp/server.js next to its source).
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
	boundUnixSocketPath,
	diagnosticsIpcPathForCwd,
	ipcPathForCwd,
} from "../../clients/mcp/ipc.js";
import { removeTempDirSync } from "../clients/test-utils.js";
import { killProcessTree } from "../support/process-tree.js";
import { scaledTestTimeout } from "../support/test-timeout-scale.js";

export const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);
const serverJs = path.join(repoRoot, "mcp", "server.js");
const DEFAULT_TIMEOUT_MS = 20_000;

// Spawn-heavy MCP smokes keep a tight local deadline, while CI can compensate
// for a loaded runner without changing the production server's budgets. The
// factor and its guard live in `../support/test-timeout-scale.js` (#4592
// review F5 fold): this module only reads it for its own default.

/** A global config that turns the developer tools on (#4835). */
export const DEVELOPER_TOOLS_CONFIG = JSON.stringify({
	tools: {
		health: { enabled: true },
		latency: { enabled: true },
		rebuild: { enabled: true },
	},
});

export interface McpHarnessOptions {
	/** Project root the server operates on (--cwd). Defaults to the repo root. */
	cwd?: string;
	/** Extra env merged over process.env for the server subprocess. */
	env?: Record<string, string>;
	/** Default per-request timeout (ms). Individual requests can override. */
	defaultTimeoutMs?: number;
	/** Turn the off-by-default developer tools on, through config (#4835). */
	developerTools?: boolean;
}

export class McpHarness {
	private child: ChildProcessWithoutNullStreams;
	private buffer = "";
	private stderr = "";
	private readonly workspaceDir: string;
	private readonly isolationDir: string;
	/**
	 * #4133: every scanner's report directory lives under the process tmpdir and
	 * is removed in a `finally`; a child SIGKILLed mid-scan leaves it behind.
	 * This scanner-only root is inside {@link isolationDir}, so the child's
	 * orphaned report directory is swept by {@link dispose} while the child's
	 * whole TMPDIR stays shared with the parent (the IPC socket and the turn-end
	 * status file depend on that).
	 */
	private readonly scannerTempDir: string;
	private pending = new Map<number, (msg: Record<string, unknown>) => void>();
	private defaultTimeoutMs: number;

	constructor(options: McpHarnessOptions = {}) {
		this.defaultTimeoutMs =
			options.defaultTimeoutMs ?? scaledTestTimeout(DEFAULT_TIMEOUT_MS);
		// Never let a spawn smoke bind the developer's real workspace endpoint or
		// write project/global pi-lens state. Explicit cwd values in these tests are
		// already temp fixtures; the default gets one too.
		this.workspaceDir =
			options.cwd ??
			fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-mcp-workspace-"));
		if (path.resolve(this.workspaceDir) === path.resolve(repoRoot)) {
			throw new Error(
				"MCP smoke harness refuses the real workspace IPC endpoint",
			);
		}
		this.isolationDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-mcp-isolation-"),
		);
		this.scannerTempDir = path.join(this.isolationDir, "scanner-tmp");
		fs.mkdirSync(this.scannerTempDir, { recursive: true });
		const developerConfig = path.join(this.isolationDir, "developer.json");
		if (options.developerTools)
			fs.writeFileSync(developerConfig, DEVELOPER_TOOLS_CONFIG);
		const env = {
			...process.env,
			...(options.developerTools
				? { PI_LENS_CONFIG_PATH: developerConfig }
				: {}),
			PILENS_DATA_DIR:
				options.env?.PILENS_DATA_DIR ?? path.join(this.isolationDir, "data"),
			PI_LENS_HOME:
				options.env?.PI_LENS_HOME ?? path.join(this.isolationDir, "home"),
			...options.env,
			PI_LENS_TEST_SCANNER_TMPDIR: this.scannerTempDir,
			PI_LENS_TEST_SCANNER_HARNESS: "1",
		};
		if (
			path.resolve(env.PILENS_DATA_DIR) ===
			path.join(path.resolve(repoRoot), ".pi-lens")
		) {
			throw new Error("MCP smoke harness refuses the real project data root");
		}
		this.child = spawn(
			process.execPath,
			[serverJs, `--cwd=${this.workspaceDir}`],
			{
				stdio: ["pipe", "pipe", "pipe"],
				env,
			},
		);
		this.child.stderr.setEncoding("utf8");
		this.child.stderr.on("data", (chunk: string) => {
			this.stderr += chunk;
		});
		this.child.stdout.setEncoding("utf8");
		this.child.stdout.on("data", (chunk: string) => {
			this.buffer += chunk;
			let nl = this.buffer.indexOf("\n");
			while (nl !== -1) {
				const line = this.buffer.slice(0, nl).trim();
				this.buffer = this.buffer.slice(nl + 1);
				if (line) {
					const msg = JSON.parse(line) as Record<string, unknown>;
					const id = msg.id as number | undefined;
					if (typeof id === "number" && this.pending.has(id)) {
						this.pending.get(id)?.(msg);
						this.pending.delete(id);
					}
				}
				nl = this.buffer.indexOf("\n");
			}
		});
	}

	/** Everything the server has written to stderr so far. */
	stderrText(): string {
		return this.stderr;
	}

	/** Resolve with the server's stderr once it contains `text`; reject at the
	 *  deadline or when the server exits first. */
	waitForStderr(
		text: string,
		timeoutMs = this.defaultTimeoutMs,
	): Promise<string> {
		return new Promise((resolve, reject) => {
			const done = (error?: Error): void => {
				clearTimeout(timer);
				this.child.stderr.off("data", check);
				this.child.off("exit", exited);
				if (error) reject(error);
				else resolve(this.stderr);
			};
			const check = (): void => {
				if (this.stderr.includes(text)) done();
			};
			const exited = (): void =>
				done(new Error(`server exited before stderr had: ${text}`));
			const timer = setTimeout(
				() => done(new Error(`timeout waiting for stderr: ${text}`)),
				timeoutMs,
			);
			this.child.stderr.on("data", check);
			this.child.once("exit", exited);
			check();
		});
	}

	/** The harness-owned root the child's scanner report directories land in. */
	scannerReportRoot(): string {
		return this.scannerTempDir;
	}

	request(
		id: number,
		method: string,
		params?: unknown,
		timeoutMs = this.defaultTimeoutMs,
	): Promise<Record<string, unknown>> {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error(`timeout: ${method}`)),
				timeoutMs,
			);
			this.pending.set(id, (msg) => {
				clearTimeout(timer);
				resolve(msg);
			});
			this.child.stdin.write(
				`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
			);
		});
	}

	/** Send several requests in ONE stdin write, so the server reads them from
	 *  one chunk (a write under PIPE_BUF arrives whole). */
	pipelinedRequests(
		requests: { id: number; method: string; params?: unknown }[],
		timeoutMs = this.defaultTimeoutMs,
	): Promise<Record<string, unknown>[]> {
		const responses = requests.map(
			({ id, method }) =>
				new Promise<Record<string, unknown>>((resolve, reject) => {
					const timer = setTimeout(
						() => reject(new Error(`timeout: ${method}`)),
						timeoutMs,
					);
					this.pending.set(id, (msg) => {
						clearTimeout(timer);
						resolve(msg);
					});
				}),
		);
		this.child.stdin.write(
			requests
				.map((request) => `${JSON.stringify({ jsonrpc: "2.0", ...request })}\n`)
				.join(""),
		);
		return Promise.all(responses);
	}

	notify(method: string, params?: unknown): void {
		this.child.stdin.write(
			`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`,
		);
	}

	closeInput(): Promise<void> {
		return new Promise((resolve) => {
			this.child.once("exit", () => resolve());
			this.child.stdin.end();
		});
	}

	/** SIGKILL the server and wait for it to exit, with no endpoint cleanup: the
	 *  non-graceful end that leaves the server's socket file behind (#4353). */
	kill(): Promise<void> {
		return new Promise((resolve) => {
			if (this.child.exitCode !== null || this.child.signalCode !== null)
				return resolve();
			this.child.once("exit", () => resolve());
			this.child.kill("SIGKILL");
		});
	}

	dispose(): void {
		const endpoints = [
			ipcPathForCwd(this.workspaceDir),
			diagnosticsIpcPathForCwd(this.workspaceDir, this.child.pid ?? 0),
		].flatMap((endpoint) => [endpoint, boundUnixSocketPath(endpoint)]);
		const cleanup = (): void => {
			for (const endpoint of endpoints) {
				try {
					fs.rmSync(endpoint, { force: true });
				} catch {
					// Best effort: the server may never have bound (early exit).
				}
			}
		};
		this.child.stdin.end();
		// The harness is teardown-only. Force the child down so its exit cleanup
		// runs before Vitest can terminate this worker. The whole tree: the server's
		// own children outlive a plain SIGKILL and keep writing under PI_LENS_HOME
		// while the removal below runs (#4081).
		killProcessTree(this.child);
		// The server binds a stable per-workspace socket (clients/mcp/ipc.ts).
		// Unlink before and after child exit: kill() is asynchronous, and the
		// child can finish binding after the first cleanup (#2912).
		cleanup();
		this.child.once("exit", cleanup);
		if (!this.workspaceDir || this.workspaceDir !== process.cwd()) {
			removeTempDirSync(this.workspaceDir);
		}
		removeTempDirSync(this.isolationDir);
	}
}
