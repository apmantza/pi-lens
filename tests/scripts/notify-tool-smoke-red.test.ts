// flake-shape: real-process-spawn — this CLI's env-reading/action-deciding
// wiring, and the real `gh` subcommands it actually invokes, are the subject
// under test; an in-process stub would just re-assert whatever the test
// author typed, not what the script does when wired to a real (stubbed)
// `gh` — same rationale as tests/scripts/notify-install-smoke-drift.test.ts
// (#2613), which this file otherwise mirrors for #2723's second, independent
// notifier.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);
const CLI = path.join(REPO_ROOT, "scripts/notify-tool-smoke-red.mjs");
const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function mkTempDir(prefix: string) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function writeLog(dir: string, name: string, text: string) {
	const file = path.join(dir, name);
	fs.writeFileSync(file, text);
	return file;
}

// Acceptance #4's exact vector (see tests/scripts/tool-smoke-drift.test.ts's
// module doc for provenance: run 34116176046, job 101723408154).
const REPLAY_LOG = [
	"Live tool-smoke (#209) — LSP handshake (install → spawn → initialize)",
	"",
	"   LANG         RUNNER/SERVER                DIAG  DETAIL",
	"✗  php          intelephense                 0     ensureTool(intelephense) failed (npm toolchain present): install failed",
	"",
	"36 passed · 1 failed · 0 setup-failed · 12 skipped (tool/config unavailable)",
	"Legend: ✓ ok  ✗ failure/setup-failed  ⚠ unavailable (not a failure)",
	"",
].join("\n");

const CLEAN =
	"40 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)\n";

const VITEST_CLEAN = " Test Files  5 passed (5)\n      Tests  65 passed (65)\n";

function runDryRun(env: Record<string, string>) {
	return execFileSync(process.execPath, [CLI, "--dry-run"], {
		env: { ...process.env, ...env },
		encoding: "utf-8",
	});
}

