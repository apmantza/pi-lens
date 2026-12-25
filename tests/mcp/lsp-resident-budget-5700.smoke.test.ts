// flake-shape: real-process-spawn — the claim is what the real MCP host's language server receives (didOpen/didClose, shutdown); only the real child and its trace can show it
// flake-shape: raw-timer-wait — the second call must start inside the last seconds of a real idle window, and the analyze case must read the trace past the end of a window; both windows run on a timer inside the MCP child, so only a real wait of that length reaches the boundary, and no fake clock reaches a child process's timers
// flake-shape: ungoverned-wait-for — the idle release lands on the server's own timer in the MCP child, so the read waits on the shutdown line with a real-clock deadline (shape 86), never a turn count
/**
 * #5700 through the real MCP host.
 *
 * Recurrences this file prevents:
 * - B1: the MCP host kept every document it ever touched open on the server.
 *   Probed 2026-11-19: 100 files touched once each, `didOpen=100 didClose=0`.
 * - B2/B3: the MCP host has no session idle reset, and a server declared
 *   `unmeasured` (every config-declared server, and 32 built-ins) armed no
 *   per-client idle timer, so such a server lived as long as the MCP process.
 * - The remainder: the five `resident` indexers (rust, kotlin, powershell,
 *   expert, svelte) are exempt from the per-client timer, so the session idle
 *   reset is their only release, and the MCP host armed it only inside
 *   `pilens_turn_end`. A client that only reads diagnostics kept them for the
 *   life of the process. That case drives the real `rust` declaration:
 *   `rust-analyzer` resolves from a PATH directory that shadows any real
 *   install, where a shim runs the fake server. An override or a
 *   `.pi-lens/lsp.json` entry would reset the policy to `unmeasured` and lose
 *   the claim.
 *
 * The server is `tests/fixtures/fake-lsp-server.mjs`, declared through the
 * project's `.pi-lens/lsp.json` the way a user declares one. The cap and the
 * idle window are the registry's two env knobs, lowered for the test.
 */
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { boundUnixSocketPath, ipcPathForCwd } from "../../clients/mcp/ipc.js";
import { setupTestEnvironment } from "../clients/test-utils.js";
import { ambientSocketNameIsShared } from "../support/socket-identity.js";
import { McpHarness } from "./harness.js";

const IDLE_MS = 1_500;

/** The server's trace is the only place a release shows (the MCP child's idle
 *  timers expose no awaitable), so the read polls it to a real-clock deadline. */
const untilShutdown = (wire: () => string[], timeoutMs: number) =>
	vi.waitFor(() => expect(wire()).toContain("shutdown"), {
		timeout: timeoutMs,
		interval: 250,
	});

/** The fake server behind a node entry point that traces what it receives. */
function fakeServerShim(dir: string, serverEnv: readonly string[] = []) {
	const trace = path.join(dir, "server.trace");
	const shim = path.join(dir, "server.mjs");
	fs.writeFileSync(
		shim,
		[
			'process.env.FAKE_LSP_NO_DIAGNOSTIC_PROVIDER = "1";',
			'process.env.FAKE_LSP_PUSH_DIAGNOSTIC = "1";',
			...serverEnv,
			`process.env.FAKE_LSP_TRACE_FILE = ${JSON.stringify(trace)};`,
			`await import(${JSON.stringify(new URL("../fixtures/fake-lsp-server.mjs", import.meta.url).href)});`,
			"",
		].join("\n"),
	);
	/** Every message the server read, as `<method>`. */
	const wire = () =>
		fs.existsSync(trace)
			? fs
					.readFileSync(trace, "utf8")
					.split("\n")
					.flatMap((line) => /^recv (\S+)/.exec(line)?.slice(1, 2) ?? [])
			: [];
	return { shim, wire };
}

function luaWorkspace(prefix: string) {
	const env = setupTestEnvironment(prefix);
	const { shim, wire } = fakeServerShim(env.tmpDir);
	fs.writeFileSync(path.join(env.tmpDir, ".luarc.json"), "{}\n");
	fs.mkdirSync(path.join(env.tmpDir, ".pi-lens"), { recursive: true });
	fs.writeFileSync(
		path.join(env.tmpDir, ".pi-lens", "lsp.json"),
		JSON.stringify({
			servers: {
				emmylua: {
					name: "budget probe server",
					extensions: [".lua"],
					command: process.execPath,
					args: [shim],
					rootMarkers: [".luarc.json"],
				},
			},
			disabledServers: ["lua", "ast-grep", "typos", "opengrep"],
		}),
	);
	const files = Array.from({ length: 4 }, (_, i) => {
		const file = path.join(env.tmpDir, `probe-${i}.lua`);
		fs.writeFileSync(file, `local value${i} = ${i}\n`);
		return file;
	});
	return { env, files, wire };
}

/** Session idle window of the MCP child: its 60 s sweep margin plus the 1 s the
 *  two knobs below leave, on the subagent (shortened) path. */
const PRODUCTION_WINDOW_MS = 61_000;
/** What that one timer waits here. The preload below shortens it inside the real
 *  child; every arm, reset and release stays production's own. */
