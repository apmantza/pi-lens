// mutation-lane: exclude
/**
 * Auto session_start visibility + self-heal smoke (#544).
 *
 * `PI_LENS_MCP_AUTO_SESSION=1` makes the MCP server self-trigger session_start
 * on `initialize` so a long-lived connection warms without a separate
 * SessionStart-hook process. Two gaps this covers:
 *
 *   1. Visibility — `pilens_health` must report whether auto-session actually
 *      ran for this connection (attempted/succeeded/firedAt/error), not just
 *      log to stderr where Claude Code never surfaces it.
 *   2. Self-heal — if auto-session hasn't succeeded by the time the first
 *      `tools/call` lands, the server must retry it there too, so a stale
 *      process / thrown-before-complete scenario doesn't stay cold forever.
 *
 * Drives the real stdio JSON-RPC transport against a tiny synthetic project
 * (like module-report.smoke.test.ts) so session_start's background scans stay
 * cheap. Requires `npm run build` first.
 */

import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { McpHarness } from "./harness.js";

interface AutoSessionShape {
	attempted: boolean;
	succeeded: boolean;
	firedAt: string | null;
	error: string | null;
}

function textOf(res: Record<string, unknown>): string {
	return (res.result as { content: { text: string }[] }).content[0].text;
}

function healthPayload(res: Record<string, unknown>): {
	autoSession: AutoSessionShape | null;
} {
	const text = textOf(res);
	return JSON.parse(
		text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1),
	) as { autoSession: AutoSessionShape | null };
}

function makeTinyProject(prefix: string): string {
	const dir = mkdtempSync(path.join(tmpdir(), prefix));
	writeFileSync(
		path.join(dir, "a.ts"),
		["export function foo(): number {", "  return 1;", "}", ""].join("\n"),
	);
	return dir;
}

async function waitForHealth(
	harness: McpHarness,
	nextId: () => number,
	predicate: (autoSession: AutoSessionShape | null) => boolean,
	timeoutMs = 20_000,
): Promise<AutoSessionShape | null> {
	const deadline = Date.now() + timeoutMs;
	let last: AutoSessionShape | null = null;
	while (Date.now() < deadline) {
		const res = await harness.request(nextId(), "tools/call", {
			name: "pilens_health",
			arguments: {},
		});
		last = healthPayload(res).autoSession;
		if (predicate(last)) return last;
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	return last;
}

describe("MCP auto session_start visibility (PI_LENS_MCP_AUTO_SESSION unset)", () => {
	let harness: McpHarness;
	let projectDir: string;

	beforeAll(async () => {
		projectDir = makeTinyProject("pi-lens-mcp-autosession-off-");
		harness = new McpHarness({ developerTools: true, cwd: projectDir });
		await harness.request(1, "initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "smoke-test", version: "0" },
		});
		harness.notify("notifications/initialized");
	});

	afterAll(() => {
		harness.dispose();
		rmSync(projectDir, { recursive: true, force: true });
	});

	it("reports autoSession: null when the feature is off", async () => {
		const res = await harness.request(2, "tools/call", {
			name: "pilens_health",
			arguments: {},
		});
		expect(healthPayload(res).autoSession).toBeNull();
	}, 25_000);
});

describe("MCP auto session_start (PI_LENS_MCP_AUTO_SESSION=1)", () => {
	let harness: McpHarness;
	let projectDir: string;
	let nextId = 1;

	beforeAll(() => {
		projectDir = makeTinyProject("pi-lens-mcp-autosession-on-");
		harness = new McpHarness({
			developerTools: true,
			cwd: projectDir,
			env: { PI_LENS_MCP_AUTO_SESSION: "1" },
		});
	});

	afterAll(() => {
		harness.dispose();
		rmSync(projectDir, { recursive: true, force: true });
	});

	it("fires session_start on initialize and pilens_health reflects success", async () => {
		await harness.request(nextId++, "initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "smoke-test", version: "0" },
		});
		harness.notify("notifications/initialized");

		const state = await waitForHealth(
			harness,
			() => nextId++,
			(s) => s !== null && s.attempted && (s.succeeded || s.error !== null),
		);

		expect(state).not.toBeNull();
		expect(state?.attempted).toBe(true);
		expect(state?.firedAt).toBeTruthy();
		// Real session_start against a tiny scratch project should succeed; if
		// this ever flakes to an error, the message is asserted below so a
		// genuine regression is visible instead of silently passing.
		expect(state?.succeeded).toBe(true);
		expect(state?.error).toBeNull();
	}, 30_000);
});