describe("notify-tool-smoke-red.mjs --dry-run (#2723)", () => {
	it("acceptance #4: replaying run 34116176046 plans a filing naming php/intelephense and the summary counts", () => {
		const dir = mkTempDir("pi-lens-tool-smoke-replay-");
		const out = runDryRun({
			TOOL_LAYER_OUTCOME: "success",
			TOOL_LAYER_LOG: writeLog(
				dir,
				"tool-layer.log",
				"40 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)\n",
			),
			LSP_HANDSHAKE_OUTCOME: "failure",
			LSP_HANDSHAKE_LOG: writeLog(dir, "lsp-handshake.log", REPLAY_LOG),
			LSP_GATE_OUTCOME: "skipped",
			LSP_GATE_LOG: writeLog(dir, "lsp-gate.log", ""),
			LSP_CASCADE_OUTCOME: "skipped",
			LSP_CASCADE_LOG: writeLog(dir, "lsp-cascade.log", ""),
			LSP_CASCADE_SECOND_OUTCOME: "skipped",
			LSP_CASCADE_SECOND_LOG: writeLog(dir, "lsp-cascade-second.log", ""),
			LIVE_SUITES_OUTCOME: "skipped",
			LIVE_SUITES_LOG: writeLog(dir, "live-suites.log", ""),
			LENS_FULL_OUTCOME: "skipped",
			LENS_FULL_LOG: writeLog(dir, "lens-full.log", ""),
			FORMAT_LAYER_OUTCOME: "skipped",
			FORMAT_LAYER_LOG: writeLog(dir, "format-layer.log", ""),
			EVALUATED_FLOOR_OUTCOME: "skipped",
			EVALUATED_FLOOR_LOG: writeLog(dir, "evaluated-floor.log", ""),
			SAVE_VERDICT_OUTCOME: "skipped",
			SAVE_VERDICT_LOG: writeLog(dir, "save-verdict.log", ""),
			LSP_BUDGETS_OUTCOME: "skipped",
			LSP_BUDGETS_LOG: writeLog(dir, "lsp-budgets.log", ""),
			LSP_LATE_DELIVERY_OUTCOME: "skipped",
			LSP_LATE_DELIVERY_LOG: writeLog(dir, "late.log", ""),
			RESOLUTION_LAYER_OUTCOME: "skipped",
			RESOLUTION_LAYER_LOG: writeLog(dir, "resolution.log", ""),
		});
		expect(out).toContain("action=file-or-refresh");
		expect(out).toContain("Failing layer: **LSP handshake layer**");
		expect(out).toContain(
			"`php` / `intelephense` — ensureTool(intelephense) failed (npm toolchain present): install failed",
		);
		expect(out).toContain("36 passed · 1 failed · 0 setup-failed · 12 skipped");
	});

	// Recurrence #4514: the four best-effort LSP producers exit 0 under
	// continue-on-error, so a night that evaluated 21 of 46 rows was invisible
	// to this notifier by construction. The floor step is the seventh gating
	// step, and its CLI output reaches the issue as a failing row.
	it("files a tracker naming the evaluated floor when only that step failed (#4514)", () => {
		const dir = mkTempDir("pi-lens-tool-smoke-floor-");
		const ok = (name: string) => ({
			[`${name}_OUTCOME`]: "success",
			[`${name}_LOG`]: writeLog(
				dir,
				`${name}.log`,
				"40 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)\n",
			),
		});
		const out = runDryRun({
			...ok("TOOL_LAYER"),
			...ok("LSP_HANDSHAKE"),
			...ok("LSP_GATE"),
			...ok("LSP_CASCADE"),
			...ok("LSP_CASCADE_SECOND"),
			...ok("LIVE_SUITES"),
			...ok("LENS_FULL"),
			...ok("FORMAT_LAYER"),
			...ok("RESOLUTION_LAYER"),
			EVALUATED_FLOOR_OUTCOME: "failure",
			EVALUATED_FLOOR_LOG: writeLog(
				dir,
				"floor.log",
				"✗  characterize-lsp  evaluated floor  21  evaluated 21, below the floor of 35\n",
			),
			SAVE_VERDICT_OUTCOME: "success",
			SAVE_VERDICT_LOG: writeLog(dir, "save-verdict.log", CLEAN),
			LSP_BUDGETS_OUTCOME: "success",
			LSP_BUDGETS_LOG: writeLog(dir, "lsp-budgets.log", CLEAN),
			LSP_LATE_DELIVERY_OUTCOME: "success",
			LSP_LATE_DELIVERY_LOG: writeLog(dir, "late.log", CLEAN),
		});
		expect(out).toContain("action=file-or-refresh");
		expect(out).toContain("Failing layer: **LSP evaluated floor**");
		expect(out).toContain(
			"`characterize-lsp` / `evaluated floor` — evaluated 21, below the floor of 35",
		);
	});

	// #1712: the live cascade layer is a gating step. A night where only it
	// failed must file under its own name with its log, not as "(outside the
	// tracked layers)" (the #2723 shape).
	it.each([
		["LSP_CASCADE", "LSP_CASCADE_SECOND", "LSP cascade layer"],
		["LSP_CASCADE_SECOND", "LSP_CASCADE", "Second LSP cascade layer"],
	])(
		"files a tracker naming the layer when only %s failed (#1712, #6706)",
		(failed, other, layer) => {
			const dir = mkTempDir("pi-lens-tool-smoke-cascade-");
			const ok = (name: string) => ({
				[`${name}_OUTCOME`]: "success",
				[`${name}_LOG`]: writeLog(
					dir,
					`${name}.log`,
					name === "LIVE_SUITES" ? VITEST_CLEAN : CLEAN,
				),
			});
			const out = runDryRun({
				...ok("TOOL_LAYER"),
				...ok("LSP_HANDSHAKE"),
				...ok("LSP_GATE"),
				...ok("LIVE_SUITES"),
				...ok("LENS_FULL"),
				...ok("FORMAT_LAYER"),
				...ok("RESOLUTION_LAYER"),
				...ok("EVALUATED_FLOOR"),
				...ok("SAVE_VERDICT"),
				...ok("LSP_BUDGETS"),
				...ok("LSP_LATE_DELIVERY"),
				...ok(other),
				[`${failed}_OUTCOME`]: "failure",
				[`${failed}_LOG`]: writeLog(
					dir,
					"lsp-cascade.log",
					"✗  java         jdtls                        0     src/app/B.java unconfirmed after 31 attempt(s), 61000 ms\n",
				),
			});
			expect(out).toContain("action=file-or-refresh");
			expect(out).toContain(`Failing layer: **${layer}**`);
		},
	);

	// #5949/#5965: the live LSP suites step is a gating layer. A night where
	// only it failed must file under its own name with its log.
	it("files a tracker naming Live LSP suites when only that step failed (#5965)", () => {
		const dir = mkTempDir("pi-lens-tool-smoke-live-suites-");
		const ok = (name: string) => ({
			[`${name}_OUTCOME`]: "success",
			[`${name}_LOG`]: writeLog(
				dir,
				`${name}.log`,
				name === "LIVE_SUITES" ? VITEST_CLEAN : CLEAN,
			),
		});
		const out = runDryRun({
			...ok("TOOL_LAYER"),
			...ok("LSP_HANDSHAKE"),
			...ok("LSP_GATE"),
			...ok("LSP_CASCADE"),
			...ok("LSP_CASCADE_SECOND"),
			...ok("LENS_FULL"),
			...ok("FORMAT_LAYER"),
			...ok("RESOLUTION_LAYER"),
			...ok("EVALUATED_FLOOR"),
			...ok("SAVE_VERDICT"),
			...ok("LSP_BUDGETS"),
			...ok("LSP_LATE_DELIVERY"),
			LIVE_SUITES_OUTCOME: "failure",
			LIVE_SUITES_LOG: writeLog(
				dir,
				"live-suites.log",
				[
					"\x1b[31mFAIL\x1b[39m  tests/clients/lsp/typescript-classic-repair.integration.test.ts",
					"AssertionError: expected undefined to be 'classic'",
					" Test Files  1 failed | 5 passed (6)",
					"      Tests  1 failed | 65 passed (66)",
				].join("\n") + "\n",
			),
		});
		expect(out).toContain("action=file-or-refresh");
		expect(out).toContain("Failing layer: **Live LSP suites**");
		expect(out).toContain(
			"tests/clients/lsp/typescript-classic-repair.integration.test.ts",
		);
		expect(out).toContain("65 passed · 1 failed · 0 setup-failed · 0 skipped");
		expect(out).not.toContain(
			"| Live LSP suites | failure | (no report — step did not run) |",
		);
		expect(out).not.toContain("outside the tracked layers");
	});

	it("falls back to a bounded log tail when Live LSP suites fails before Vitest prints FAIL (#5965)", () => {
		const dir = mkTempDir("pi-lens-tool-smoke-live-suites-tail-");
		const ok = (name: string) => ({
			[`${name}_OUTCOME`]: "success",
			[`${name}_LOG`]: writeLog(
				dir,
				`${name}.log`,
				name === "LIVE_SUITES" ? VITEST_CLEAN : CLEAN,
			),
		});
		const lines = Array.from({ length: 30 }, (_, i) => `setup line ${i + 1}`);
		lines.push("no managed classic tsc at /tmp/missing/tsc");
		const out = runDryRun({
			...ok("TOOL_LAYER"),
			...ok("LSP_HANDSHAKE"),
			...ok("LSP_GATE"),
			...ok("LSP_CASCADE"),
			...ok("LSP_CASCADE_SECOND"),
			...ok("LENS_FULL"),
			...ok("FORMAT_LAYER"),
			...ok("RESOLUTION_LAYER"),
			...ok("EVALUATED_FLOOR"),
			...ok("SAVE_VERDICT"),
			...ok("LSP_BUDGETS"),
			...ok("LSP_LATE_DELIVERY"),
			LIVE_SUITES_OUTCOME: "failure",
			LIVE_SUITES_LOG: writeLog(
				dir,
				"live-suites.log",
				`${lines.join("\n")}\n`,
			),
		});
		expect(out).toContain("action=file-or-refresh");
		expect(out).toContain("Failing layer: **Live LSP suites**");
		expect(out).toContain("no managed classic tsc at /tmp/missing/tsc");
		expect(out).not.toContain("setup line 1\n");
		expect(out).not.toContain(
			"| Live LSP suites | failure | (no report — step did not run) |",
		);
	});

	// #3405/#4999 F5: the save-verdict probe is the eighth step outside
	// `continue-on-error`. Before it was a tracked layer, a night where only it
	// failed filed "Failing layer: (outside the tracked layers)" and attached no
	// log, exactly as #2723 recorded for the other layers.
	it("files a tracker naming the LSP save verdict when only that step failed (#3405)", () => {
		const dir = mkTempDir("pi-lens-tool-smoke-save-verdict-");
		const ok = (name: string) => ({
			[`${name}_OUTCOME`]: "success",
			[`${name}_LOG`]: writeLog(
				dir,
				`${name}.log`,
				"40 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)\n",
			),
		});
		const out = runDryRun({
			...ok("TOOL_LAYER"),
			...ok("LSP_HANDSHAKE"),
			...ok("LSP_GATE"),
			...ok("LSP_CASCADE"),
			...ok("LSP_CASCADE_SECOND"),
			...ok("LIVE_SUITES"),
			...ok("LENS_FULL"),
			...ok("FORMAT_LAYER"),
			...ok("RESOLUTION_LAYER"),
			...ok("EVALUATED_FLOOR"),
			SAVE_VERDICT_OUTCOME: "failure",
			SAVE_VERDICT_LOG: writeLog(
				dir,
				"save-verdict.log",
				"save-verdict: measured NO row — no save-declaring server was reached; nothing was written\n",
			),
			LSP_BUDGETS_OUTCOME: "success",
			LSP_BUDGETS_LOG: writeLog(dir, "lsp-budgets.log", CLEAN),
			LSP_LATE_DELIVERY_OUTCOME: "success",
			LSP_LATE_DELIVERY_LOG: writeLog(dir, "late.log", CLEAN),
		});
		expect(out).toContain("action=file-or-refresh");
		expect(out).toContain("Failing layer: **LSP save verdict**");
		expect(out).not.toContain("outside the tracked layers");
	});

	// #6163/#6164 F3: lsp_budgets is gating, so a budget-only red must file
	// under its own layer name with its failing rows, not "(outside the tracked layers)".
	it("files a tracker naming LSP production budgets and its failing rows when only that step failed (#6164 F3)", () => {
		const dir = mkTempDir("pi-lens-tool-smoke-budgets-");
		const ok = (name: string) => ({
			[`${name}_OUTCOME`]: "success",
			[`${name}_LOG`]: writeLog(
				dir,
				`${name}.log`,
				"40 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)\n",
			),
		});
		const budgetsLog = [
			"Live tool-smoke (#209) — LSP production budgets (#6163)",
			"",
			"   LANG         RUNNER/SERVER                DIAG  DETAIL",
			"✗  markdown     marksman [warm-clean]        0     warm-clean: budget-burn — warm clean edit waited out its budget: 1510ms of 1500ms budget (budget-burn)",
			"",
			"156 passed · 1 failed · 0 setup-failed · 8 skipped (tool/config unavailable)",
			"",
		].join("\n");
		const out = runDryRun({
			...ok("TOOL_LAYER"),
			...ok("LSP_HANDSHAKE"),
			...ok("LSP_GATE"),
			...ok("LSP_CASCADE"),
			...ok("LSP_CASCADE_SECOND"),
			...ok("LIVE_SUITES"),
			...ok("LENS_FULL"),
			...ok("FORMAT_LAYER"),
			...ok("RESOLUTION_LAYER"),
			...ok("EVALUATED_FLOOR"),
			...ok("SAVE_VERDICT"),
			LSP_BUDGETS_OUTCOME: "failure",
			LSP_BUDGETS_LOG: writeLog(dir, "lsp-budgets.log", budgetsLog),
			LSP_LATE_DELIVERY_OUTCOME: "skipped",
			LSP_LATE_DELIVERY_LOG: writeLog(dir, "late.log", ""),
			JOB_STATUS: "failure",
		});
		expect(out).toContain("action=file-or-refresh");
		expect(out).toContain("Failing layer: **LSP production budgets**");
		expect(out).toContain("marksman [warm-clean]");
		expect(out).toContain("budget-burn");
		expect(out).not.toContain("outside the tracked layers");
	});

	// Recurrence (#6475): the gate step exited 0 with no report and the tracker
	// read that night as green.
	it("files a success step that left no report", () => {
		const dir = mkTempDir("pi-lens-tool-smoke-silent-");
		const out = runDryRun({
			...GREEN_ENV(dir),
			LSP_GATE_LOG: writeLog(dir, "silent-gate.log", "[rust] ensureTool\n"),
		});
		expect(out).toContain("action=file-or-refresh");
		expect(out).toContain("Failing layer: **LSP diagnostics clean-gate**");
		expect(out).toContain("printed no report");
	});

	it("plans a close when all eight gating layers succeeded", () => {
		const dir = mkTempDir("pi-lens-tool-smoke-clean-");
		const out = runDryRun({
			TOOL_LAYER_OUTCOME: "success",
			TOOL_LAYER_LOG: writeLog(
				dir,
				"tool.log",
				"40 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)\n",
			),
			LSP_HANDSHAKE_OUTCOME: "success",
			LSP_HANDSHAKE_LOG: writeLog(
				dir,
				"lsp.log",
				"38 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)\n",
			),
			LSP_GATE_OUTCOME: "success",
			LSP_GATE_LOG: writeLog(
				dir,
				"lsp-gate.log",
				"38 passed · 0 failed · 0 setup-failed · 0 skipped\n",
			),
			LSP_CASCADE_OUTCOME: "success",
			LSP_CASCADE_LOG: writeLog(dir, "lsp-cascade.log", CLEAN),
			LSP_CASCADE_SECOND_OUTCOME: "success",
			LSP_CASCADE_SECOND_LOG: writeLog(dir, "lsp-cascade-second.log", CLEAN),
			LIVE_SUITES_OUTCOME: "success",
			LIVE_SUITES_LOG: writeLog(dir, "live-suites.log", VITEST_CLEAN),
			LENS_FULL_OUTCOME: "success",
			LENS_FULL_LOG: writeLog(
				dir,
				"lens-full.log",
				"1 passed · 0 failed · 0 setup-failed · 0 skipped\n",
			),
			FORMAT_LAYER_OUTCOME: "success",
			FORMAT_LAYER_LOG: writeLog(
				dir,
				"fmt.log",
				"10 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)\n",
			),
			// These two steps print no summary line.
			EVALUATED_FLOOR_OUTCOME: "success",
			EVALUATED_FLOOR_LOG: writeLog(dir, "evaluated-floor.log", ""),
			SAVE_VERDICT_OUTCOME: "success",
			SAVE_VERDICT_LOG: writeLog(dir, "save-verdict.log", ""),
			LSP_BUDGETS_OUTCOME: "success",
			LSP_BUDGETS_LOG: writeLog(dir, "lsp-budgets.log", CLEAN),
			LSP_LATE_DELIVERY_OUTCOME: "success",
			LSP_LATE_DELIVERY_LOG: writeLog(dir, "late.log", CLEAN),
			RESOLUTION_LAYER_OUTCOME: "success",
			RESOLUTION_LAYER_LOG: writeLog(
				dir,
				"resolution.log",
				"4 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)\n",
			),
		});
		expect(out).toContain("action=close-if-open");
	});

	// #6298 review F3 / CodeRabbit O1: with layer independence, all 11 tracked
	// layers can succeed after an untracked gating step (e.g. docs_diff or the
	// census twin build) failed, leaving JOB_STATUS=failure. A failed job must
	// file/refresh under "(outside the tracked layers)", never close.
	it("files under (outside the tracked layers) when all tracked layers succeeded but JOB_STATUS is failure (#6298 F3)", () => {
		const dir = mkTempDir("pi-lens-tool-smoke-untracked-red-");
		const out = runDryRun({
			...GREEN_ENV(dir),
			JOB_STATUS: "failure",
		});
		expect(out).toContain("action=file-or-refresh");
		expect(out).toContain("Failing layer: **(outside the tracked layers)**");
		expect(out).not.toContain("action=close-if-open");
	});

	it("tracks a gate-only red with its outcome and log", () => {
		const dir = mkTempDir("pi-lens-tool-smoke-gate-red-");
		const out = runDryRun({
			TOOL_LAYER_OUTCOME: "success",
			TOOL_LAYER_LOG: writeLog(
				dir,
				"tool.log",
				"1 passed · 0 failed · 0 setup-failed · 0 skipped\n",
			),
			LSP_HANDSHAKE_OUTCOME: "success",
			LSP_HANDSHAKE_LOG: writeLog(
				dir,
				"lsp.log",
				"1 passed · 0 failed · 0 setup-failed · 0 skipped\n",
			),
			LSP_GATE_OUTCOME: "failure",
			LSP_GATE_LOG: writeLog(
				dir,
				"lsp-gate.log",
				"✗  lua          lua-language-server          0     lens_diagnostics returned 0 diagnostic(s) but 0 primary findings\n1 passed · 1 failed · 0 setup-failed · 0 skipped\n",
			),
			LSP_CASCADE_OUTCOME: "skipped",
			LSP_CASCADE_LOG: writeLog(dir, "lsp-cascade.log", ""),
			LSP_CASCADE_SECOND_OUTCOME: "skipped",
			LSP_CASCADE_SECOND_LOG: writeLog(dir, "lsp-cascade-second.log", ""),
			LIVE_SUITES_OUTCOME: "skipped",
			LIVE_SUITES_LOG: writeLog(dir, "live-suites.log", ""),
			LENS_FULL_OUTCOME: "skipped",
			LENS_FULL_LOG: writeLog(dir, "lens-full.log", ""),
			FORMAT_LAYER_OUTCOME: "skipped",
			FORMAT_LAYER_LOG: writeLog(dir, "fmt.log", ""),
			EVALUATED_FLOOR_OUTCOME: "skipped",
			EVALUATED_FLOOR_LOG: writeLog(dir, "evaluated-floor.log", ""),
			SAVE_VERDICT_OUTCOME: "skipped",
			SAVE_VERDICT_LOG: writeLog(dir, "save-verdict.log", ""),
			LSP_BUDGETS_OUTCOME: "skipped",
			LSP_BUDGETS_LOG: writeLog(dir, "lsp-budgets.log", ""),
			LSP_LATE_DELIVERY_OUTCOME: "skipped",
			LSP_LATE_DELIVERY_LOG: writeLog(dir, "late.log", ""),
			RESOLUTION_LAYER_OUTCOME: "skipped",
			RESOLUTION_LAYER_LOG: writeLog(dir, "resolution.log", ""),
		});
		expect(out).toContain("Failing layer: **LSP diagnostics clean-gate**");
		expect(out).toContain("lua-language-server");
	});

	it("acceptance #F2: files a lens_full red with its layer and row detail", () => {
		const dir = mkTempDir("pi-lens-tool-smoke-lens-full-red-");
		const out = runDryRun({
			TOOL_LAYER_OUTCOME: "success",
			TOOL_LAYER_LOG: writeLog(
				dir,
				"tool.log",
				"1 passed · 0 failed · 0 setup-failed · 0 skipped\n",
			),
			LSP_HANDSHAKE_OUTCOME: "success",
			LSP_HANDSHAKE_LOG: writeLog(
				dir,
				"lsp.log",
				"1 passed · 0 failed · 0 setup-failed · 0 skipped\n",
			),
			LSP_GATE_OUTCOME: "success",
			LSP_GATE_LOG: writeLog(
				dir,
				"lsp-gate.log",
				"1 passed · 0 failed · 0 setup-failed · 0 skipped\n",
			),
			LSP_CASCADE_OUTCOME: "success",
			LSP_CASCADE_LOG: writeLog(dir, "lsp-cascade.log", CLEAN),
			LSP_CASCADE_SECOND_OUTCOME: "success",
			LSP_CASCADE_SECOND_LOG: writeLog(dir, "lsp-cascade-second.log", CLEAN),
			LIVE_SUITES_OUTCOME: "success",
			LIVE_SUITES_LOG: writeLog(dir, "live-suites.log", VITEST_CLEAN),
			LENS_FULL_OUTCOME: "failure",
			LENS_FULL_LOG: writeLog(
				dir,
				"lens-full.log",
				"✗  typescript   typescript-language-server   0     lens_diagnostics mode=full returned 0 finding(s) but 0 primary LSP findings (auxiliary=0, lspFilesUnconfirmed=1, auxPartial=1)\n0 passed · 1 failed · 0 setup-failed · 0 skipped\n",
			),
			FORMAT_LAYER_OUTCOME: "success",
			FORMAT_LAYER_LOG: writeLog(
				dir,
				"fmt.log",
				"1 passed · 0 failed · 0 setup-failed · 0 skipped\n",
			),
			EVALUATED_FLOOR_OUTCOME: "success",
			EVALUATED_FLOOR_LOG: writeLog(dir, "evaluated-floor.log", CLEAN),
			SAVE_VERDICT_OUTCOME: "success",
			SAVE_VERDICT_LOG: writeLog(dir, "save-verdict.log", CLEAN),
			LSP_BUDGETS_OUTCOME: "success",
			LSP_BUDGETS_LOG: writeLog(dir, "lsp-budgets.log", CLEAN),
			LSP_LATE_DELIVERY_OUTCOME: "success",
			LSP_LATE_DELIVERY_LOG: writeLog(dir, "late.log", CLEAN),
			RESOLUTION_LAYER_OUTCOME: "success",
			RESOLUTION_LAYER_LOG: writeLog(
				dir,
				"resolution.log",
				"4 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)\n",
			),
		});
		expect(out).toContain("Failing layer: **lens_diagnostics mode=full row**");
		expect(out).toContain("lspFilesUnconfirmed=1, auxPartial=1");
	});

	// #1513: the Resolution layer is a gating step; a red there must file with
	// its own layer name and the row that names the lost resolution rung. Red
	// pre-wire: with the layer absent from LAYERS the run reads as a clean
	// close-if-open and the issue never names the rung.
	it("files a Resolution layer red with its layer and the lost rung", () => {
		const dir = mkTempDir("pi-lens-tool-smoke-resolution-red-");
		const ok = "1 passed · 0 failed · 0 setup-failed · 0 skipped\n";
		const out = runDryRun({
			TOOL_LAYER_OUTCOME: "success",
			TOOL_LAYER_LOG: writeLog(dir, "tool.log", ok),
			LSP_HANDSHAKE_OUTCOME: "success",
			LSP_HANDSHAKE_LOG: writeLog(dir, "lsp.log", ok),
			LSP_GATE_OUTCOME: "success",
			LSP_GATE_LOG: writeLog(dir, "lsp-gate.log", ok),
			LSP_CASCADE_OUTCOME: "success",
			LSP_CASCADE_LOG: writeLog(dir, "lsp-cascade.log", CLEAN),
			LSP_CASCADE_SECOND_OUTCOME: "success",
			LSP_CASCADE_SECOND_LOG: writeLog(dir, "lsp-cascade-second.log", CLEAN),
			LIVE_SUITES_OUTCOME: "success",
			LIVE_SUITES_LOG: writeLog(dir, "live-suites.log", VITEST_CLEAN),
			LENS_FULL_OUTCOME: "success",
			LENS_FULL_LOG: writeLog(dir, "lens-full.log", ok),
			FORMAT_LAYER_OUTCOME: "success",
			FORMAT_LAYER_LOG: writeLog(dir, "fmt.log", ok),
			EVALUATED_FLOOR_OUTCOME: "skipped",
			EVALUATED_FLOOR_LOG: writeLog(dir, "evaluated-floor.log", ""),
			SAVE_VERDICT_OUTCOME: "skipped",
			SAVE_VERDICT_LOG: writeLog(dir, "save-verdict.log", ""),
			LSP_BUDGETS_OUTCOME: "skipped",
			LSP_BUDGETS_LOG: writeLog(dir, "lsp-budgets.log", ""),
			LSP_LATE_DELIVERY_OUTCOME: "skipped",
			LSP_LATE_DELIVERY_LOG: writeLog(dir, "late.log", ""),
			RESOLUTION_LAYER_OUTCOME: "failure",
			RESOLUTION_LAYER_LOG: writeLog(
				dir,
				"resolution.log",
				'✗  venv         runner:ruff                  0     expected .venv/bin/ruff via rung "venv", got "ruff" via rung "path"\n3 passed · 1 failed · 0 setup-failed · 0 skipped (tool/config unavailable)\n',
			),
		});
		expect(out).toContain("action=file-or-refresh");
		expect(out).toContain("Failing layer: **Resolution layer**");
		expect(out).toContain('got "ruff" via rung "path"');
	});

	// Acceptance #3, the green-path-only regression this file's own module
	// doc calls out (#2723): a run where an earlier layer failed and a later
	// one was therefore SKIPPED must still be read as drift, not "no-action" --
	// this is the exact GitHub Actions shape the bug reproduced against.
	it("plans a filing when the Tool layer itself failed (LSP handshake + Format consequently skipped)", () => {
		const dir = mkTempDir("pi-lens-tool-smoke-early-fail-");
		const out = runDryRun({
			TOOL_LAYER_OUTCOME: "failure",
			TOOL_LAYER_LOG: writeLog(
				dir,
				"tool.log",
				"0 passed · 1 failed · 0 setup-failed · 0 skipped (tool/config unavailable)\n",
			),
			LSP_HANDSHAKE_OUTCOME: "skipped",
			LSP_HANDSHAKE_LOG: writeLog(dir, "lsp.log", ""),
			LSP_GATE_OUTCOME: "skipped",
			LSP_GATE_LOG: writeLog(dir, "lsp-gate.log", ""),
			LSP_CASCADE_OUTCOME: "skipped",
			LSP_CASCADE_LOG: writeLog(dir, "lsp-cascade.log", ""),
			LSP_CASCADE_SECOND_OUTCOME: "skipped",
			LSP_CASCADE_SECOND_LOG: writeLog(dir, "lsp-cascade-second.log", ""),
			LIVE_SUITES_OUTCOME: "skipped",
			LIVE_SUITES_LOG: writeLog(dir, "live-suites.log", ""),
			LENS_FULL_OUTCOME: "skipped",
			LENS_FULL_LOG: writeLog(dir, "lens-full.log", ""),
			FORMAT_LAYER_OUTCOME: "skipped",
			FORMAT_LAYER_LOG: writeLog(dir, "fmt.log", ""),
			EVALUATED_FLOOR_OUTCOME: "skipped",
			EVALUATED_FLOOR_LOG: writeLog(dir, "evaluated-floor.log", ""),
			SAVE_VERDICT_OUTCOME: "skipped",
			SAVE_VERDICT_LOG: writeLog(dir, "save-verdict.log", ""),
			LSP_BUDGETS_OUTCOME: "skipped",
			LSP_BUDGETS_LOG: writeLog(dir, "lsp-budgets.log", ""),
			LSP_LATE_DELIVERY_OUTCOME: "skipped",
			LSP_LATE_DELIVERY_LOG: writeLog(dir, "late.log", ""),
			RESOLUTION_LAYER_OUTCOME: "skipped",
			RESOLUTION_LAYER_LOG: writeLog(dir, "resolution.log", ""),
		});
		expect(out).toContain("action=file-or-refresh");
		expect(out).toContain("Failing layer: **Tool layer**");
	});

	// No-action is checked (and short-circuits) BEFORE the dry-run body
	// preview, unlike the sibling notify-install-smoke-drift.mjs -- building
	// buildToolSmokeDriftBody for a no-action report would print a
	// meaningless "Failing layer: unknown" preview, since firstFailingStep is
	// null when nothing genuinely failed.
	it("plans NO action for a cancelled-mid-run report (no failure, not fully clean)", () => {
		const dir = mkTempDir("pi-lens-tool-smoke-cancelled-");
		const out = runDryRun({
			TOOL_LAYER_OUTCOME: "success",
			TOOL_LAYER_LOG: writeLog(
				dir,
				"tool.log",
				"40 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)\n",
			),
			LSP_HANDSHAKE_OUTCOME: "cancelled",
			LSP_HANDSHAKE_LOG: writeLog(dir, "lsp.log", ""),
			LSP_GATE_OUTCOME: "skipped",
			LSP_GATE_LOG: writeLog(dir, "lsp-gate.log", ""),
			LSP_CASCADE_OUTCOME: "skipped",
			LSP_CASCADE_LOG: writeLog(dir, "lsp-cascade.log", ""),
			LSP_CASCADE_SECOND_OUTCOME: "skipped",
			LSP_CASCADE_SECOND_LOG: writeLog(dir, "lsp-cascade-second.log", ""),
			LIVE_SUITES_OUTCOME: "skipped",
			LIVE_SUITES_LOG: writeLog(dir, "live-suites.log", ""),
			LENS_FULL_OUTCOME: "skipped",
			LENS_FULL_LOG: writeLog(dir, "lens-full.log", ""),
			FORMAT_LAYER_OUTCOME: "skipped",
			FORMAT_LAYER_LOG: writeLog(dir, "fmt.log", ""),
			EVALUATED_FLOOR_OUTCOME: "skipped",
			EVALUATED_FLOOR_LOG: writeLog(dir, "evaluated-floor.log", ""),
			SAVE_VERDICT_OUTCOME: "skipped",
			SAVE_VERDICT_LOG: writeLog(dir, "save-verdict.log", ""),
			LSP_BUDGETS_OUTCOME: "skipped",
			LSP_BUDGETS_LOG: writeLog(dir, "lsp-budgets.log", ""),
			LSP_LATE_DELIVERY_OUTCOME: "skipped",
			LSP_LATE_DELIVERY_LOG: writeLog(dir, "late.log", ""),
			RESOLUTION_LAYER_OUTCOME: "skipped",
			RESOLUTION_LAYER_LOG: writeLog(dir, "resolution.log", ""),
		});
		expect(out).toContain("taking no action");
		expect(out).not.toContain("action=");
	});

	it("plans 'unknown' and warns when the outcome env vars are absent (wiring bug, not a run state)", () => {
		const result = spawnSync(process.execPath, [CLI, "--dry-run"], {
			env: {
				...process.env,
				TOOL_LAYER_OUTCOME: undefined as unknown as string,
				LSP_HANDSHAKE_OUTCOME: undefined as unknown as string,
				LSP_GATE_OUTCOME: undefined as unknown as string,
				LSP_CASCADE_OUTCOME: undefined as unknown as string,
				LSP_CASCADE_SECOND_OUTCOME: undefined as unknown as string,
				LIVE_SUITES_OUTCOME: undefined as unknown as string,
				LENS_FULL_OUTCOME: undefined as unknown as string,
				FORMAT_LAYER_OUTCOME: undefined as unknown as string,
				RESOLUTION_LAYER_OUTCOME: undefined as unknown as string,
			},
			encoding: "utf-8",
		});
		expect(result.status).toBe(0);
		expect(result.stderr).toContain("missing or not a real");
		expect(result.stdout).toBe("");
	});
});

