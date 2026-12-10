// flake-shape: real-process-spawn — the claim is what the real MCP host's language server receives (didOpen/didClose, shutdown); only the real child and its trace can show it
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
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { setupTestEnvironment } from "../clients/test-utils.js";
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
function fakeServerShim(dir: string) {
	const trace = path.join(dir, "server.trace");
	const shim = path.join(dir, "server.mjs");
	fs.writeFileSync(
		shim,
		[
			'process.env.FAKE_LSP_NO_DIAGNOSTIC_PROVIDER = "1";',
			'process.env.FAKE_LSP_PUSH_DIAGNOSTIC = "1";',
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
const IDLE_WINDOW_MS = 61_000;

function residentRustWorkspace(prefix: string) {
	const env = setupTestEnvironment(prefix);
	const { shim, wire } = fakeServerShim(env.tmpDir);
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

describe.skipIf(process.platform === "win32")(
	"resident indexer release through the MCP host (#5700)",
	() => {
		it("releases a resident server after the session idles, with no turn end ever sent", async () => {
			const { env, file, binDir, wire } = residentRustWorkspace(
				"pi-lens-mcp-5700-idle-",
			);
			const child = new McpHarness({
				cwd: env.tmpDir,
				env: {
					PATH: [binDir, process.env.PATH ?? ""].join(path.delimiter),
					PI_SUBAGENT_CHILD: "1",
					PI_LENS_LENS_DIAGNOSTICS_FULL_TIMEOUT_MS: "1000",
					PI_LENS_LSP_BUDGET_IDLE_TIMEOUT_MS: "1000",
				},
			});
			const diagnose = (id: number) =>
				child.request(id, "tools/call", {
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
	},
);
