/**
 * #3310: an asynchronously-indexing push server publishes an EMPTY diagnostic
 * set on `didOpen` (before its whole-workspace index is warm) and the real set
 * once indexing ends. pi-lens's publish handler used to resolve the push wait
 * on the FIRST publish whatever it contained, so `lsp_diagnostics` reported a
 * file with an error as CLEAN — the false clean the wait policy exists to
 * prevent ("a timeout is *not* a false clean", docs/lsp-capability-matrix.md).
 *
 * These cases drive the REAL `lsp_diagnostics` handler, the real LSPService and
 * the real `PHPServer` registry entry — the server that carries the measured
 * `emptyFirstPublish: "indexing"` marker — over a real stdio JSON-RPC wire. The
 * fake server is launched THROUGH that production entry by putting an
 * executable `node_modules/.bin/intelephense` shim in each workspace, which is
 * the first candidate `nodeBinCandidates` resolves (clients/lsp/server.ts), so
 * the strategy lookup under test is the production one, keyed by the real
 * server id, not a hand-set flag.
 *
 * Each case gets its own workspace (hence its own client and its own one-shot
 * hold latch) and its own shim, which sets the wire sequence in its own
 * environment before importing the fixture — so four publish shapes are
 * exercised in one file without a process-wide knob.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	cleanupTestEnvironmentsDrained,
	setupTestEnvironment,
} from "../clients/test-utils.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";

const fakeServer = fileURLToPath(
	new URL("../fixtures/fake-lsp-server.mjs", import.meta.url),
);
// The fixture root goes through `setupTestEnvironment` rather than a raw
// `mkdtempSync`: the tmp-fixture hygiene gate's owner index is built by grepping
// tests/ for `setupTestEnvironment("<prefix>")`, so a raw root is BOTH
// unattributed (`owner: tests/unknown`) and un-swept, which is how this file
// leaked `pi-lens-3310-*` into /tmp on the #3310 round-1 head. The spawned
// servers hold these workspaces past the last assertion, so the removal is
// `cleanupTestEnvironmentsDrained` in `afterAll` — it keeps the root tracked
// while it drains them, then removes it on the last tick.
//
// PI_LENS_HOME is deliberately NOT repointed here. `tests/support/vitest-setup.ts`
// already pins a per-worker home and heartbeats an owner marker inside it, so a
// module-scope override both sends the LSP service's logs into a directory this
// file then deletes AND makes the worker read as dead to the hygiene sweep
// ("live owners: none") — the second half of that same leak.
const env = setupTestEnvironment("pi-lens-3310-");
const root = env.tmpDir;

const DIRTY_PHP = `<?php\nfunction greet(string $name): string\n{\n    return "Hello " . $undeclared;\n}\n`;

/**
 * A workspace whose `node_modules/.bin/intelephense` is the fake server,
 * pinned to one publish sequence. `composer.json` is what `PHPServer`'s root
 * detector keys on, so the workspace IS the LSP root and the shim is the first
 * launch candidate.
 */
function createWorkspace(
	name: string,
	sequence: string,
	gapMs = 250,
	firstMs = 50,
): string {
	const workspace = path.join(root, name);
	fs.mkdirSync(path.join(workspace, "node_modules", ".bin"), {
		recursive: true,
	});
	fs.writeFileSync(path.join(workspace, "composer.json"), "{}\n");
	const shim = path.join(workspace, "node_modules", ".bin", "intelephense");
	fs.writeFileSync(
		shim,
		[
			"#!/usr/bin/env node",
			// No pull provider: the measured intelephense shape, and what makes
			// this a PUSH-wait session rather than a Tier 1 pull-authoritative one.
			'process.env.FAKE_LSP_NO_DIAGNOSTIC_PROVIDER = "1";',
			`process.env.FAKE_LSP_PUBLISH_SEQUENCE = ${JSON.stringify(sequence)};`,
			`process.env.FAKE_LSP_PUBLISH_SEQUENCE_GAP_MS = ${JSON.stringify(String(gapMs))};`,
			// #3484: intelephense carries the reply-first fence marker; measured, it
			// answers the fence before it publishes, so the fake does too.
			`process.env.FAKE_LSP_PUBLISH_SEQUENCE_FIRST_MS = ${JSON.stringify(String(firstMs))};`,
			`import(${JSON.stringify(pathToFileURL(fakeServer).href)});`,
			"",
		].join("\n"),
	);
	fs.chmodSync(shim, 0o755);
	if (process.platform === "win32") {
		fs.writeFileSync(`${shim}.cmd`, `@node "%~dp0intelephense" %*\r\n`);
	}
	return workspace;
}