// #6568: the once-only notice was claimed by a session start whose reply nobody
// reads (the automatic one, or one cut by its wall), so no user ever saw it.
describe("MCP notice that the project folder holds no data (#6568)", () => {
	const NOTICE = "no longer uses the project's .pi-lens folder";
	const started: McpHarness[] = [];
	const dirs: string[] = [];

	afterAll(() => {
		for (const harness of started) harness.dispose();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	function oldDataProject(prefix: string): { cwd: string; home: string } {
		const cwd = makeTinyProject(prefix);
		mkdirSync(path.join(cwd, ".pi-lens", "cache"), { recursive: true });
		const home = mkdtempSync(path.join(tmpdir(), `${prefix}home-`));
		dirs.push(cwd, home);
		return { cwd, home };
	}

	async function serve(
		project: { cwd: string; home: string },
		env: Record<string, string> = {},
	): Promise<McpHarness> {
		const harness = new McpHarness({
			developerTools: true,
			cwd: project.cwd,
			// The data directory must be the default one, under a private home.
			env: {
				HOME: project.home,
				USERPROFILE: project.home,
				PI_LENS_HOME: path.join(project.home, ".pi-lens"),
				PILENS_DATA_DIR: "",
				...env,
			},
		});
		started.push(harness);
		await harness.request(1, "initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "smoke-test", version: "0" },
		});
		harness.notify("notifications/initialized");
		return harness;
	}

	async function explicitStart(
		harness: McpHarness,
		id: number,
	): Promise<string> {
		return textOf(
			await harness.request(id, "tools/call", {
				name: "pilens_session_start",
				arguments: {},
			}),
		);
	}

	it("shows it in the first explicit start after the automatic one, once", async () => {
		const project = oldDataProject("pi-lens-mcp-notice-auto-");
		const first = await serve(project, { PI_LENS_MCP_AUTO_SESSION: "1" });
		await first.waitForStderr("auto session_start complete");

		expect(await explicitStart(first, 2)).toContain(NOTICE);
		expect(await explicitStart(first, 3)).not.toContain(NOTICE);
		const second = await serve(project);
		expect(await explicitStart(second, 2)).not.toContain(NOTICE);
	}, 60_000);

	// A `go` that answers after the five-second wall; a POSIX shell script.
	// An installed go is found by its absolute path and is never spawned, so the
	// server's preload hides those paths and the script on PATH is the probe.
	it.skipIf(process.platform === "win32")(
		"shows it in the reply of a start cut by its wall",
		async () => {
			const project = oldDataProject("pi-lens-mcp-notice-cut-");
			writeFileSync(path.join(project.cwd, "go.mod"), "module x\n\ngo 1.22\n");
			writeFileSync(
				path.join(project.cwd, "main.go"),
				"package main\n\nfunc main() {}\n",
			);
			const reached = path.join(project.home, "probe-reached");
			const finished = path.join(project.home, "probe-finished");
			const bin = path.join(project.home, "bin");
			mkdirSync(bin);
			writeFileSync(
				path.join(bin, "go"),
				`#!/bin/sh\n: > '${reached}'\nsleep 7\n: > '${finished}'\n`,
			);
			chmodSync(path.join(bin, "go"), 0o755);
			const preload = path.join(project.home, "no-installed-go.cjs");
			writeFileSync(
				preload,
				[
					'const fs = require("node:fs");',
					"const exists = fs.existsSync;",
					'const hidden = ["/usr/local/go/bin/go", "/usr/bin/go"];',
					"fs.existsSync = (p) => !hidden.includes(p) && exists(p);",
					'require("node:module").syncBuiltinESMExports();',
				].join("\n"),
			);
			const harness = await serve(project, {
				PATH: `${bin}${path.delimiter}${process.env.PATH}`,
				NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require "${preload}"`,
			});

			const reply = await explicitStart(harness, 2);

			// The start reached the slow step and replied while it still ran.
			expect(existsSync(reached)).toBe(true);
			expect(existsSync(finished)).toBe(false);
			expect(reply).toContain(NOTICE);
		},
		60_000,
	);
});
