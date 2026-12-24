// flake-shape: real-process-spawn — #6475: a CLI process that Node ends, a
// usage exit and the Windows notify pipeline: each verdict is a child's own.
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mergeWindowsEnvironment } from "../../clients/safe-spawn.js";
import { report } from "../../scripts/smoke-tools.mjs";
import { requireBuiltDist } from "../support/require-built-dist.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const GUARD = pathToFileURL(
	path.join(ROOT, "scripts", "lib", "settle-guard.mjs"),
).href;
const TIMEOUT_MS = 90_000;
const tmpDirs: string[] = [];
afterEach(() => {
	for (const dir of tmpDirs.splice(0))
		fs.rmSync(dir, { recursive: true, force: true });
});

function child(body: string) {
	return spawnSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`import { runUntilSettled, tracked } from ${JSON.stringify(GUARD)};\n${body}`,
		],
		{ encoding: "utf8", timeout: TIMEOUT_MS },
	);
}

describe("a harness run that ends early is red (#6475)", () => {
	beforeAll(() => requireBuiltDist(ROOT, "clients/lsp/index.js"));

	// Recurrence: `--lsp-gate` exited 0 with no report after the rust fixture in
	// every nightly since #6174 (run 50976778508): the progress-window wait is
	// on an unref'd timer and nothing else held the process.
	it.skipIf(process.platform === "win32")(
		"the real gate reaches its report past an unref'd LSP wait",
		() => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6475-"));
			tmpDirs.push(root);
			const bin = path.join(root, "bin");
			fs.mkdirSync(bin);
			const server = path.join(ROOT, "tests/fixtures/scripted-lsp-server.mjs");
			fs.writeFileSync(
				path.join(bin, "rust-analyzer"),
				`#!/bin/sh\n[ "$1" = --version ] && echo scripted && exit 0\nexec "${process.execPath}" "${server}"\n`,
				{ mode: 0o755 },
			);
			fs.writeFileSync(
				path.join(root, "lsp-handshake-census.json"),
				JSON.stringify({ rust: { state: "pass" } }),
			);
			const inherited = Object.fromEntries(
				Object.entries(process.env).filter(
					([k]) => !/^(PI_LENS_|PILENS_|VITEST)/.test(k),
				),
			) as Record<string, string>;
			const run = spawnSync(
				process.execPath,
				["scripts/smoke-tools.mjs", "--lsp-gate", "rust"],
				{
					cwd: ROOT,
					encoding: "utf8",
					timeout: TIMEOUT_MS,
					env: mergeWindowsEnvironment(inherited, {
						PATH: `${bin}${path.delimiter}${inherited.PATH}`,
						HOME: root,
						USERPROFILE: root,
						PI_LENS_HOME: root,
						PILENS_DATA_DIR: root,
					}),
				},
			);
			const out = `${run.stdout}\n${run.stderr}`;
			expect(out).toContain(
				"LSP clean-gate (lsp_diagnostics primary findings)",
			);
			expect(out).toMatch(/0 passed · 1 failed/);
			expect(out).toContain("LSP clean-gate census:");
			// The row is printed when it is decided, ahead of the table.
			expect(run.stdout.indexOf("✗  rust")).toBeGreaterThan(-1);
			expect(run.stdout.indexOf("✗  rust")).toBeLessThan(
				run.stdout.indexOf("LSP clean-gate (lsp_diagnostics"),
			);
			expect(run.status).toBe(1);
		},
		TIMEOUT_MS,
	);

	// Recurrence: the same exit 0 on any other early end.
	it("exits nonzero and names the fixture when the process ends mid-run", () => {
		const run = child(
			'runUntilSettled("h", async () => { for (const f of tracked([{ lang: "zig" }])) process.exit(0); return 0; });',
		);
		expect(run.status).toBe(1);
		expect(run.stderr).toContain("h ended before it finished");
		expect(run.stderr).toContain("was running: zig");
	});

	it("waits for a main() that awaits an unref'd timer and keeps its exit code", () => {
		const run = child(
			'runUntilSettled("h", async () => { await new Promise((r) => setTimeout(r, 50).unref()); console.log("done"); return 3; });',
		);
		expect(run.stdout).toContain("done");
		expect(run.status).toBe(3);
	});

	// Recurrence: a step killed by its runner read nothing about where it was.
	it.skipIf(process.platform === "win32")(
		"names the fixture when it is terminated",
		async () => {
			const proc = spawn(process.execPath, [
				"--input-type=module",
				"-e",
				`import { runUntilSettled, tracked } from ${JSON.stringify(GUARD)};\nrunUntilSettled("h", async () => { for (const f of tracked([{ lang: "nim" }])) { console.log("up"); await new Promise(() => {}); } });`,
			]);
			let stderr = "";
			proc.stderr.on("data", (d) => (stderr += d));
			proc.stdout.once("data", () => proc.kill("SIGTERM"));
			const code = await new Promise((r) => proc.on("close", r));
			expect(code).toBe(143);
			expect(stderr).toContain("was running: nim");
		},
		TIMEOUT_MS,
	);

	// Recurrence: 26 gate fixtures that never ran left no row, so nothing was red.
	it("turns a missing row and an empty report into named failures", () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			const rows = [
				{
					lang: "go",
					runner: "gopls",
					state: "pass" as const,
					detail: "",
					diags: 1,
				},
			];
			expect(
				report(rows, "t", {
					expected: [
						{ lang: "go", runner: "gopls" },
						{ lang: "go", runner: "gopls fixToClean" },
						{ lang: "nim" },
					],
				}),
			).toBe(2);
			expect(report([], "t")).toBe(1);
			const out = log.mock.calls.flat().join("\n");
			expect(out).toMatch(/✗ +go +gopls fixToClean .*produced no row/);
			expect(out).toMatch(/✗ +nim .*produced no row/);
		} finally {
			log.mockRestore();
		}
	});

	// Recurrence: PR #6478 F5, a usage refusal also claimed the run ended early.
	it("says nothing about an early end on a usage exit", () => {
		const run = spawnSync(
			process.execPath,
			["scripts/smoke-tools.mjs", "--format", "nosuchrow"],
			{
				cwd: ROOT,
				encoding: "utf8",
				timeout: TIMEOUT_MS,
				env: { ...process.env, PI_LENS_TEST_MODE: "1" },
			},
		);
		expect(run.stderr).toContain("No format fixtures matched: nosuchrow");
		expect(run.stderr).not.toContain("ended before it finished");
		expect(run.status).toBe(2);
	});

	// Recurrence: PR #6478 F4, a row is printed when decided and again in the
	// table, so the Windows issue listed it twice and `head` cut half the rows.
	it.skipIf(process.platform === "win32")(
		"lists each failing row once in the Windows drift issue",
		() => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6475-"));
			tmpDirs.push(root);
			const inputs = path.join(root, "windows-notify-inputs");
			fs.mkdirSync(inputs);
			fs.writeFileSync(
				path.join(inputs, "tool-smoke-windows-gate.log"),
				"✗  go a\n✓  ok\n✗  go a\n✗  nim b\n",
			);
			const line = fs
				.readFileSync(
					path.join(ROOT, ".github/workflows/tool-smoke-windows.yml"),
					"utf8",
				)
				.split("\n")
				.find((l) => l.trim().startsWith("grep -h '^✗'"))!;
			const run = spawnSync("bash", ["-c", `set -euo pipefail\n${line}`], {
				encoding: "utf8",
				timeout: TIMEOUT_MS,
				env: { ...process.env, RUNNER_TEMP: root },
			});
			expect(run.stdout).toBe("✗  go a\n✗  nim b\n");
		},
	);
});

// #6475 slice 5b: the summary counted with `counts[state]++`, so a state it did
// not know was counted nowhere and the run stayed green.
describe("the report's late and unknown states (#6475)", () => {
	const row = (state: string) => ({
		lang: "go",
		runner: "gopls",
		state,
		diags: 0,
		detail: "x",
	});
	const read = (state: string) => {
		const lines: string[] = [];
		const spy = vi
			.spyOn(console, "log")
			.mockImplementation((...args) => lines.push(args.join(" ")));
		// A pass beside it, so a skipped-only run cannot supply the failure.
		const failures = report([row(state), row("pass")] as never, "t");
		spy.mockRestore();
		return { failures, text: lines.join("\n") };
	};

	it("counts a late row, marks it, and keeps it out of the passes", () => {
		const { failures, text } = read("late");
		expect(text).toContain("◷  go");
		expect(text).toContain("1 passed · 0 failed");
		expect(text).toContain("1 late (over budget");
		expect(failures).toBe(0);
	});

	it("fails a state it does not know", () => {
		const { failures, text } = read("brand-new");
		expect(text).toContain("✗  go");
		expect(failures).toBe(1);
	});
});