async function runDiagnostics(
	workspace: string,
	file: string,
	waitMs: number,
): Promise<{ text: string; details: Record<string, unknown> }> {
	const config = await import("../../clients/lsp/config.js");
	await config.initLSPConfig(workspace);
	const { createLspDiagnosticsTool } =
		await import("../../tools/lsp-diagnostics.js");
	const result = (await createLspDiagnosticsTool().execute(
		"probe-3310",
		{ path: file, waitMs, serverScope: "primary" },
		undefined,
		null,
		{ cwd: workspace },
	)) as {
		content: Array<{ text?: string }>;
		details?: Record<string, unknown>;
	};
	return {
		text: String(result.content[0]?.text),
		details: result.details ?? {},
	};
}

describe("#3310 empty first publish from an indexing push server", () => {
	let service: { shutdown: () => Promise<void> } | undefined;

	beforeAll(async () => {
		// Host-boundary stub: this fixture intentionally launches the project-local
		// PHP shim in a project pi has trusted. The #4248 trust gate otherwise
		// correctly refuses the shim before the #3310 wait-policy witness runs.
		setProjectTrustState("trusted");
		const lsp = await import("../../clients/lsp/index.js");
		service = lsp.getLSPService();
	});

	afterAll(async () => {
		// The spawned servers hold the workspaces (and PI_LENS_HOME's log writers
		// sit under the same root), so the service teardown is the drain that has
		// to finish before the root can be removed for good.
		await cleanupTestEnvironmentsDrained("pi-lens-3310-", {
			beforeDrain: async () => {
				await service?.shutdown();
			},
		});
		resetProjectTrust();
	});

	it("reports the finding the indexing server publishes after its empty first push", async () => {
		const workspace = createWorkspace("dirty", "empty,dirty");
		const file = path.join(workspace, "bad.php");
		fs.writeFileSync(file, DIRTY_PHP);

		const { text, details } = await runDiagnostics(workspace, file, 3000);

		expect(details.primaryDiagnosticsCount).toBe(1);
		expect(text).toContain("Primary LSP (php): 1 diagnostic.");
		expect(text).not.toContain("Primary LSP (php): confirmed clean.");
	});

	it("still confirms a clean file on the indexing server's second empty publish", async () => {
		const workspace = createWorkspace("clean", "empty,empty");
		const file = path.join(workspace, "ok.php");
		fs.writeFileSync(
			file,
			`<?php\nfunction ok(string $name): string\n{\n    return "Hello " . $name;\n}\n`,
		);

		const { text, details } = await runDiagnostics(workspace, file, 3000);

		// The affirmative clean comes from the server's own post-index publish,
		// so it is a confirmed clean, never a timeout.
		expect(details.primaryDiagnosticsCount).toBe(0);
		expect(text).toContain("Primary LSP (php): confirmed clean.");
		expect(text).not.toContain("check timed out");
	});

	// #3484: if the first publish ever lands before the fence reply (didOpen
	// order is not measured), the fence drops it. That dropped publish is the
	// one the hold skips; holding the next one too swallowed the real answer.
	it("spends the hold on a publish the diagnostics fence dropped", async () => {
		const workspace = createWorkspace("fenced", "empty,empty", 250, 0);
		const file = path.join(workspace, "fenced.php");
		fs.writeFileSync(
			file,
			`<?php\nfunction ok(string $name): string\n{\n    return "Hello " . $name;\n}\n`,
		);

		const { text } = await runDiagnostics(workspace, file, 3000);

		expect(text).toContain("Primary LSP (php): confirmed clean.");
		expect(text).not.toContain("check timed out");
	});

	it("honours an empty publish that clears an earlier non-empty one inside the debounce window", async () => {
		// The publish that CLEARS a finding arrives while the non-empty one is
		// still in its debounce window, so no push is cached yet and the clearing
		// publish is the client's second publication for a document with no cache
		// entry — the arrival order the hold must not swallow.
		const workspace = createWorkspace("cleared", "dirty,empty", 0);
		const file = path.join(workspace, "fixed.php");
		fs.writeFileSync(file, DIRTY_PHP);

		const { text, details } = await runDiagnostics(workspace, file, 3000);

		expect(details.primaryDiagnosticsCount).toBe(0);
		expect(text).toContain("Primary LSP (php): confirmed clean.");
	});

	it("holds at most one publish per session, so a later touch resolves on an empty publish", async () => {
		const workspace = createWorkspace("oneshot", "empty");
		const file = path.join(workspace, "lonely.php");
		fs.writeFileSync(file, DIRTY_PHP);

		// The only publish is the held one, so this touch has no answer and must
		// report the honest timeout — never a clean bill of health. The explicit
		// wait is floored at php's 8000 ms aggregate (#5306); the flat env cap
		// keeps this touch at 800 ms of real time.
		vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "800");
		try {
			const first = await runDiagnostics(workspace, file, 800);
			expect(first.text).toContain("check timed out");
			expect(first.text).not.toContain("Primary LSP (php): confirmed clean.");
		} finally {
			vi.unstubAllEnvs();
		}

		// The hold is one-shot: the index has now had a full budget to build, so
		// the next touch's empty publish resolves the wait as before.
		fs.writeFileSync(file, `${DIRTY_PHP}// edited\n`);
		const second = await runDiagnostics(workspace, file, 3000);
		expect(second.text).toContain("Primary LSP (php): confirmed clean.");
		expect(second.text).not.toContain("check timed out");
	});

	/**
	 * #6050: fsautocomplete publishes `[]` for a script BEFORE it type checks it,
	 * on every open and every edit, and then sends `fsharp/documentAnalyzed` after
	 * the real set. These cells replay recorded runs of fsautocomplete 0.87.0
	 * through the same handler, service and wire.
	 */
	describe("#6050 fsautocomplete's empty publish before it checks a script", () => {
		const recorded = JSON.parse(
			fs.readFileSync(
				new URL(
					"../fixtures/lsp-wait-measurements/fsharp-script-6050.json",
					import.meta.url,
				),
				"utf8",
			),
		) as { cells: Record<string, unknown[][]> };
		const trace = (cell: string) => {
			const run = recorded.cells[cell]?.[0];
			if (!run) throw new Error(`no recorded cell ${cell}`);
			return run;
		};

		/** A workspace whose fsharp server replays `steps`, one per open or edit. */
		function createScriptWorkspace(
			name: string,
			steps: unknown[][],
			project: boolean,
		): string {
			const workspace = path.join(root, name);
			fs.mkdirSync(path.join(workspace, ".pi-lens"), { recursive: true });
			if (project)
				fs.writeFileSync(
					path.join(workspace, "app.fsproj"),
					'<Project Sdk="Microsoft.NET.Sdk" />\n',
				);
			const stepsFile = path.join(workspace, "trace.json");
			fs.writeFileSync(stepsFile, JSON.stringify(steps));
			const shim = path.join(workspace, "fsharp-server.mjs");
			fs.writeFileSync(
				shim,
				[
					'process.env.FAKE_LSP_NO_DIAGNOSTIC_PROVIDER = "1";',
					`process.env.FAKE_LSP_REPLAY_TRACE = ${JSON.stringify(stepsFile)};`,
					`import(${JSON.stringify(pathToFileURL(fakeServer).href)});`,
					"",
				].join("\n"),
			);
			fs.writeFileSync(
				path.join(workspace, ".pi-lens", "lsp.json"),
				JSON.stringify({
					serverOverrides: {
						fsharp: { command: [process.execPath, shim] },
					},
				}),
			);
			return workspace;
		}

		const CLEAN = "Primary LSP (fsharp): confirmed clean.";
		const FOUND = "Primary LSP (fsharp): 1 diagnostic.";
		const check = async (workspace: string, name: string, text: string) => {
			const file = path.join(workspace, name);
			fs.writeFileSync(file, text);
			return (await runDiagnostics(workspace, file, 5000)).text;
		};

		it.each([
			["a loose script", false, "loose-err: open a err"],
			["a script beside a project", true, "proj-script: open script err"],
		])(
			"%s with a type error: the first check reports it",
			async (_name, project, cell) => {
				const workspace = createScriptWorkspace(
					`fs-cold-${project}`,
					[trace(cell)],
					project,
				);
				const text = await check(workspace, "tool.fsx", "let a: int = 1.0\n");
				expect(text).toContain(FOUND);
				expect(text).toContain("replayed type error");
				expect(text).not.toContain("confirmed clean");
			},
		);

		it("every later check of the client waits for its own answer too", async () => {
			// The one publish per client that `emptyFirstPublish` holds is spent by
			// the first check, so it read the second file and the edit clean.
			const workspace = createScriptWorkspace(
				"fs-later",
				[
					trace("loose-err: 3rd file c clean"),
					trace("slow: open big err"),
					trace("slow: break big"),
				],
				true,
			);
			expect(await check(workspace, "a.fsx", "let a = 1\n")).toContain(CLEAN);
			expect(
				await check(workspace, "b.fsx", "let b: int = 1.0\n"),
				"second file of the client",
			).toContain(FOUND);
			expect(
				await check(workspace, "a.fsx", "let a: int = 1.0\n"),
				"clean file broken by an edit",
			).toContain(FOUND);
		});

		it("a clean project file reads clean on the answer, not at the budget", async () => {
			// The overcorrection guard: a hold that a clean file never releases
			// costs every clean F# check the whole 5000 ms budget.
			const workspace = createScriptWorkspace(
				"fs-project",
				[
					trace("proj-err: 2nd Lib.fs clean"),
					trace("proj-clean: edit Lib clean"),
				],
				true,
			);
			const first = await check(workspace, "Lib.fs", "module Lib\n");
			const second = await check(workspace, "Lib.fs", "module Lib\n// x\n");
			expect(first).toContain(CLEAN);
			expect(second).toContain(CLEAN);
			expect(first + second).not.toContain("check timed out");
		});

		it("a script whose check never finishes reads timed out, never clean", async () => {
			const workspace = createScriptWorkspace(
				"fs-unfinished",
				[[{ atMs: 10, publish: 0 }]],
				true,
			);
			vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "800");
			try {
				const text = await check(workspace, "a.fsx", "let a = 1\n");
				expect(text).toContain("check timed out");
				expect(text).not.toContain(CLEAN);
			} finally {
				vi.unstubAllEnvs();
			}
		});
	});

	/**
	 * #6722: `lake serve` publishes `[]` before it has checked the file. These
	 * cells replay recorded runs through the same handler, service and wire.
	 */
	describe("#6722 Lean's empty publish before it checks a file", () => {
		const recorded = JSON.parse(
			fs.readFileSync(
				new URL(
					"../fixtures/lsp-wait-measurements/lean-6722.json",
					import.meta.url,
				),
				"utf8",
			),
		) as { cells: Record<string, Array<Array<Record<string, unknown>>>> };

		async function check(name: string, cell: string): Promise<string> {
			const workspace = path.join(root, name);
			fs.mkdirSync(path.join(workspace, ".pi-lens"), { recursive: true });
			fs.writeFileSync(path.join(workspace, "lakefile.lean"), "import Lake\n");
			const stepsFile = path.join(workspace, "trace.json");
			// The recorded versions are the recorder's; the replay uses the send's.
			const events = recorded.cells[cell]?.[0]?.map(
				({ version: _recorded, ...event }) => event,
			);
			fs.writeFileSync(stepsFile, JSON.stringify([events]));
			const shim = path.join(workspace, "lean-server.mjs");
			fs.writeFileSync(
				shim,
				[
					'process.env.FAKE_LSP_NO_DIAGNOSTIC_PROVIDER = "1";',
					`process.env.FAKE_LSP_REPLAY_TRACE = ${JSON.stringify(stepsFile)};`,
					`import(${JSON.stringify(pathToFileURL(fakeServer).href)});`,
					"",
				].join("\n"),
			);
			fs.writeFileSync(
				path.join(workspace, ".pi-lens", "lsp.json"),
				JSON.stringify({
					serverOverrides: { lean: { command: [process.execPath, shim] } },
				}),
			);
			const file = path.join(workspace, "Main.lean");
			fs.writeFileSync(file, "def wrong : Nat := 1\n");
			return (await runDiagnostics(workspace, file, 5000)).text;
		}

		it("a cold open whose error arrives seconds after `[]` reports it", async () => {
			const text = await check("lean-slow", "cold slow: open slow broken");
			expect(text).toContain("Primary LSP (lean): 1 diagnostic.");
			expect(text).not.toContain("confirmed clean");
		});

		it("a cold open of a clean file reads clean on the check's end", async () => {
			const text = await check("lean-clean", "cold clean: open clean");
			expect(text).toContain("Primary LSP (lean): confirmed clean.");
		});
	});
});