const IDLE_WINDOW_MS = 12_000;

/** A `--import` preload that maps the 61 s timer to {@link IDLE_WINDOW_MS}. */
function shortWindowPreload(dir: string): string {
	const file = path.join(dir, "short-window.mjs");
	fs.writeFileSync(
		file,
		[
			"const real = globalThis.setTimeout;",
			"globalThis.setTimeout = Object.assign(",
			`	(fn, ms, ...args) => real(fn, ms === ${PRODUCTION_WINDOW_MS} ? ${IDLE_WINDOW_MS} : ms, ...args),`,
			"	real,",
			");",
			"",
		].join("\n"),
	);
	return pathToFileURL(file).href;
}

function residentRustWorkspace(
	prefix: string,
	serverEnv: readonly string[] = [],
) {
	const env = setupTestEnvironment(prefix);
	const { shim, wire } = fakeServerShim(env.tmpDir, serverEnv);
	const binDir = path.join(env.tmpDir, "shim-bin");
	fs.mkdirSync(binDir);
	const bin = path.join(binDir, "rust-analyzer");
	fs.writeFileSync(
		bin,
		`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(shim)} "$@"\n`,
	);
	fs.chmodSync(bin, 0o755);
	fs.writeFileSync(
		path.join(env.tmpDir, "Cargo.toml"),
		'[package]\nname = "probe"\nversion = "0.0.0"\nedition = "2021"\n',
	);
	fs.mkdirSync(path.join(env.tmpDir, "src"));
	const file = path.join(env.tmpDir, "src", "main.rs");
	fs.writeFileSync(file, "fn main() {}\n");
	return { env, file, binDir, wire };
}

describe("LSP resident budget through the MCP host (#5700)", () => {
	it("caps open documents and releases an idle config-declared server", async () => {
		const { env, files, wire } = luaWorkspace("pi-lens-mcp-5700-");
		const child = new McpHarness({
			cwd: env.tmpDir,
			env: {
				PI_LENS_LSP_OPEN_DOCUMENT_CAP: "2",
				PI_LENS_LSP_IDLE_EVICT_MS: String(IDLE_MS),
				PI_LENS_EPHEMERAL_LSP_IDLE_EVICT_MS: String(IDLE_MS),
			},
		});
		try {
			for (const [index, file] of files.entries()) {
				await child.request(5700 + index, "tools/call", {
					name: "pilens_diagnostics",
					arguments: {
						source: "lsp",
						scope: "paths",
						paths: [file],
						serverScope: "primary",
						waitMs: 3000,
						severity: "all",
					},
				});
			}
			const methods = wire();
			// Pre-#5700: four didOpens and no didClose.
			expect(methods.filter((m) => m === "textDocument/didOpen")).toHaveLength(
				4,
			);
			expect(methods.filter((m) => m === "textDocument/didClose")).toHaveLength(
				2,
			);

			// Pre-#5700 the server was never released: no shutdown, ever.
			await untilShutdown(wire, IDLE_MS + 15_000);
		} finally {
			child.dispose();
			env.cleanup();
		}
	}, 60_000);
});

/** The MCP child over a resident-rust workspace, on the shortened (subagent)
 *  idle window. */
function residentChild(workspace: ReturnType<typeof residentRustWorkspace>) {
	return new McpHarness({
		cwd: workspace.env.tmpDir,
		env: {
			PATH: [workspace.binDir, process.env.PATH ?? ""].join(path.delimiter),
			PI_SUBAGENT_CHILD: "1",
			NODE_OPTIONS: `--import=${shortWindowPreload(workspace.env.tmpDir)}`,
			PI_LENS_LENS_DIAGNOSTICS_FULL_TIMEOUT_MS: "1000",
			PI_LENS_LSP_BUDGET_IDLE_TIMEOUT_MS: "1000",
			// The warm route's staleness gate answers an error when the build trails
			// its source, which would mask the route the analyze case drives.
			PI_LENS_WARM_STALENESS_CHECK: "0",
		},
	});
}

const diagnoseParams = (file: string, waitMs: number) => ({
	name: "pilens_diagnostics",
	arguments: {
		source: "lsp",
		scope: "paths",
		paths: [file],
		serverScope: "primary",
		waitMs,
		severity: "all",
	},
});

/** A `pilens_turn_end` with no files. On master the turn end is the only arm of
 *  the idle window, so sending one first leaves the window pending when the
 *  case's call enters; without it the pre-fix tree never has a window to reset
 *  and the case passes there (#5700 review r3 F11). */
async function turnEnd(child: McpHarness, id: number, cwd: string) {
	const response = await child.request(id, "tools/call", {
		name: "pilens_turn_end",
		arguments: { cwd },
	});
	expect(response.error).toBeUndefined();
}

/** One `analyze` request over the workspace socket, the way the PostToolUse
 *  hook bin sends it; resolves with the reply line. */