// ── Real (stubbed) `gh` wiring — acceptance #1/#2/#5 ────────────────────────

function stubGh(
	root: string,
	existingIssue: { number: number; title: string } | null,
	existingBody = "",
	// #2723 review F1: the reviewer's own probe -- `gh issue create --label
	// a,b` validates every label up front and refuses to create the issue
	// at all if any of them is unknown to the repo (reproduced for real:
	// `nightly-drift` 404'd against `gh api repos/.../labels/nightly-drift`
	// before it was added to .github/labels.yml). "labeled" fails only the
	// create call that carries `--label`; a retry without one must succeed,
	// so a mode is needed to fail EVERY create regardless of `--label`,
	// proving the total-failure path is still handled gracefully.
	failCreate: false | "labeled" | "always" = false,
) {
	const binDir = path.join(root, "bin");
	fs.mkdirSync(binDir);
	const logFile = path.join(root, "gh-calls.jsonl");
	fs.writeFileSync(logFile, "");
	const ghStub = path.join(binDir, "gh");
	fs.writeFileSync(
		ghStub,
		[
			"#!/usr/bin/env node",
			`const fs = require("fs");`,
			`fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
			`const args = process.argv.slice(2);`,
			`if (args[0] === "issue" && args[1] === "list") {`,
			`  console.log(JSON.stringify(${existingIssue ? `[${JSON.stringify(existingIssue)}]` : "[]"}));`,
			`} else if (args[0] === "issue" && args[1] === "view") {`,
			`  console.log(JSON.stringify({ body: ${JSON.stringify(existingBody)} }));`,
			`} else if (args[0] === "issue" && args[1] === "create" && ${JSON.stringify(failCreate)} === "always") {`,
			`  process.stderr.write("HTTP 422: Validation Failed\\n");`,
			`  process.exit(1);`,
			`} else if (args[0] === "issue" && args[1] === "create" && ${JSON.stringify(failCreate)} === "labeled" && args.includes("--label")) {`,
			`  process.stderr.write("could not add label: 'nightly-drift' not found\\n");`,
			`  process.exit(1);`,
			`} else {`,
			`  console.log("ok");`,
			`}`,
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
	return { binDir, logFile };
}

function runReal(binDir: string, env: Record<string, string>) {
	return execFileSync(process.execPath, [CLI], {
		env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, ...env },
		encoding: "utf-8",
	});
}

function readGhCalls(logFile: string): string[][] {
	return fs
		.readFileSync(logFile, "utf-8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

const RED_ENV = (dir: string) => ({
	TOOL_LAYER_OUTCOME: "success",
	TOOL_LAYER_LOG: writeLog(
		dir,
		"tool.log",
		"40 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)\n",
	),
	LSP_HANDSHAKE_OUTCOME: "failure",
	LSP_HANDSHAKE_LOG: writeLog(dir, "lsp.log", REPLAY_LOG),
	LSP_GATE_OUTCOME: "skipped",
	LSP_GATE_LOG: writeLog(dir, "lsp-gate.log", ""),
	LSP_CASCADE_OUTCOME: "skipped",
	LSP_CASCADE_LOG: writeLog(dir, "lsp-cascade.log", ""),
	LSP_CASCADE_SECOND_OUTCOME: "skipped",
	LSP_CASCADE_SECOND_LOG: writeLog(dir, "lsp-cascade-second.log", ""),
	LIVE_SUITES_OUTCOME: "skipped",
	LIVE_SUITES_LOG: writeLog(dir, "live-suites.log", ""),
	LENS_FULL_OUTCOME: "skipped",
	LENS_FULL_LOG: writeLog(dir, "lens-full.log", ""),
	FORMAT_LAYER_OUTCOME: "skipped",
	FORMAT_LAYER_LOG: writeLog(dir, "fmt.log", ""),
	EVALUATED_FLOOR_OUTCOME: "skipped",
	EVALUATED_FLOOR_LOG: writeLog(dir, "evaluated-floor.log", ""),
	SAVE_VERDICT_OUTCOME: "skipped",
	SAVE_VERDICT_LOG: writeLog(dir, "save-verdict.log", ""),
	LSP_BUDGETS_OUTCOME: "skipped",
	LSP_BUDGETS_LOG: writeLog(dir, "lsp-budgets.log", ""),
	LSP_LATE_DELIVERY_OUTCOME: "skipped",
	LSP_LATE_DELIVERY_LOG: writeLog(dir, "late.log", ""),
	RESOLUTION_LAYER_OUTCOME: "skipped",
	RESOLUTION_LAYER_LOG: writeLog(dir, "resolution.log", ""),
});

const GREEN_ENV = (dir: string) => ({
	TOOL_LAYER_OUTCOME: "success",
	TOOL_LAYER_LOG: writeLog(
		dir,
		"tool.log",
		"40 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)\n",
	),
	LSP_HANDSHAKE_OUTCOME: "success",
	LSP_HANDSHAKE_LOG: writeLog(
		dir,
		"lsp.log",
		"38 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)\n",
	),
	LSP_GATE_OUTCOME: "success",
	LSP_GATE_LOG: writeLog(
		dir,
		"lsp-gate.log",
		"38 passed · 0 failed · 0 setup-failed · 0 skipped\n",
	),
	LSP_CASCADE_OUTCOME: "success",
	LSP_CASCADE_LOG: writeLog(dir, "lsp-cascade.log", CLEAN),
	LSP_CASCADE_SECOND_OUTCOME: "success",
	LSP_CASCADE_SECOND_LOG: writeLog(dir, "lsp-cascade-second.log", CLEAN),
	LIVE_SUITES_OUTCOME: "success",
	LIVE_SUITES_LOG: writeLog(dir, "live-suites.log", VITEST_CLEAN),
	LENS_FULL_OUTCOME: "success",
	LENS_FULL_LOG: writeLog(
		dir,
		"lens-full.log",
		"1 passed · 0 failed · 0 setup-failed · 0 skipped\n",
	),
	FORMAT_LAYER_OUTCOME: "success",
	FORMAT_LAYER_LOG: writeLog(
		dir,
		"fmt.log",
		"10 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)\n",
	),
	EVALUATED_FLOOR_OUTCOME: "success",
	EVALUATED_FLOOR_LOG: writeLog(dir, "evaluated-floor.log", CLEAN),
	SAVE_VERDICT_OUTCOME: "success",
	SAVE_VERDICT_LOG: writeLog(dir, "save-verdict.log", CLEAN),
	LSP_BUDGETS_OUTCOME: "success",
	LSP_BUDGETS_LOG: writeLog(dir, "lsp-budgets.log", CLEAN),
	LSP_LATE_DELIVERY_OUTCOME: "success",
	LSP_LATE_DELIVERY_LOG: writeLog(dir, "late.log", CLEAN),
	RESOLUTION_LAYER_OUTCOME: "success",
	RESOLUTION_LAYER_LOG: writeLog(
		dir,
		"resolution.log",
		"4 passed · 0 failed · 0 setup-failed · 0 skipped (tool/config unavailable)\n",
	),
});

describe("notify-tool-smoke-red.mjs against a real (stubbed) gh (#2723)", () => {
	// Acceptance #1: "a simulated red run creates exactly one tracking issue".
	it("a red run with NO existing tracker creates exactly one issue", () => {
		const root = mkTempDir("pi-lens-tool-smoke-gh-");
		const logDir = mkTempDir("pi-lens-tool-smoke-logs-");
		const { binDir, logFile } = stubGh(root, null);
		const out = runReal(binDir, RED_ENV(logDir));
		expect(out).toContain("filed a new tracking issue");
		const calls = readGhCalls(logFile);
		const creates = calls.filter((c) => c[0] === "issue" && c[1] === "create");
		expect(creates.length).toBe(1);
	});

	// #2723 review F1: the reviewer's own reproduction -- `gh issue create
	// --label nightly-drift,area:tests` 404'd on the (at the time, missing)
	// label and the ORIGINAL script had no retry, so the issue was never
	// filed at all on the first red night. This is the red-first proof
	// (quoted in the PR body) that a single non-retrying create call drops
	// the issue entirely, and the fixed script's retry-without-labels
	// recovers it.
	it("acceptance F1: a create that rejects the label retries without labels and still files the issue", () => {
		const root = mkTempDir("pi-lens-tool-smoke-gh-label-");
		const logDir = mkTempDir("pi-lens-tool-smoke-logs-");
		const { binDir, logFile } = stubGh(root, null, "", "labeled");
		const out = runReal(binDir, RED_ENV(logDir));
		expect(out).toContain("filed a new tracking issue");
		const calls = readGhCalls(logFile);
		const creates = calls.filter((c) => c[0] === "issue" && c[1] === "create");
		expect(creates.length).toBe(2);
		expect(creates[0]).toContain("--label");
		expect(creates[1]).not.toContain("--label");
	});

	// The total-failure case: even when BOTH the labeled and label-less
	// create attempts fail, the script logs the failure and does not crash
	// (acceptance #5's exit-0 contract, exercised through this specific path
	// for the first time -- previously nothing in this suite could make a
	// `create` call fail at all, so this path was untested).
	it("acceptance F1: a create that fails outright (both attempts) logs the failure and never files anything", () => {
		const root = mkTempDir("pi-lens-tool-smoke-gh-label-fail-");
		const logDir = mkTempDir("pi-lens-tool-smoke-logs-");
		const { binDir, logFile } = stubGh(root, null, "", "always");
		const out = runReal(binDir, RED_ENV(logDir));
		expect(out).not.toContain("filed a new tracking issue");
		const calls = readGhCalls(logFile);
		const creates = calls.filter((c) => c[0] === "issue" && c[1] === "create");
		expect(creates.length).toBe(2);
	});

	// Acceptance #1: "a second consecutive red updates it (assert count, not
	// presence)" -- proves the fix refreshes (edit + comment) the SAME
	// tracker rather than filing a second one.
	it("a second consecutive red UPDATES the existing tracker, never creates a second", () => {
		const root = mkTempDir("pi-lens-tool-smoke-gh-");
		const logDir = mkTempDir("pi-lens-tool-smoke-logs-");
		const existing = {
			number: 4343,
			title: "tool-smoke: nightly Live tool + LSP smoke job is red",
		};
		const { binDir, logFile } = stubGh(
			root,
			existing,
			"Consecutive red nights: **1**",
		);
		const out = runReal(binDir, RED_ENV(logDir));
		expect(out).toContain("updated tracking issue #4343");
		expect(out).toContain("consecutive red: 2");
		const calls = readGhCalls(logFile);
		expect(
			calls.filter((c) => c[0] === "issue" && c[1] === "create").length,
		).toBe(0);
		expect(calls.some((c) => c[0] === "issue" && c[1] === "edit")).toBe(true);
		expect(calls.some((c) => c[0] === "issue" && c[1] === "comment")).toBe(
			true,
		);
	});

	// Acceptance #2: "a green run closes it."
	it("a green run closes an existing open tracker", () => {
		const root = mkTempDir("pi-lens-tool-smoke-gh-");
		const logDir = mkTempDir("pi-lens-tool-smoke-logs-");
		const existing = {
			number: 4343,
			title: "tool-smoke: nightly Live tool + LSP smoke job is red",
		};
		const { binDir, logFile } = stubGh(root, existing);
		const out = runReal(binDir, GREEN_ENV(logDir));
		expect(out).toContain("closed tracking issue #4343");
		const calls = readGhCalls(logFile);
		expect(calls.some((c) => c[0] === "issue" && c[1] === "close")).toBe(true);
	});

	it("names the late rows in the closing comment (#6475)", () => {
		const root = mkTempDir("pi-lens-tool-smoke-gh-late-");
		const logDir = mkTempDir("pi-lens-tool-smoke-logs-");
		const env: Record<string, string> = GREEN_ENV(logDir);
		fs.appendFileSync(env.LSP_GATE_LOG, "\nlate rows: 2\n");
		const { binDir, logFile } = stubGh(root, {
			number: 4343,
			title: "tool-smoke: nightly Live tool + LSP smoke job is red",
		});
		runReal(binDir, env);
		const close = readGhCalls(logFile).find((c) => c[1] === "close");
		expect(close?.join(" ")).toContain("with 2 late row(s)");
	});

	// #6298 review F3 / CodeRabbit O1: a failed job with all tracked layers green
	// must refresh the existing tracker, never close it.
	it("a failed job with all tracked layers green refreshes an existing open tracker instead of closing it (#6298 F3)", () => {
		const root = mkTempDir("pi-lens-tool-smoke-gh-untracked-");
		const logDir = mkTempDir("pi-lens-tool-smoke-logs-");
		const existing = {
			number: 4343,
			title: "tool-smoke: nightly Live tool + LSP smoke job is red",
		};
		const { binDir, logFile } = stubGh(
			root,
			existing,
			"Consecutive red nights: **1**",
		);
		const out = runReal(binDir, {
			...GREEN_ENV(logDir),
			JOB_STATUS: "failure",
		});
		expect(out).toContain("updated tracking issue #4343");
		expect(out).not.toContain("closed tracking issue");
		const calls = readGhCalls(logFile);
		expect(calls.some((c) => c[0] === "issue" && c[1] === "close")).toBe(false);
		expect(calls.some((c) => c[0] === "issue" && c[1] === "edit")).toBe(true);
		expect(calls.some((c) => c[0] === "issue" && c[1] === "comment")).toBe(
			true,
		);
	});

	it("a green run with no existing tracker is a no-op (never files anything)", () => {
		const root = mkTempDir("pi-lens-tool-smoke-gh-");
		const logDir = mkTempDir("pi-lens-tool-smoke-logs-");
		const { binDir, logFile } = stubGh(root, null);
		const out = runReal(binDir, GREEN_ENV(logDir));
		expect(out).toContain("no drift, no open tracking issue");
		const calls = readGhCalls(logFile);
		expect(
			calls.some(
				(c) => c[0] === "issue" && (c[1] === "create" || c[1] === "close"),
			),
		).toBe(false);
	});

	// Acceptance #5, the genuinely discriminating case: every `gh` call in
	// this script already sits behind its OWN local try/catch (findTrackingIssue,
	// the create/edit/comment block, the close block), so a throwing `gh`
	// alone never reaches the OUTER try/catch around main() -- that test
	// below passes even with the outer try/catch deleted (proved by mutation
	// during this PR's own mutation-proofing pass). `writeBodyToTempFile`
	// (an `fs.mkdtempSync` under `os.tmpdir()`) is the one call in the
	// "file-or-refresh" path that ISN'T behind a local try/catch -- pointing
	// TMPDIR at a nonexistent directory forces exactly that failure, so only
	// the outer wrapper can save the exit code.
	it("acceptance #5: an uncaught internal throw (TMPDIR unwritable) still exits 0 on a red run", () => {
		const dir = mkTempDir("pi-lens-tool-smoke-tmpdir-");
		// #2723 review F5: main() calls findTrackingIssue() (a real `gh
		// issue list`) BEFORE writeBodyToTempFile() ever runs, so without a
		// stub on PATH this spawned a LIVE, authenticated `gh issue list`
		// against the real repo from inside a unit test (AGENTS.md: ordinary
		// tests are network-free) -- and once F1's retry-on-label-rejection
		// landed, would also have reached a real `gh issue view` on
		// whatever tracker currently exists. Stub it like every other case.
		const root = mkTempDir("pi-lens-tool-smoke-tmpdir-gh-");
		const { binDir } = stubGh(root, null);
		const result = spawnSync(process.execPath, [CLI], {
			env: {
				...process.env,
				PATH: `${binDir}:${process.env.PATH}`,
				TMPDIR: "/nonexistent-dir-2723-xyz",
				...RED_ENV(dir),
			},
			encoding: "utf-8",
		});
		expect(result.status).toBe(0);
		expect(result.stderr).toContain("unexpected error");
	});
});