function askWarmAnalyze(
	endpoint: string,
	file: string,
	cwd: string,
): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = net.createConnection(boundUnixSocketPath(endpoint));
		socket.setEncoding("utf8");
		let reply = "";
		socket.on("connect", () =>
			socket.write(JSON.stringify({ file, cwd }) + "\n"),
		);
		socket.on("data", (chunk: string) => {
			reply += chunk;
		});
		socket.on("end", () => resolve(reply));
		socket.on("error", reject);
	});
}

describe.skipIf(process.platform === "win32")(
	"resident indexer release through the MCP host (#5700)",
	{ concurrent: true },
	() => {
		it("releases a resident server after the session idles, with no turn end ever sent", async () => {
			const workspace = residentRustWorkspace("pi-lens-mcp-5700-idle-");
			const { env, file, wire } = workspace;
			const child = residentChild(workspace);
			const diagnose = (id: number) =>
				child.request(id, "tools/call", diagnoseParams(file, 3000));
			try {
				await diagnose(5701);
				// The resident server is up and nothing has released it.
				expect(wire().filter((m) => m === "textDocument/didOpen")).toHaveLength(
					1,
				);
				expect(wire()).not.toContain("shutdown");

				// Pre-fix: no shutdown, ever; the server lived as long as the process.
				await untilShutdown(wire, IDLE_WINDOW_MS + 20_000);

				// The next call finds a cold service and spawns the server again.
				await diagnose(5702);
				expect(wire().filter((m) => m === "initialize")).toHaveLength(2);
			} finally {
				child.dispose();
				env.cleanup();
			}
		}, 150_000);

		// Recurrence (review r1 F6): the window was armed only when a call settled,
		// so a call that started inside its last seconds had the service reset under
		// it and returned `inconclusive` where the same call alone returns the
		// finding. The first call arms the window at once (a text file reaches no
		// server); the second starts 6 s before the window ends and holds 8 s.
		it("does not reset the service under a call that starts inside the idle window", async () => {
			const workspace = residentRustWorkspace("pi-lens-mcp-5700-mid-", [
				'process.env.FAKE_LSP_PUSH_DIAGNOSTIC = "0";',
				'process.env.FAKE_LSP_PUBLISH_SEQUENCE = "dirty";',
				'process.env.FAKE_LSP_PUBLISH_SEQUENCE_FIRST_MS = "8000";',
			]);
			const { env, file } = workspace;
			const notes = path.join(env.tmpDir, "notes.txt");
			fs.writeFileSync(notes, "no language server reads this\n");
			const child = residentChild(workspace);
			try {
				await turnEnd(child, 5710, env.tmpDir);
				await child.request(5711, "tools/call", diagnoseParams(notes, 3000));
				await new Promise((resolve) =>
					setTimeout(resolve, IDLE_WINDOW_MS - 6_000),
				);
				const reply = await child.request(
					5712,
					"tools/call",
					diagnoseParams(file, 30_000),
					60_000,
				);
				const text = JSON.stringify(reply);
				// Pre-fix: the reset landed 6 s into the call and it returned
				// "inconclusive: no language server answer arrived".
				expect(text).toContain("fake-indexing");
				expect(text).toContain("findings=1");
				expect(text).toContain("inconclusive=0");
			} finally {
				child.dispose();
				env.cleanup();
			}
		}, 150_000);

		// Recurrence (review r1 F1): the PostToolUse hook's warm `analyze` route
		// spawns the same resident server but never armed the idle window, so a
		// session that only sent analyze requests after its last tool call had the
		// server shut down one idle window after that call. The turn end is that last tool
		// call (it arms the window once). The server starts 6 s late, so the one
		// analyze request that follows spawns it and holds ~7 s, and the server is
		// live when the turn end's window ends. The check reads the trace 3 s
		// past that end, and the request's own arms must have moved the window by
		// then. Run time: about 15 s.
		it.skipIf(ambientSocketNameIsShared())(
			"keeps the server while only the hook's analyze route uses it",
			async () => {
				const workspace = residentRustWorkspace("pi-lens-mcp-5700-ipc-", [
					"await new Promise((resolve) => setTimeout(resolve, 6000));",
				]);
				const { env, file, wire } = workspace;
				const child = residentChild(workspace);
				try {
					await child.waitForStderr("warm side-channel listening at", 20_000);
					await turnEnd(child, 5720, env.tmpDir);
					const windowArmedAt = Date.now();
					const reply = await askWarmAnalyze(
						ipcPathForCwd(env.tmpDir),
						file,
						env.tmpDir,
					);
					// The quiet wait proves the absence of a shutdown; there is no event to
					// await when the idle reset must not happen.
					await new Promise((resolve) =>
						setTimeout(
							resolve,
							windowArmedAt + IDLE_WINDOW_MS + 3_000 - Date.now(),
						),
					);
					// Pre-fix: the window the turn end armed ended and the live
					// server got `shutdown`.
					expect(wire()).not.toContain("shutdown");
					expect(
						wire().filter((method) => method === "initialize"),
					).toHaveLength(1);
					expect(reply).toContain('"hasBlockers":true');
				} finally {
					child.dispose();
					env.cleanup();
				}
			},
			150_000,
		);
	},
);
