// flake-shape: real-process-spawn — six spawn sites, each pinning something
// no in-process double can reach. (1) `npm pack` of a two-line fixture package
// whose `prepare` writes through `os.homedir()`: the F1 defect was npm
// IGNORING the env it was handed, so an assertion on scratchEnv()'s OUTPUT
// passed throughout the defect's life (#2619 review N1). (2) a `node -e` child
// reporting what IT resolved for HOME/PI_LENS_INSTALL_LOG — `os.homedir()` in
// the test process can only ever report the ambient home. (3) the real
// release-qa CLI, run out of a throwaway dirty tree, because main()'s CALL to
// the dirty-checkout refusal is reachable only through the process entry
// point (#2619 review N3, MP-E). (4) the real release-qa CLI run out of a
// throwaway tree with a fake npm and pi, because main()'s npm-pack CALL to
// parseNpmPackJson is reachable only through the process entry point; a revert
// there leaves the exported parser's own tests green (#3887 F1).
// (5) the codemode row's latency-log wait (#3805): it is a standalone program
// pi's own bash tool runs, so what the row reads is that real process's stdout
// and exit; `process.exit` and the `POLL_COMPLETE`/`POLL_EXPIRED` line cannot be
// observed from an in-process import (its expiry cases use a cap in the past,
// so none waits on the clock).
/**
 * #2606 — the release-QA runner's pure core.
 *
 * The runner's value is entirely in its bookkeeping: which rows exist, what
 * outcome each one earned, and whether the arithmetic adds up. #2587 is the
 * recurrence it guards — four shipped skills that nothing ever asked a real pi
 * about, invisible because coverage was claimed rather than counted.
 *
 * These cases hold the decisions that can turn a run dishonest:
 *   - a polled row whose cap expired reads UNTESTED, never PASS;
 *   - a row with no probe reads UNTESTED, so it is arithmetic rather than
 *     silence;
 *   - a run where pi could not boot reads BLOCKED with NO ship verdict;
 *   - the four outcomes must partition the DISCOVERED set, not merely each
 *     other, so a row that fell out of the loop is an ARITHMETIC MISMATCH;
 *   - the matrix document and the runner's probe map are one list, not two.
 *
 * Deliberately NOT here: anything that spawns a real pi. That is the runner's
 * own job and install-smoke's lane; a unit test that installs a coding agent is
 * a nightly wearing a per-PR badge.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { gitExecFileSync } from "../../scripts/lib/git-fixture-env.mjs";
import { copyFixtureGitHelper } from "../support/fixture-git-copy.js";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as os from "node:os";
import {
	BASELINE_COLUMNS,
	classifyGlobalConfigLocation,
	classifyLanguagesConfig,
	rowProjectDir,
	classifyRowOutcome,
	classifySelftestOutput,
	classifyRunFailure,
	classifySkillsRegistration,
	coverageArithmetic,
	formatOutcome,
	implementedRowIds,
	parseArgs,
	dirtyCheckoutRefusal,
	finalizeRowOutcome,
	npm,
	parseNpmPackJson,
	parseBaselineRows,
	parseSupplyArgs,
	PINNED_ENV_KEYS,
	pollToTerminal,
	awaitWarmLog,
	captureGetCommands,
	removeScratchRoot,
	rowReportShows,
	rowProbeRequest,
	runToolSmokeInstallProbe,
	classifyPublishToolchain,
	isUnmeasured,
	unmeasuredRowIds,
	pinnedNpm,
	PUBLISH_TOOLCHAIN_ROW_ID,
	runPublishToolchainProbe,
	scratchEnv,
	renderCoverageLine,
	renderReport,
	RUN_MODES,
	shipVerdict,
	verdictExitCode,
	GLOBAL_CONFIG_LOCATION_SERVER,
	LANGUAGES_ROW_FILE,
	LANGUAGES_ROW_LANGUAGE,
	LANGUAGES_ROW_SERVER,
	CODEMODE_NESTED_ROW_ID,
	CODEMODE_POLL_SCRIPT,
	buildCodemodeScenario,
	classifyCodemodeNested,
	classifyLspWarmLog,
	locatePiAiIndex,
	parsePiVersion,
	planCodemodeRow,
	runCodemodeNestedProbe,
	summarizeToolEnds,
	GIT_INSTALL_PM_ROW_IDS,
	runGitInstallPmProbe,
} from "../../scripts/release-qa.mjs";
import { MISSING_BUILD_MESSAGE } from "../../extension-build-guard.mjs";
import { PNPM_12_PIN } from "../../scripts/git-install-smoke.mjs";
import { effectiveConfig } from "../../clients/effective-config.js";
import { withGlobalConfig } from "../support/global-config.js";
import { renderToolText } from "../../tools/render-compact.js";
import {
	cleanupTestEnvironmentsDrained,
	setupTestEnvironment,
} from "../clients/test-utils.js";

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);
const BASELINE_PATH = path.join(REPO_ROOT, "docs", "release-qa-baseline.md");

describe("release-QA npm pack output parsing (#3877)", () => {
	it("finds the npm JSON after lifecycle noise", () => {
		const listing = parseNpmPackJson(
			"[setup-git-hooks] skipped (not a checkout).\n" +
				'[{"filename":"pi-lens-4.3.0.tgz","files":[{"path":"package.json"}]}]\n',
		);
		expect(listing.filename).toBe("pi-lens-4.3.0.tgz");
		expect(listing.files).toEqual([{ path: "package.json" }]);
	});

	it("requires the pack-listing shape, not just a parseable array", () => {
		// A lifecycle line can itself be valid JSON without being a pack listing
		// (and `[1]` is valid JSON). Only the `filename`/`files` shape check keeps
		// such a line from being returned as the listing (#3887 F1 mutation b).
		const listing = parseNpmPackJson(
			'[{"event":"postpack","ok":true}]\n' +
				'[{"filename":"pi-lens-4.3.0.tgz","files":[{"path":"package.json"}]}]\n',
		);
		expect(listing.filename).toBe("pi-lens-4.3.0.tgz");
		expect(listing.files).toEqual([{ path: "package.json" }]);
	});

	it("tolerates trailing stdout after the pack listing", () => {
		// npm writes the JSON array, then a later lifecycle step can print after
		// it. Slicing to the end of stdout rejected that trailing line (#3887 F2).
		const listing = parseNpmPackJson(
			'[{"filename":"pi-lens-4.3.0.tgz","files":[{"path":"package.json"}]}]\n' +
				"[postpack] restored the manifest.\n",
		);
		expect(listing.filename).toBe("pi-lens-4.3.0.tgz");
	});

	it("names the stdout head when no pack listing exists", () => {
		// A DO-NOT-SHIP parse is diagnosed from the message, so the old parser's
		// stdout head survives the shape-aware rewrite (#3887 minor).
		expect(() => parseNpmPackJson("npm notice\nnot json\n")).toThrow(
			/stdout head: "npm notice not json"/,
		);
	});
});

/** A throwaway git repo, through the helper the git-fixture governance requires. */
function gitInit(dir: string, commit = false): void {
	for (const args of [
		["init", "-q"],
		["config", "user.email", "t@t.t"],
		["config", "user.name", "t"],
		...(commit
			? [
					["add", "-A"],
					["commit", "-qm", "init"],
				]
			: []),
	]) {
		gitExecFileSync(args, { cwd: dir });
	}
}

function baselineText(): string {
	return fs.readFileSync(BASELINE_PATH, "utf8");
}

function row(id: string, outcome: string, detail = "", implemented = true) {
	return { id, outcome, detail, implemented };
}

describe("release-QA baseline matrix parsing (#2606)", () => {
	it("parses the committed baseline into at least eight fully-populated rows", () => {
		const { rows, errors } = parseBaselineRows(baselineText());
		expect(errors).toEqual([]);
		expect(rows.length).toBeGreaterThanOrEqual(8);
		for (const parsed of rows) {
			expect(parsed.id).not.toBe("");
			expect(parsed.feature).not.toBe("");
			expect(parsed.modality).not.toBe("");
			expect(parsed.entryPoint).not.toBe("");
			expect(parsed.passCriterion).not.toBe("");
			expect(parsed.witness).not.toBe("");
			expect(parsed.reuse).not.toBe("");
			expect(parsed.umbrella).not.toBe("");
		}
	});

	// The maintainer's instruction on #2606: the matrix must say where it
	// overlaps the already-filed smoke umbrellas rather than re-litigating them
	// row by row. These four rows are the overlap; a blank or wrong citation
	// reds here.
	it.each([
		["install-selftest", "#1605"],
		["commands-registered", "#1605"],
		["mcp-turn-end", "#1605"],
		["degradation-visible", "#1605"],
		["mcp-lsp-navigation", "#1829"],
	])("row %s cites umbrella %s", (id, umbrella) => {
		const { rows } = parseBaselineRows(baselineText());
		const parsed = rows.find((r) => r.id === id);
		expect(parsed, `row ${id} is missing from the matrix`).toBeDefined();
		expect(parsed?.umbrella).toContain(umbrella);
	});

	it("covers at least three distinct modalities", () => {
		const { rows } = parseBaselineRows(baselineText());
		const modalities = new Set(rows.map((r) => r.modality));
		expect(modalities.size).toBeGreaterThanOrEqual(3);
	});

	it("reports a missing column instead of parsing a partial matrix", () => {
		const text = baselineText().replace("| pass criterion |", "| criterion |");
		const { rows, errors } = parseBaselineRows(text);
		expect(rows).toEqual([]);
		expect(errors.join("\n")).toContain('missing the "pass criterion" column');
	});

	it("reports a duplicate row id rather than silently collapsing two rows", () => {
		const { rows } = parseBaselineRows(baselineText());
		const duplicated = baselineText().replace(
			`| ${rows[1].id} |`,
			`| ${rows[0].id} |`,
		);
		const { errors } = parseBaselineRows(duplicated);
		expect(errors.join("\n")).toContain(`duplicate row id "${rows[0].id}"`);
	});

	it("reports a missing table rather than returning zero rows as success", () => {
		const { rows, errors } = parseBaselineRows("# no matrix here\n");
		expect(rows).toEqual([]);
		expect(errors.join("\n")).toContain("no matrix table found");
	});

	it("names every column the runner reads", () => {
		expect([...BASELINE_COLUMNS]).toEqual([
			"row id",
			"feature",
			"modality",
			"entry point",
			"pass criterion",
			"witness",
			"reuse",
			"umbrella",
		]);
	});

	it("requires every documented entry-point path in its named source (#2893)", () => {
		const { rows } = parseBaselineRows(baselineText());
		const packageFiles = (
			JSON.parse(
				fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
			) as { files: string[] }
		).files;
		const hasDist = fs.existsSync(path.join(REPO_ROOT, "dist"));
		const pathPattern = /<(export|installed)>\/([^\s`]+)/g;
		for (const parsed of rows) {
			const matches = [...parsed.entryPoint.matchAll(pathPattern)];
			for (const [, source, relative] of matches) {
				if (source === "export") {
					expect(
						fs.existsSync(path.join(REPO_ROOT, relative)),
						`${parsed.id}: ${relative}`,
					).toBe(true);
				} else {
					// Stryker sandboxes contain tracked sources, not gitignored dist/.
					// The package-file assertion below remains unconditional; this
					// check runs when a local build makes the installed path available.
					if (hasDist) {
						expect(
							fs.existsSync(path.join(REPO_ROOT, relative)),
							`${parsed.id}: ${relative} is not present in the built export`,
						).toBe(true);
					}
					expect(
						packageFiles.some(
							(file) =>
								relative === file ||
								relative.startsWith(file.replace(/\/$/, "")),
						),
						`${parsed.id}: ${relative} is not packaged`,
					).toBe(true);
				}
			}
		}
		const smoke = rows.find((parsed) => parsed.id === "tool-smoke-install");
		expect(smoke?.entryPoint).toContain("<export>/scripts/smoke-tools.mjs");
		expect(smoke?.entryPoint).toContain("<installed>/dist/probes/installer.js");
	});
});

describe("release-QA matrix and probe map are one list (#2606)", () => {
	// The single-source-of-truth tie. A probe map that drifts from the matrix is
	// exactly the hand-maintained mirror AGENTS.md forbids: a row could be
	// dropped from the document and keep running invisibly, or gain a probe
	// nobody documented.
	it("has a probe for every baseline row and a baseline row for every probe", () => {
		const { rows } = parseBaselineRows(baselineText());
		const documented = rows.map((r) => r.id).sort();
		expect(implementedRowIds()).toEqual(documented);
	});
});

describe("release-QA session-start LSP warm witness (#4316)", () => {
	const resolved = '{"subsystem":"lsp","message":"LSP warm resolved"}\n';

	// Recurrence: 4.4.2 shipped with the LSP warm dead (#4314) because the
	// failure was a log line no pi-rpc row read.
	it("requires a resolved warm record and rejects any warm failure", () => {
		expect(classifyLspWarmLog(resolved)).toEqual({
			status: "pass",
			detail: "LSP warm resolved",
		});
		expect(
			classifyLspWarmLog(
				`${resolved}{"subsystem":"lsp","message":"LSP warm failed: missing module"}\n`,
			),
		).toEqual({ status: "fail", detail: "LSP warm failed: missing module" });
		// The issue's criterion is "any `warm failed` record": the sibling warms
		// in index.ts log the same way.
		expect(
			classifyLspWarmLog(
				`${resolved}{"subsystem":"format","message":"formatter warm failed: x"}\n`,
			).status,
		).toBe("fail");
		// Fail closed: an old candidate (4.4.3) logs neither record.
		expect(classifyLspWarmLog("{}\nnot json\n")).toEqual({
			status: "fail",
			detail: "no LSP warm resolved record (and no warm failed record)",
		});
	});

	// Recurrence: a fixed 500 ms sleep read the log before a slow host's warm
	// finished, turning a healthy candidate red. The reader has no record for
	// its first three reads.
	it("waits for the warm record instead of reading the log once", async () => {
		let reads = 0;
		const text = await awaitWarmLog(
			() => {
				reads += 1;
				return reads > 3 ? resolved : "";
			},
			{ capMs: 60, intervalMs: 5 },
		);
		expect(classifyLspWarmLog(text).status).toBe("pass");
		expect(reads).toBeGreaterThan(3);
	});

	// Recurrence (review F1): a sibling warm that failed AFTER the success
	// record passed the row, because the wait ended 500 ms after the first
	// record. The failure here lands on the 6th read, well after the success.
	it("keeps observing after the success record so a late warm failure is seen", async () => {
		let reads = 0;
		const text = await awaitWarmLog(
			() => {
				reads += 1;
				return reads < 6
					? resolved
					: `${resolved}{"subsystem":"format","message":"formatter warm failed: late"}\n`;
			},
			{ capMs: 200, intervalMs: 5 },
		);
		expect(classifyLspWarmLog(text).status).toBe("fail");
	});

	it("gives up at the cap and hands the classifier an empty witness", async () => {
		const text = await awaitWarmLog(() => "", { capMs: 30, intervalMs: 5 });
		expect(classifyLspWarmLog(text).status).toBe("fail");
	});

	// Recurrence (review F4): a reused --scratch-root keeps extension.log, so a
	// previous run's success record passed a candidate that logged nothing.
	it("ignores records stamped before this session started", async () => {
		const old =
			'{"ts":"2020-01-01T00:00:00.000Z","subsystem":"lsp","message":"LSP warm resolved"}\n';
		const mine = `{"ts":"2026-10-23T12:00:00.000Z","subsystem":"lsp","message":"LSP warm resolved"}\n`;
		const since = "2026-10-23T11:00:00.000Z";
		const stale = await awaitWarmLog(() => old, {
			capMs: 20,
			intervalMs: 5,
			sinceIso: since,
		});
		expect(classifyLspWarmLog(stale).status).toBe("fail");
		// A record with no usable ts cannot prove it is this session's: refused.
		const undated = await awaitWarmLog(() => resolved, {
			capMs: 20,
			intervalMs: 5,
			sinceIso: since,
		});
		expect(classifyLspWarmLog(undated).status).toBe("fail");
		const fresh = await awaitWarmLog(() => old + mine, {
			capMs: 20,
			intervalMs: 5,
			sinceIso: since,
		});
		expect(classifyLspWarmLog(fresh).status).toBe("pass");
	});
});

// Review F2/F3: the row's wiring at the startRpcSession process boundary. The
// fake pi answers get_commands, then logs its warm records 150 ms and 450 ms
// later, the way a real session's queued writer does.
describe("release-QA RPC capture carries the extension log (#4316)", () => {
	const FAKE_PI = [
		"#!/usr/bin/env node",
		'import * as fs from "node:fs";',
		'import * as path from "node:path";',
		"const home = process.env.PI_LENS_HOME;",
		"const mode = process.env.FAKE_PI_MODE;",
		"const log = (message) =>",
		'\tfs.appendFileSync(path.join(home, "extension.log"), JSON.stringify({ ts: new Date().toISOString(), level: "debug", subsystem: "lsp", message }) + "\\n");',
		'if (mode === "immediate") log("LSP warm resolved");',
		'process.stdin.setEncoding("utf8");',
		'let buf = "";',
		'process.stdin.on("data", (chunk) => {',
		"\tbuf += chunk;",
		'\tif (!buf.includes("get_commands")) return;',
		'\tbuf = "";',
		'\tprocess.stdout.write(JSON.stringify({ type: "response", command: "get_commands", data: { commands: [] } }) + "\\n");',
		'\tif (mode === "unreadable") fs.mkdirSync(path.join(home, "extension.log"));',
		'\tif (mode === "healthy" || mode === "late-failure") setTimeout(() => log("LSP warm resolved"), 150);',
		'\tif (mode === "late-failure") setTimeout(() => log("formatter warm failed: late"), 450);',
		"});",
		"process.stdin.resume();",
		"",
	].join("\n");

	let toIsoSpy: { mockRestore(): void } | undefined;

	async function capture(
		mode: string,
		options: {
			prior?: string;
			timeoutMs?: number;
			warmWaitMs?: number;
			// Hold the parent's first clock read until the child has logged.
			stampAfterChildLogs?: boolean;
		} = {},
	) {
		const dir = fs.mkdtempSync(
			path.join(REPO_ROOT, ".probe-home", "release-qa-warm-capture-"),
		);
		try {
			const home = path.join(dir, "home");
			fs.mkdirSync(home, { recursive: true });
			if (options.prior)
				fs.writeFileSync(path.join(home, "extension.log"), options.prior);
			const piBin = path.join(dir, "fake-pi.mjs");
			fs.writeFileSync(piBin, FAKE_PI);
			fs.chmodSync(piBin, 0o755);
			if (options.stampAfterChildLogs) {
				// Models a parent that is slow to stamp: its first clock read waits
				// (up to 1.5 s) for the child's record, then reads a later time. A
				// stamp taken before the spawn finds no child and reads at once.
				const realIso = Date.prototype.toISOString;
				let held = false;
				toIsoSpy = vi
					.spyOn(Date.prototype, "toISOString")
					.mockImplementation(function (this: Date) {
						if (held) return realIso.call(this);
						held = true;
						const log = path.join(home, "extension.log");
						const deadline = Date.now() + 1500;
						while (!fs.existsSync(log) && Date.now() < deadline) {
							// busy-wait: the stamp must stay synchronous
						}
						const recordedAt = fs.existsSync(log)
							? Date.parse(
									JSON.parse(fs.readFileSync(log, "utf8").split("\n")[0]).ts,
								)
							: 0;
						while (Date.now() <= recordedAt) {
							// the stamp must be strictly later than the record
						}
						return realIso.call(new Date());
					});
			}
			return await captureGetCommands({
				piBin,
				cwd: dir,
				env: { ...process.env, PI_LENS_HOME: home, FAKE_PI_MODE: mode },
				timeoutMs: options.timeoutMs,
				warmWaitMs: options.warmWaitMs ?? 900,
			});
		} finally {
			toIsoSpy?.mockRestore();
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	}

	// Recurrence (review F9): the session start was stamped after the spawn, so
	// a child that logged its record first had it filtered out as "older than
	// the session" and a healthy candidate went red.
	it("counts a record the child logs before the parent would have stamped", async () => {
		const result = await capture("immediate", { stampAfterChildLogs: true });
		expect(classifyLspWarmLog(result.extensionLog ?? "").status).toBe("pass");
	}, 20_000);

	// Recurrence: dropping the wait or the extensionLog field leaves the row
	// permanently red (review F2 mutation `awaitWarm: true -> false`), with every
	// unit case above green.
	it("returns the record the session logs after get_commands", async () => {
		const result = await capture("healthy");
		expect(result.ok).toBe(true);
		expect(classifyLspWarmLog(result.extensionLog ?? "").status).toBe("pass");
	}, 20_000);

	it("sees a sibling warm failure that lands after the success record", async () => {
		const result = await capture("late-failure");
		expect(classifyLspWarmLog(result.extensionLog ?? "")).toEqual({
			status: "fail",
			detail: "formatter warm failed: late",
		});
	}, 20_000);

	it("does not count a previous run's record in a reused scratch home", async () => {
		const result = await capture("silent", {
			prior:
				'{"ts":"2020-01-01T00:00:00.000Z","subsystem":"lsp","message":"LSP warm resolved"}\n',
		});
		expect(classifyLspWarmLog(result.extensionLog ?? "").status).toBe("fail");
	}, 20_000);

	// Recurrence (review F3): the response deadline kept running through the
	// warm wait, so a slow registration plus the wait read as "no get_commands
	// response". get_commands goes out at 3 s and the answer lands just after;
	// the 3.6 s deadline would expire mid-wait if the response did not clear it.
	it("does not let the response deadline expire during the warm wait", async () => {
		const result = await capture("silent", {
			timeoutMs: 3600,
			warmWaitMs: 1500,
		});
		expect(result.ok).toBe(true);
	}, 20_000);

	// Recurrence (review F3): a throwing log read was an unhandled rejection
	// that killed the runner; it now finishes the capture with the error.
	it("finishes with the read error instead of rejecting", async () => {
		const result = await capture("unreadable");
		expect(result.ok).toBe(true);
		expect(result.extensionLog).toBe("");
		expect(result.logError).toMatch(/EISDIR|illegal operation/);
	}, 20_000);

	// The boot probe and the git-install capture judge no warm record.
	it("skips the wait when the caller has no pi-lens to wait for", async () => {
		const dir = fs.mkdtempSync(
			path.join(REPO_ROOT, ".probe-home", "release-qa-warm-skip-"),
		);
		try {
			const piBin = path.join(dir, "fake-pi.mjs");
			fs.writeFileSync(piBin, FAKE_PI);
			fs.chmodSync(piBin, 0o755);
			const home = path.join(dir, "home");
			fs.mkdirSync(home);
			const result = await captureGetCommands({
				piBin,
				cwd: dir,
				env: { ...process.env, PI_LENS_HOME: home, FAKE_PI_MODE: "healthy" },
				awaitWarm: false,
			});
			expect(result).toMatchObject({ ok: true, extensionLog: "" });
		} finally {
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
		}
	}, 20_000);
});

describe("release-QA tool-smoke install lane (#2663)", () => {
	// The doc↔probe tie for #2663's row, pinned by name: the tool-smoke
	// install lane (#2661's red-on-genuine-install-failure classification)
	// joins the release gate, and a row present in only one of the two lists
	// is either an undocumented probe or a documented row the runner silently
	// skips. The generic tie above holds the whole list; this one names the
	// new row so its removal reads as a named failure, not a count drift.
	it("documents the tool-smoke-install row and implements its probe", () => {
		const { rows } = parseBaselineRows(baselineText());
		const documented = rows.find((r) => r.id === "tool-smoke-install");
		expect(
			documented,
			"row tool-smoke-install is missing from the matrix",
		).toBeDefined();
		expect(implementedRowIds()).toContain("tool-smoke-install");
	});

	function stubSmoke(report: Record<string, unknown>, exitCode = 0) {
		const root = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-release-qa-smoke-"),
		);
		const scripts = path.join(root, "scripts");
		fs.mkdirSync(scripts);
		fs.writeFileSync(
			path.join(scripts, "smoke-tools.mjs"),
			`process.stdout.write(${JSON.stringify(JSON.stringify(report))}); process.exit(${exitCode});\n`,
		);
		return root;
	}

	it("maps a red install row to exit 1 through the real smoke process boundary", () => {
		const root = stubSmoke({
			lane: "install-registry",
			toolCount: 1,
			installed: 0,
			results: [{ toolId: "dead-tool", state: "fail", detail: "E404" }],
		});
		const installedRoot = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-release-qa-installed-"),
		);
		try {
			const raw = runToolSmokeInstallProbe({
				installedPkgDir: installedRoot,
				exportRoot: root,
				projectDir: root,
				env: { ...process.env, PI_LENS_HOME: path.join(root, ".probe-home") },
			});
			const result = { id: "tool-smoke-install", ...classifyRowOutcome(raw) };
			const verdict = shipVerdict([result]);
			expect(verdictExitCode(verdict.verdict)).toBe(1);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
			fs.rmSync(installedRoot, { recursive: true, force: true });
		}
	});

	it("names a genuine install failure when smoke exits after printing JSON", () => {
		const root = stubSmoke(
			{
				lane: "install-registry",
				toolCount: 1,
				installed: 0,
				results: [
					{
						toolId: "yamllint",
						state: "fail",
						detail: "ensureTool(yamllint) failed: dead registry entry",
					},
				],
			},
			1,
		);
		const installedRoot = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-release-qa-installed-"),
		);
		try {
			const raw = runToolSmokeInstallProbe({
				installedPkgDir: installedRoot,
				exportRoot: root,
				projectDir: root,
				env: { ...process.env, PI_LENS_HOME: path.join(root, ".probe-home") },
			});
			expect(raw.status).toBe("fail");
			expect(raw.detail).toContain("yamllint");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
			fs.rmSync(installedRoot, { recursive: true, force: true });
		}
	});

	it("passes the distinct installed root to the export smoke process", () => {
		const exportRoot = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-release-qa-export-"),
		);
		const installedRoot = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-release-qa-installed-"),
		);
		fs.mkdirSync(path.join(exportRoot, "scripts"));
		fs.writeFileSync(
			path.join(exportRoot, "scripts", "smoke-tools.mjs"),
			"process.stdout.write(JSON.stringify({lane:'install-registry',toolCount:1,installed:1,results:[],ok:true,args:process.argv.slice(2)}))",
		);
		try {
			const raw = runToolSmokeInstallProbe({
				exportRoot,
				installedPkgDir: installedRoot,
				projectDir: exportRoot,
				env: process.env,
			});
			expect(raw.status).toBe("pass");
			expect(raw.witness?.content).toContain(
				`--installer-root=${installedRoot}`,
			);
		} finally {
			fs.rmSync(exportRoot, { recursive: true, force: true });
			fs.rmSync(installedRoot, { recursive: true, force: true });
		}
	});

	it("makes a missing installer root inconclusive instead of green", () => {
		const raw = runToolSmokeInstallProbe({
			exportRoot: "/tmp/export",
			installedPkgDir: "",
			projectDir: "/tmp",
			env: process.env,
		});
		expect(raw.status).toBe("error");
	});

	it("maps a network-unreachable install row to exit 3 through the real smoke process boundary", () => {
		const root = stubSmoke({
			lane: "install-registry",
			toolCount: 1,
			installed: 0,
			results: [
				{
					toolId: "offline-tool",
					state: "skip",
					detail: "transient registry/network condition",
					networkUnreachable: true,
				},
			],
		});
		try {
			const raw = runToolSmokeInstallProbe({
				installedPkgDir: root,
				exportRoot: root,
				projectDir: root,
				env: { ...process.env, PI_LENS_HOME: path.join(root, ".probe-home") },
			});
			expect(raw.status).toBe("unreachable");
			// #2940: this lane's skip is the one that leaves ground truth
			// UNMEASURED, so it — unlike a reachability skip — refuses the ship
			// verdict. `main()` reads this flag, not "any skipped row".
			expect(isUnmeasured(raw)).toBe(true);
			const result = { id: "tool-smoke-install", ...classifyRowOutcome(raw) };
			const verdict = shipVerdict([result], {
				inconclusiveReason: "registry-unreachable row(s) left UNMEASURED",
			});
			expect(verdictExitCode(verdict.verdict)).toBe(3);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("release-QA publish toolchain lane (#2940)", () => {
	// Recurrence: #2940. 9183f39c6 routed release.yml's pin and install steps
	// through `npx -y npm@<pin>` and left `npm publish` bare, so the publish
	// job ran Node 22's bundled npm with no OIDC support. The v4.1.6 run
	// (34530690014) created the tag and the GitHub release, then took
	// `npm error 404 Not Found - PUT https://registry.npmjs.org/pi-lens`.
	// Nothing had ever RUN that job's toolchain before a release; this row is
	// what runs it.
	it("documents the publish-toolchain row and implements its probe", () => {
		const { rows } = parseBaselineRows(baselineText());
		expect(
			rows.find((r) => r.id === PUBLISH_TOOLCHAIN_ROW_ID),
			`row ${PUBLISH_TOOLCHAIN_ROW_ID} is missing from the matrix`,
		).toBeDefined();
		expect(implementedRowIds()).toContain(PUBLISH_TOOLCHAIN_ROW_ID);
	});

	it("fails the row when the pinned invocation answers a different npm", () => {
		const verdict = classifyPublishToolchain({
			pin: "11.18.0",
			reportedVersion: "10.9.4",
			dryRunExitCode: 0,
		});
		expect(verdict.status).toBe("fail");
		expect(verdict.detail).toContain("10.9.4");
		expect(verdict.detail).toContain("11.18.0");
	});

	it("fails the row when the dry-run publish exits non-zero, naming the cause", () => {
		const verdict = classifyPublishToolchain({
			pin: "11.18.0",
			reportedVersion: "11.18.0",
			dryRunExitCode: 1,
			dryRunTail: "npm notice\nnpm error code E404\n",
		});
		expect(verdict.status).toBe("fail");
		expect(verdict.detail).toContain("E404");
	});

	it("passes an already-published dry run with the registry conflict noted", () => {
		const verdict = classifyPublishToolchain({
			pin: "11.18.0",
			reportedVersion: "11.18.0",
			dryRunExitCode: 1,
			dryRunTail:
				"npm error code EPUBLISHCONFLICT\nnpm error You cannot publish over the previously published versions: 4.1.6.\nnpm error A complete log can be found in: /tmp/npm-debug.log",
		});
		expect(verdict.status).toBe("pass");
		expect(verdict.detail).toContain("already published");
		expect(verdict.detail).toContain("EPUBLISHCONFLICT");
	});

	it("marks a pinned npm resolution failure as unmeasured", () => {
		const root = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-release-qa-npx-unreachable-"),
		);
		try {
			fs.writeFileSync(
				path.join(root, "package.json"),
				'{"packageManager":"npm@11.18.0"}',
			);
			const raw = runPublishToolchainProbe({
				exportRoot: root,
				exportedCommit: "ed63eb2f8",
				env: { ...process.env, PATH: path.join(root, "missing-bin") },
			});
			expect(raw.status).toBe("unreachable");
			expect(raw.unmeasured).toBe(true);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("errors rather than passing when package.json pins no npm", () => {
		expect(
			classifyPublishToolchain({ pin: "", reportedVersion: "11.18.0" }).status,
		).toBe("error");
	});

	it("passes only when the pin answered AND the dry run exited 0", () => {
		const verdict = classifyPublishToolchain({
			pin: "11.18.0",
			reportedVersion: "11.18.0",
			dryRunExitCode: 0,
		});
		expect(verdict.status).toBe("pass");
		expect(verdict.detail).toContain("11.18.0");
	});

	it("records only unmeasured rows in the inconclusive reason set", () => {
		expect(
			unmeasuredRowIds([
				{ id: "git-install-loads", status: "unreachable", unmeasured: false },
				{
					id: PUBLISH_TOOLCHAIN_ROW_ID,
					status: "unreachable",
					unmeasured: true,
				},
				{ id: "tool-smoke-install", status: "pass", unmeasured: false },
			]),
		).toEqual([PUBLISH_TOOLCHAIN_ROW_ID]);
	});

	// A stub `npx` on PATH ahead of the real one, so the probe's REAL argv is
	// the subject and nothing reaches the registry. `reports` is what the stub
	// answers for `--version`; `dryRunExit` is the dry run's exit code.
	function stubNpx(reports: string, dryRunExit = 0) {
		const root = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-release-qa-npx-"),
		);
		const binDir = path.join(root, "bin");
		fs.mkdirSync(binDir);
		const argvLog = path.join(root, "argv.log");
		fs.writeFileSync(
			path.join(binDir, "npx"),
			[
				"#!/usr/bin/env node",
				'const fs = require("fs");',
				"const args = process.argv.slice(2);",
				`fs.appendFileSync(${JSON.stringify(argvLog)}, args.join(" ") + "\\n");`,
				`if (args.includes("--version")) { console.log(${JSON.stringify(reports)}); process.exit(0); }`,
				'console.log("npm notice Tarball Details");',
				`process.exit(${dryRunExit});`,
				"",
			].join("\n"),
			{ mode: 0o755 },
		);
		fs.writeFileSync(
			path.join(root, "package.json"),
			JSON.stringify({ name: "pi-lens", packageManager: "npm@11.18.0" }),
		);
		return {
			root,
			argv: () =>
				fs.existsSync(argvLog)
					? fs.readFileSync(argvLog, "utf8").trim().split("\n")
					: [],
			ctx: {
				exportRoot: root,
				exportedCommit: "deadbee",
				env: {
					...process.env,
					PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
				},
			},
		};
	}

	it("drives the argv release.yml publishes with, and passes on the pin", () => {
		const stub = stubNpx("11.18.0");
		try {
			const raw = runPublishToolchainProbe(stub.ctx);
			expect(stub.argv()).toEqual([
				"-y npm@11.18.0 --version",
				"-y npm@11.18.0 publish --dry-run",
			]);
			expect(raw.status).toBe("pass");
			expect(raw.witness?.content).toContain("Tarball Details");
		} finally {
			fs.rmSync(stub.root, { recursive: true, force: true });
		}
	});

	it("fails through the real spawn when npx answers a different npm", () => {
		const stub = stubNpx("10.9.4");
		try {
			const raw = runPublishToolchainProbe(stub.ctx);
			expect(raw.status).toBe("fail");
			expect(raw.detail).toContain("10.9.4");
		} finally {
			fs.rmSync(stub.root, { recursive: true, force: true });
		}
	});

	it("fails through the real spawn when the dry-run publish exits non-zero", () => {
		const stub = stubNpx("11.18.0", 1);
		try {
			expect(runPublishToolchainProbe(stub.ctx).status).toBe("fail");
		} finally {
			fs.rmSync(stub.root, { recursive: true, force: true });
		}
	});

	it("refuses to spawn the pinned npm without the pinned env", () => {
		// Same rule as npm() (#2619 review F1/N1): a dry-run publish runs our
		// own prepack/prepare, which write through os.homedir().
		expect(() => pinnedNpm("11.18.0", ["--version"], os.tmpdir())).toThrow(
			/pinned scratch env/,
		);
	});

	it("skips the row, without refusing the ship verdict, when nothing was exported", () => {
		// `--from npm:pi-lens@X` QAs a PUBLISHED release: there is no candidate
		// tree, and a dry-run publish fires prepack/prepare, so it may never run
		// in the live checkout.
		const raw = runPublishToolchainProbe({
			exportRoot: REPO_ROOT,
			env: process.env,
		});
		expect(classifyRowOutcome(raw).outcome).toBe("SKIPPED");
		expect(isUnmeasured(raw)).toBe(false);
		const verdict = shipVerdict(
			[
				row("pack-skills-payload", "PASS"),
				{ id: PUBLISH_TOOLCHAIN_ROW_ID, ...classifyRowOutcome(raw) },
			],
			{ inconclusiveReason: "" },
		);
		expect(verdict.verdict).toBe("SHIP-WITH-CAVEATS");
		expect(verdictExitCode(verdict.verdict)).toBe(2);
	});
});

describe("release-QA outcome rules (#2606)", () => {
	it("classifies a passing probe as PASS", () => {
		expect(classifyRowOutcome({ status: "pass", detail: "4 skills" })).toEqual({
			outcome: "PASS",
			detail: "4 skills",
		});
	});

	it("classifies a failing probe as FAIL carrying the observed cause", () => {
		expect(classifyRowOutcome({ status: "fail", detail: "0 skills" })).toEqual({
			outcome: "FAIL",
			detail: "0 skills",
		});
	});

	it("classifies a thrown probe as FAIL, not as untested", () => {
		expect(
			classifyRowOutcome({ status: "error", detail: "ENOENT" }).outcome,
		).toBe("FAIL");
	});

	it("classifies an expired polling cap as UNTESTED, never PASS", () => {
		const classified = classifyRowOutcome({
			status: "expired",
			detail: "cap 120000ms expired after 24 attempt(s)",
		});
		expect(classified.outcome).toBe("UNTESTED");
		expect(classified.detail).toContain("expired");
	});

	it("classifies an unreachable row as SKIPPED", () => {
		expect(
			classifyRowOutcome({ status: "unreachable", detail: "no --git-ref" })
				.outcome,
		).toBe("SKIPPED");
	});

	it("classifies a row with no probe as UNTESTED with that reason", () => {
		expect(classifyRowOutcome({ status: "unimplemented" })).toEqual({
			outcome: "UNTESTED",
			detail: "no runner implementation for this row",
		});
	});

	it("classifies a row skipped by a blocked run as UNTESTED with the block reason", () => {
		expect(
			classifyRowOutcome({
				status: "blocked",
				detail: "pi could not boot: timeout",
			}),
		).toEqual({
			outcome: "UNTESTED",
			detail: "pi could not boot: timeout",
		});
	});

	it("classifies an unrecognised status as UNTESTED rather than assuming success", () => {
		const classified = classifyRowOutcome({ status: "probably-fine" });
		expect(classified.outcome).toBe("UNTESTED");
		expect(classified.detail).toContain("unknown probe status");
	});

	it("formats non-passing outcomes with their cause in parentheses", () => {
		expect(formatOutcome({ outcome: "PASS", detail: "ok" })).toBe("PASS");
		expect(formatOutcome({ outcome: "FAIL", detail: "0 skills" })).toBe(
			"FAIL(0 skills)",
		);
		expect(formatOutcome({ outcome: "SKIPPED", detail: "" })).toBe(
			"SKIPPED(no reason recorded)",
		);
	});
});

describe("release-QA polling (#2606)", () => {
	it("returns terminal as soon as the attempt reports one", async () => {
		let calls = 0;
		const polled = await pollToTerminal(
			async () => {
				calls++;
				return { terminal: calls >= 2, detail: `attempt ${calls}` };
			},
			{ capMs: 5000, intervalMs: 1 },
		);
		expect(polled.status).toBe("terminal");
		expect(polled.attempts).toBe(2);
	});

	it("expires with the last observed detail when the cap elapses first", async () => {
		const polled = await pollToTerminal(
			async () => ({ terminal: false, detail: "still scanning" }),
			{ capMs: 30, intervalMs: 1 },
		);
		expect(polled.status).toBe("expired");
		expect(polled.detail).toContain("still scanning");
		expect(
			classifyRowOutcome({ status: polled.status, detail: polled.detail })
				.outcome,
		).toBe("UNTESTED");
	});
});

describe("release-QA coverage arithmetic (#2606)", () => {
	it("counts each outcome and balances against the discovered row count", () => {
		const coverage = coverageArithmetic(
			[
				row("a", "PASS"),
				row("b", "FAIL", "0 skills"),
				row("c", "UNTESTED", "cap expired"),
				row("d", "SKIPPED", "no ref", false),
			],
			4,
		);
		expect(coverage).toMatchObject({
			discovered: 4,
			rows: 3,
			pass: 1,
			fail: 1,
			untested: 1,
			skipped: 1,
			balanced: true,
		});
	});

	it("reports an imbalance when a discovered row produced no result", () => {
		const coverage = coverageArithmetic([row("a", "PASS")], 3);
		expect(coverage.balanced).toBe(false);
		expect(renderCoverageLine(coverage)).toContain("ARITHMETIC MISMATCH");
	});

	it("prints the discovered / rows / untested arithmetic", () => {
		const coverage = coverageArithmetic(
			[row("a", "PASS"), row("b", "UNTESTED", "cap expired")],
			2,
		);
		expect(renderCoverageLine(coverage)).toBe(
			"coverage: discovered 2 / rows 2 / untested 1  " +
				"(pass 1 · fail 0 · untested 1 · skipped 0)",
		);
	});
});

describe("release-QA ship verdict (#2606)", () => {
	it("issues no ship verdict when pi could not boot", () => {
		const verdict = shipVerdict([row("a", "PASS")], {
			blocked: true,
			blockedReason: "pi exited early (code 1)",
		});
		expect(verdict.verdict).toBe("BLOCKED");
		expect(verdict.reason).toBe("pi exited early (code 1)");
		expect(verdictExitCode(verdict.verdict)).toBe(3);
	});

	it("says do not ship when any row FAILED", () => {
		const verdict = shipVerdict([
			row("a", "PASS"),
			row("b", "FAIL", "0 skills registered"),
		]);
		expect(verdict.verdict).toBe("DO-NOT-SHIP");
		expect(verdict.caveats).toEqual(["b: 0 skills registered"]);
		expect(verdictExitCode(verdict.verdict)).toBe(1);
	});

	it("prefers do-not-ship over caveats when both a FAIL and an UNTESTED exist", () => {
		const verdict = shipVerdict([
			row("a", "UNTESTED", "cap expired"),
			row("b", "FAIL", "0 skills"),
		]);
		expect(verdict.verdict).toBe("DO-NOT-SHIP");
	});

	it("ships with caveats, each named, when a row produced no witness", () => {
		const verdict = shipVerdict([
			row("a", "PASS"),
			row("b", "SKIPPED", "no --git-ref"),
		]);
		expect(verdict.verdict).toBe("SHIP-WITH-CAVEATS");
		expect(verdict.caveats).toEqual(["b SKIPPED(no --git-ref)"]);
		expect(verdictExitCode(verdict.verdict)).toBe(2);
	});

	it("issues no ship verdict when pi booted but nothing was witnessed", () => {
		const verdict = shipVerdict([
			row("a", "UNTESTED", "cap expired"),
			row("b", "SKIPPED", "no --git-ref"),
		]);
		expect(verdict.verdict).toBe("INCONCLUSIVE");
		expect(verdict.reason).toContain("0 PASS");
		expect(verdictExitCode(verdict.verdict)).toBe(3);
	});

	it("ships only when every discovered row PASSED", () => {
		const verdict = shipVerdict([row("a", "PASS"), row("b", "PASS")]);
		expect(verdict.verdict).toBe("SHIP");
		expect(verdictExitCode(verdict.verdict)).toBe(0);
	});
});

// Recurrence (#6239): 4.6.2 published while a `git:` install of it failed under
// Bun and pnpm, and release-QA read the SKIPPED `git-install-*` row as
// ship-with-caveats: 10 of 13 verified-host rows in the baseline were SKIPPED,
// and every one of those runs ended in exit 2. A release run now holds the
// rows to PASS; a working-tree run keeps its documented exit 2.
describe("release-QA run modes (#6239)", () => {
	const gitRows = (outcome: string) => [
		row("git-install-loads", outcome, outcome === "PASS" ? "" : "no --git-ref"),
		row("git-install-bun", outcome, outcome === "PASS" ? "" : "bun absent"),
		row("git-install-pnpm", outcome, outcome === "PASS" ? "" : "pnpm absent"),
		row(
			"git-install-pnpm12",
			outcome,
			outcome === "PASS" ? "" : "pnpm 12 not installable",
		),
	];

	// The cell: one set of results, both modes.
	it("reads one SKIPPED git-install row as exit 2 on a working tree and exit 3 on a release", () => {
		const results = [
			row("skills-registered", "PASS"),
			row("git-install-loads", "SKIPPED", "no --git-ref"),
		];
		const tree = shipVerdict(results, { mode: "working-tree" });
		expect(tree.verdict).toBe("SHIP-WITH-CAVEATS");
		expect(verdictExitCode(tree.verdict)).toBe(2);
		const release = shipVerdict(results, { mode: "release" });
		expect(release.verdict).toBe("INCONCLUSIVE");
		expect(release.caveats).toEqual([
			"git-install-loads SKIPPED(no --git-ref)",
		]);
		expect(verdictExitCode(release.verdict)).toBe(3);
	});

	it("defaults to the working-tree mode when none is given", () => {
		expect(shipVerdict([row("a", "PASS"), ...gitRows("SKIPPED")]).verdict).toBe(
			"SHIP-WITH-CAVEATS",
		);
		expect(parseArgs([]).mode).toBe("working-tree");
	});

	it("ships a release run only when every git-install row PASSED", () => {
		const verdict = shipVerdict([row("a", "PASS"), ...gitRows("PASS")], {
			mode: "release",
		});
		expect(verdict.verdict).toBe("SHIP");
		expect(verdictExitCode(verdict.verdict)).toBe(0);
	});

	it.each(["SKIPPED", "UNTESTED"])(
		"refuses a release run when the Bun row is %s and the others PASSED",
		(outcome) => {
			const results = [
				row("a", "PASS"),
				...gitRows("PASS").map((r) =>
					r.id === "git-install-bun" ? row(r.id, outcome, "bun absent") : r,
				),
			];
			const verdict = shipVerdict(results, { mode: "release" });
			expect(verdict.verdict).toBe("INCONCLUSIVE");
			expect(verdict.caveats).toEqual([
				`git-install-bun ${outcome}(bun absent)`,
			]);
			expect(verdictExitCode(verdict.verdict)).toBe(3);
		},
	);

	it("refuses a release run that reported no git-install row at all", () => {
		const verdict = shipVerdict([row("a", "PASS")], { mode: "release" });
		expect(verdict.verdict).toBe("INCONCLUSIVE");
		expect(verdict.reason).toContain("no git-install row");
	});

	it("holds only the git-install rows: another SKIPPED row stays a caveat", () => {
		const verdict = shipVerdict(
			[
				row("codemode-nested-guard", "SKIPPED", "pi < 0.99"),
				...gitRows("PASS"),
			],
			{ mode: "release" },
		);
		expect(verdict.verdict).toBe("SHIP-WITH-CAVEATS");
		expect(verdictExitCode(verdict.verdict)).toBe(2);
	});

	it("keeps do-not-ship above the release refusal", () => {
		const verdict = shipVerdict(
			[row("a", "FAIL", "0 skills"), ...gitRows("SKIPPED")],
			{ mode: "release" },
		);
		expect(verdict.verdict).toBe("DO-NOT-SHIP");
	});

	// A gate admits the modes it lists and refuses the rest: a typo, an empty
	// string, an explicit undefined or null must not fall through to the
	// working-tree reading and ship with caveats.
	it.each([
		["a near miss", "release2"],
		["a different case", "Release"],
		["the empty string", ""],
		["undefined", undefined],
		["null", null],
		["a number", 1],
	])(
		"refuses to issue a ship verdict for an unknown mode: %s",
		(_name, mode) => {
			const verdict = shipVerdict([row("a", "PASS"), ...gitRows("PASS")], {
				mode: mode as unknown as string,
			});
			expect(verdict.verdict).toBe("INCONCLUSIVE");
			expect(verdict.reason).toContain("unknown run mode");
			expect(verdictExitCode(verdict.verdict)).toBe(3);
		},
	);

	it("parses --mode and refuses a value the runner does not list", () => {
		expect(parseArgs(["--mode", "release"]).mode).toBe("release");
		expect(parseArgs(["--mode", "working-tree"]).mode).toBe("working-tree");
		expect(() => parseArgs(["--mode", "release2"])).toThrow(
			/--mode must be one of working-tree, release, got release2/,
		);
		expect(() => parseArgs(["--mode"])).toThrow(/--mode requires a value/);
		expect([...RUN_MODES]).toEqual(["working-tree", "release"]);
	});
});

describe("release-QA report rendering (#2606)", () => {
	it("carries each row's witness path and the excerpt that shows the result", () => {
		const rows = [
			{
				id: "skills-registered",
				feature: "f",
				modality: "pi-rpc",
				entryPoint: "e",
				passCriterion: "p",
				witness: "w",
				reuse: "r",
				umbrella: "—",
			},
		];
		const results = [
			{
				id: "skills-registered",
				outcome: "PASS",
				detail: "4 skill command(s)",
				implemented: true,
				witnessPath: "release-qa-evidence/skills-registered.json",
				shows: "4 skill command(s): skill:pi-lens-ast-grep",
			},
		];
		const report = renderReport({
			rows,
			results,
			coverage: coverageArithmetic(results, 1),
			verdict: shipVerdict(results),
			context: { pi: "pi 0.80.10" },
		});
		expect(report).toContain("## Verdict: SHIP");
		expect(report).toContain("release-qa-evidence/skills-registered.json");
		expect(report).toContain("4 skill command(s): skill:pi-lens-ast-grep");
		expect(report).toContain("coverage: discovered 1 / rows 1 / untested 0");
	});

	it("renders a discovered row that produced no result beside the mismatch line", () => {
		// The pair that makes a dropped row visible instead of invisible: the row
		// still gets a line (UNTESTED, not run) AND the arithmetic says the
		// discovered set did not add up.
		const rows = [
			{
				id: "dropped-row",
				feature: "f",
				modality: "mcp-stdio",
				entryPoint: "e",
				passCriterion: "p",
				witness: "w",
				reuse: "r",
				umbrella: "—",
			},
		];
		const report = renderReport({
			rows,
			results: [],
			coverage: coverageArithmetic([], 1),
			verdict: shipVerdict([]),
		});
		expect(report).toContain("| dropped-row | mcp-stdio | UNTESTED(not run) |");
		expect(report).toContain("ARITHMETIC MISMATCH");
	});

	it("says plainly that a blocked run gets no ship verdict", () => {
		const report = renderReport({
			rows: [],
			results: [],
			coverage: coverageArithmetic([], 0),
			verdict: shipVerdict([], { blocked: true, blockedReason: "no pi" }),
		});
		expect(report).toContain("## Verdict: BLOCKED");
		expect(report).toContain("pi itself did not boot");
	});

	it("says plainly that an unwitnessed run gets no ship verdict either", () => {
		const results = [row("a", "UNTESTED", "cap expired")];
		const report = renderReport({
			rows: [
				{
					id: "a",
					feature: "f",
					modality: "mcp-stdio",
					entryPoint: "e",
					passCriterion: "p",
					witness: "w",
					reuse: "r",
					umbrella: "—",
				},
			],
			results,
			coverage: coverageArithmetic(results, 1),
			verdict: shipVerdict(results),
		});
		expect(report).toContain("## Verdict: INCONCLUSIVE");
		expect(report).toContain("An unwitnessed run is not a passing run");
	});

	it("defines the coverage triple beneath the arithmetic", () => {
		const results = [row("a", "PASS")];
		const report = renderReport({
			rows: [],
			results,
			coverage: coverageArithmetic(results, 1),
			verdict: shipVerdict(results),
		});
		expect(report).toContain("Legend — `discovered`");
		expect(report).toContain("A SKIPPED row IS counted");
	});
});

describe("release-QA scratch hermeticity (#2619 review F1)", () => {
	// The receipt this canary exists for: the runner's first six runs pinned
	// PI_LENS_HOME but passed NO env to `npm`, and `npm pack` runs our own
	// `prepare` -> `scripts/warm-loader-cache.mjs`, whose install-log sink is
	// PI_LENS_INSTALL_LOG or `os.homedir()/.pi-lens/install.log`. 41
	// `warm_loader_cache` records landed in the maintainer's real file.
	const scratchRoot = path.join(os.tmpdir(), "release-qa-hermeticity-fixture");

	it("pins every variable a pi-lens or npm child could write through", () => {
		const env = scratchEnv(scratchRoot);
		for (const key of PINNED_ENV_KEYS) {
			expect(env[key], `${key} is not pinned`).toBeDefined();
			expect(
				String(env[key]).startsWith(scratchRoot),
				`${key} = ${env[key]} escapes the scratch root`,
			).toBe(true);
		}
		// The one that was missing. Named explicitly as well as swept, because
		// a sweep over a list cannot notice the list itself lost an entry.
		expect(env.PI_LENS_INSTALL_LOG).toBe(
			path.join(scratchRoot, "home", ".pi-lens", "install.log"),
		);
	});

	it("refuses to spawn npm without the pinned env", () => {
		// #2619 review N1: `env` was an OPTIONAL positional, so dropping it at a
		// call site reproduced the F1 defect while every test stayed green. npm
		// runs pi-lens's OWN prepare/prepack, which write through os.homedir().
		// REPO_ROOT, not a made-up path: with the guard removed the call must
		// SUCCEED (and silently inherit the ambient env), so the red is "no
		// throw", never an incidental ENOENT from a nonexistent cwd.
		expect(() => npm(["--version"], REPO_ROOT)).toThrow(
			/npm\(\) requires the pinned scratch env/,
		);
	});

	it("keeps host pip and npm policy overrides out of the install-row environment", () => {
		const priorPip = process.env.PIP_BREAK_SYSTEM_PACKAGES;
		const priorNpm = process.env.npm_config_userconfig;
		process.env.PIP_BREAK_SYSTEM_PACKAGES = "host-value";
		process.env.npm_config_userconfig = "/host/.npmrc";
		try {
			const env = scratchEnv(scratchRoot);
			expect(env.PIP_BREAK_SYSTEM_PACKAGES).toBe("1");
			expect(env.npm_config_userconfig).toBeUndefined();
		} finally {
			if (priorPip === undefined) delete process.env.PIP_BREAK_SYSTEM_PACKAGES;
			else process.env.PIP_BREAK_SYSTEM_PACKAGES = priorPip;
			if (priorNpm === undefined) delete process.env.npm_config_userconfig;
			else process.env.npm_config_userconfig = priorNpm;
		}
	});

	it("keeps a packed package's own lifecycle script inside the scratch root", () => {
		// The canary the env pin actually needs: an assertion on scratchEnv()'s
		// OUTPUT cannot see npm ignoring it. This packs a two-line fixture
		// package whose `prepare` writes through `os.homedir()` — the same shape
		// as scripts/warm-loader-cache.mjs — through the REAL npm() helper, and
		// checks where the record landed.
		const root = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-release-qa-canary-"),
		);
		const ambient = path.join(root, "ambient-home");
		const fixture = path.join(root, "fixture");
		fs.mkdirSync(ambient, { recursive: true });
		fs.mkdirSync(fixture, { recursive: true });
		fs.writeFileSync(
			path.join(fixture, "package.json"),
			JSON.stringify({
				name: "release-qa-env-canary",
				version: "1.0.0",
				private: true,
				scripts: { prepare: "node ./write-marker.mjs" },
			}),
		);
		fs.writeFileSync(
			path.join(fixture, "write-marker.mjs"),
			'import fs from "node:fs";import os from "node:os";import path from "node:path";' +
				'const f=path.join(os.homedir(),".pi-lens","canary.log");' +
				'fs.mkdirSync(path.dirname(f),{recursive:true});fs.appendFileSync(f,"prepare ran\\n");',
		);
		try {
			// HOME in the env we hand npm is the SCRATCH home; the fixture's
			// `prepare` resolves os.homedir() from it.
			npm(
				["pack", "--json", "--pack-destination", root],
				fixture,
				scratchEnv(root, {
					HOME: path.join(root, "home"),
					USERPROFILE: path.join(root, "home"),
				}),
			);
			expect(
				fs.existsSync(path.join(root, "home", ".pi-lens", "canary.log")),
				"the packed package's prepare should write inside the scratch root",
			).toBe(true);
			expect(
				fs.existsSync(path.join(ambient, ".pi-lens")),
				"nothing should reach a home outside the scratch root",
			).toBe(false);

			// The negative half, wired rather than decorative (#2619 review N6):
			// pack the SAME fixture under an UNPINNED env — what a call site gets
			// when it builds `{...process.env}` itself instead of using
			// scratchEnv — and watch the marker follow HOME into the ambient dir.
			// Without this the positive assertion above is compatible with a
			// fixture that always writes to the scratch root regardless of env,
			// which would make the whole canary vacuous.
			npm(["pack", "--json", "--pack-destination", root], fixture, {
				...process.env,
				HOME: ambient,
				USERPROFILE: ambient,
			});
			expect(
				fs.existsSync(path.join(ambient, ".pi-lens", "canary.log")),
				"the fixture must actually resolve os.homedir() — otherwise the assertion above proves nothing",
			).toBe(true);
		} finally {
			fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
		}
	}, 120_000);

	it("gives a REAL child a home and an install log inside the scratch root", () => {
		// A real child, not an in-process assertion: the bug was a child
		// inheriting the ambient environment, and `os.homedir()` in THIS process
		// can only ever report the ambient one.
		const probe = [
			"-e",
			"console.log(JSON.stringify({" +
				"homedir: require('node:os').homedir()," +
				"installLog: process.env.PI_LENS_INSTALL_LOG ?? null," +
				"piLensHome: process.env.PI_LENS_HOME ?? null," +
				"npmCache: process.env.npm_config_cache ?? null}))",
		];
		const stdout = execFileSync(process.execPath, probe, {
			encoding: "utf8",
			env: scratchEnv(scratchRoot),
			timeout: 30_000,
		});
		const seen = JSON.parse(stdout);
		expect(seen.homedir).toBe(path.join(scratchRoot, "home"));
		expect(seen.homedir).not.toBe(os.homedir());
		expect(seen.installLog).toBe(
			path.join(scratchRoot, "home", ".pi-lens", "install.log"),
		);
		expect(seen.piLensHome).toBe(path.join(scratchRoot, "home", ".pi-lens"));
		expect(seen.npmCache).toBe(path.join(scratchRoot, "npm-cache"));
	});
});

describe("release-QA verdict state space (#2619 review round 3)", () => {
	// The rail's cell list, one case per reachable cell. The table lives in the
	// PR body; these are the cells as executable claims.

	// --- C1 vs C2: BLOCKED is about the HOST, never about the candidate -----
	it("C1: pi that will not boot at all is BLOCKED, no candidate blamed", () => {
		const classified = classifyRunFailure({
			bootProbeOk: false,
			bootProbeReason: "pi exited early (code 1)",
		});
		expect(classified.blocked).toBe(true);
		expect(classified.blockedReason).toContain(
			"pi could not boot without the candidate",
		);
		expect(classified.candidateFailure).toBe("");
		const verdict = shipVerdict([], {
			blocked: true,
			blockedReason: classified.blockedReason,
		});
		expect(verdict.verdict).toBe("BLOCKED");
		expect(verdictExitCode(verdict.verdict)).toBe(3);
	});

	it("C2: a candidate that will not install, on a pi that boots, is DO-NOT-SHIP", () => {
		const classified = classifyRunFailure({
			bootProbeOk: true,
			candidateError: "npm ERR! code ETARGET",
		});
		expect(classified.blocked).toBe(false);
		expect(classified.candidateFailure).toContain(
			"candidate could not be installed or activated",
		);
		expect(classified.candidateFailure).toContain("ETARGET");
	});

	it("C2: a candidate that stops a booted pi from starting is DO-NOT-SHIP", () => {
		const classified = classifyRunFailure({
			bootProbeOk: true,
			candidateRpcReason: "no get_commands response within 60000ms",
		});
		expect(classified.blocked).toBe(false);
		expect(classified.candidateFailure).toContain(
			"pi booted bare but not with the candidate installed",
		);
	});

	it("C2: every row reads UNTESTED and none is counted in rows", () => {
		// The N2 defect: this cell used to FAIL all eleven rows with the copied
		// cause and write ZERO witnesses — a verdict with no witness, against
		// Hard Rule 1 and against the legend's definition of `rows`.
		const cause = "candidate could not be installed or activated: ETARGET";
		const classified = classifyRowOutcome({
			status: "candidate-failure",
			detail: cause,
		});
		expect(classified.outcome).toBe("UNTESTED");
		expect(classified.detail).toBe(cause);

		const results = ["a", "b", "c"].map((id) => ({
			id,
			outcome: classified.outcome,
			detail: classified.detail,
			implemented: false,
		}));
		const coverage = coverageArithmetic(results, 3);
		expect(coverage).toMatchObject({
			discovered: 3,
			rows: 0,
			pass: 0,
			fail: 0,
			untested: 3,
			balanced: true,
		});
	});

	it("C2: no probe is driven for any row, and none is FAILED", () => {
		// The N2 defect, at its own seam: the candidate failure used to be
		// copied onto every row as a FAIL.
		const request = rowProbeRequest({
			hasProbe: true,
			candidateFailure:
				"candidate could not be installed or activated: ETARGET",
		});
		expect(request.attempted).toBe(false);
		expect(request.probe?.status).toBe("candidate-failure");
		expect(classifyRowOutcome(request.probe).outcome).toBe("UNTESTED");
	});

	it("C1: a blocked run drives no probe either", () => {
		const request = rowProbeRequest({
			hasProbe: true,
			blocked: true,
			blockedReason: "pi could not boot",
			candidateFailure: "ignored — blocked outranks it",
		});
		expect(request.attempted).toBe(false);
		expect(request.probe).toEqual({
			status: "blocked",
			detail: "pi could not boot",
		});
	});

	it("C8: a row with no probe is not counted in rows", () => {
		const request = rowProbeRequest({ hasProbe: false });
		expect(request.attempted).toBe(false);
		expect(request.probe?.status).toBe("unimplemented");
	});

	it("C3-C6: a healthy run drives the row's own probe", () => {
		expect(rowProbeRequest({ hasProbe: true })).toEqual({ attempted: true });
	});

	it("C2: the candidate failure is the verdict's own cause, not a row's", () => {
		const results = [row("a", "UNTESTED", "…", false)];
		const verdict = shipVerdict(results, {
			candidateFailure:
				"candidate could not be installed or activated: ETARGET",
		});
		expect(verdict.verdict).toBe("DO-NOT-SHIP");
		expect(verdict.reason).toContain("the candidate never activated");
		expect(verdict.reason).toContain("ETARGET");
		// Not INCONCLUSIVE: zero rows passed, but the run has a definite answer.
		expect(verdictExitCode(verdict.verdict)).toBe(1);
	});

	it("C1 outranks C2 when both are somehow set", () => {
		const verdict = shipVerdict([], {
			blocked: true,
			blockedReason: "pi could not boot",
			candidateFailure: "also this",
		});
		expect(verdict.verdict).toBe("BLOCKED");
	});

	// --- C7: Hard Rule 1 as code -------------------------------------------
	it("C7: a probe that claims PASS with no witness is downgraded to UNTESTED", () => {
		const downgraded = finalizeRowOutcome(
			{ outcome: "PASS", detail: "4 skills" },
			"",
		);
		expect(downgraded.outcome).toBe("UNTESTED");
		expect(downgraded.detail).toContain("no witness");
	});

	it("C7: a PASS with a witness that shows something is left alone", () => {
		const kept = finalizeRowOutcome(
			{ outcome: "PASS", detail: "4 skills" },
			"release-qa-evidence/skills-registered.json",
			'{"commands":[…]}',
		);
		expect(kept).toEqual({ outcome: "PASS", detail: "4 skills" });
	});

	it("C7: non-PASS outcomes pass through untouched, witness or not", () => {
		expect(
			finalizeRowOutcome({ outcome: "SKIPPED", detail: "no ref" }, "", ""),
		).toEqual({ outcome: "SKIPPED", detail: "no ref" });
		expect(
			finalizeRowOutcome({ outcome: "FAIL", detail: "0 skills" }, "p", ""),
		).toEqual({ outcome: "FAIL", detail: "0 skills" });
	});

	it("C7b: a PASS whose witness file is EMPTY is downgraded to UNTESTED", () => {
		// The reachable half (#2619 review N6): every shipped probe attaches a
		// witness OBJECT on its pass path, so the absence check alone never
		// fires. A 0-byte or whitespace-only witness shows nothing, and a row
		// that shows nothing is not a witnessed pass.
		for (const content of ["", "   ", "\n\t\n"]) {
			const downgraded = finalizeRowOutcome(
				{ outcome: "PASS", detail: "exit 0; 0 [FAIL] line(s); " },
				"release-qa-evidence/install-selftest.txt",
				content,
			);
			expect(downgraded.outcome).toBe("UNTESTED");
			expect(downgraded.detail).toContain("its witness is empty");
			expect(downgraded.detail).toContain("install-selftest.txt");
			expect(downgraded.downgraded).toBe(true);
		}
	});

	it("C7b: a downgraded row reports the reason, never the pass excerpt", () => {
		// `shows` is what the report's last column prints. Leaving the probe's
		// pass line there would put the claim back in the report that the
		// downgrade just removed.
		const downgraded = finalizeRowOutcome(
			{ outcome: "PASS", detail: "exit 0" },
			"release-qa-evidence/install-selftest.txt",
			"",
		);
		const shows = rowReportShows(downgraded, "exit 0; 0 [FAIL] line(s); ");
		expect(shows).toContain("its witness is empty");
		expect(shows).not.toContain("0 [FAIL] line(s)");
		// …and an ordinary row still shows the probe's own excerpt.
		expect(rowReportShows({ detail: "reason" }, "4 skill command(s)")).toBe(
			"4 skill command(s)",
		);
	});

	it("C7b: install-selftest exiting 0 in silence does not ship as a pass", () => {
		// The concrete row the reachable form was found on: `exit 0` with no
		// `[FAIL]` line is satisfied VACUOUSLY by a selftest that printed
		// nothing, and its witness is that same empty stdout.
		const verdict = classifySelftestOutput(0, "");
		expect(verdict.status).toBe("pass"); // the process really did succeed
		const finalized = finalizeRowOutcome(
			classifyRowOutcome(verdict),
			"release-qa-evidence/install-selftest.txt",
			"",
		);
		expect(finalized.outcome).toBe("UNTESTED");
	});

	it("C7b: a real selftest report still passes, and a [FAIL] line still fails", () => {
		const good =
			"  [PASS] dist/index.js (entry)\nselftest: 13 passed, 0 failed, 1 warned\n";
		const verdict = classifySelftestOutput(0, good);
		expect(verdict.status).toBe("pass");
		expect(verdict.shows).toContain("selftest: 13 passed");
		expect(
			finalizeRowOutcome(classifyRowOutcome(verdict), "p.txt", good).outcome,
		).toBe("PASS");
		expect(
			classifySelftestOutput(0, '  [FAIL] pi.skills "../../skills"\n').status,
		).toBe("fail");
		expect(classifySelftestOutput(1, good).status).toBe("fail");
	});
});

describe("release-QA global-config-location witnesses application (#3446 F1)", () => {
	afterEach(async () => {
		await cleanupTestEnvironmentsDrained("pi-lens-rqa-global-config-");
	});

	/**
	 * The row's real input: the resolver's view for `a.ts` in the fixture
	 * project, with the global file at `globalConfig`, rendered the way
	 * `pilens_effective_config` renders it. `PI_LENS_CONFIG_PATH` selects the
	 * file, so no ambient `~/.pi-lens/config.json` can shadow it; it is the
	 * global tier either way.
	 */
	async function answerFor(
		globalConfig: unknown,
		projectConfig: unknown = { lsp: { enabled: true } },
	) {
		const root = setupTestEnvironment("pi-lens-rqa-global-config-").tmpDir;
		const projectDir = path.join(root, "project");
		fs.mkdirSync(projectDir, { recursive: true });
		fs.writeFileSync(path.join(projectDir, "a.ts"), "export const a = 1;\n");
		// Defaults to the project fixture the runner writes (`setUpFixture`).
		fs.writeFileSync(
			path.join(projectDir, ".pi-lens.json"),
			`${JSON.stringify(projectConfig)}\n`,
		);
		const agentConfigPath = path.join(
			root,
			"agent",
			"extensions",
			"pi-lens.json",
		);
		return withGlobalConfig(agentConfigPath, globalConfig, async () => {
			const view = await effectiveConfig({
				cwd: projectDir,
				file: "a.ts",
				// A row-private HOME beside the project and agent dir, as
				// `rowHomeEnv` lays it out: neither path renders home-relative.
				homeDir: path.join(root, "home"),
			});
			const { content } = renderToolText("Config: …", view);
			return { text: content[0].text, agentConfigPath, view };
		});
	}

	it("passes when the global file's setting decides the server", async () => {
		const { text, agentConfigPath, view } = await answerFor({
			lsp: { disabledServers: [GLOBAL_CONFIG_LOCATION_SERVER] },
		});
		expect(view.provenanceCounts.global).toBeGreaterThanOrEqual(1);
		const judged = classifyGlobalConfigLocation(text, agentConfigPath);
		expect(judged).toMatchObject({ status: "pass" });
		expect(judged.shows).toContain(agentConfigPath);
	});

	it("fails the no-op-key mutation the location-only row passed", async () => {
		const { text, agentConfigPath } = await answerFor({ noSuchSetting: true });
		// The old row's whole criterion: the file is named. It still holds here.
		expect(text).toContain(agentConfigPath);
		expect(classifyGlobalConfigLocation(text, agentConfigPath).status).toBe(
			"fail",
		);
	});

	it("fails the old fixture, whose only key the project fixture also sets", async () => {
		const { text, agentConfigPath } = await answerFor({
			lsp: { enabled: true },
		});
		expect(classifyGlobalConfigLocation(text, agentConfigPath).status).toBe(
			"fail",
		);
	});

	it("fails when the project tier, not the global file, disables the server", async () => {
		const { text, agentConfigPath } = await answerFor(
			{ noSuchSetting: true },
			{ lsp: { disabledServers: [GLOBAL_CONFIG_LOCATION_SERVER] } },
		);
		expect(classifyGlobalConfigLocation(text, agentConfigPath).status).toBe(
			"fail",
		);
	});

	// The real resolver never produces these two views; each isolates one check.
	it.each([
		[
			"no global leaf counted",
			(view: any) => {
				view.provenanceCounts.global = 0;
			},
		],
		[
			"a different global file decided",
			(view: any) => {
				for (const server of view.file.servers)
					if (server.decidedBy) server.decidedBy.file = "/elsewhere.json";
			},
		],
	])("fails a view with %s", async (_label, tamper) => {
		const { view, agentConfigPath } = await answerFor({
			lsp: { disabledServers: [GLOBAL_CONFIG_LOCATION_SERVER] },
		});
		const tampered = JSON.parse(JSON.stringify(view));
		tamper(tampered);
		const { content } = renderToolText("Config: …", tampered);
		expect(
			classifyGlobalConfigLocation(content[0].text, agentConfigPath).status,
		).toBe("fail");
	});

	it("fails an answer with no structured view", () => {
		expect(
			classifyGlobalConfigLocation("Config: 1 file(s) contributing", "/x.json"),
		).toMatchObject({ status: "fail" });
	});
});

/**
 * The three 4.6.0 rows (#5915) judge answers the production code produced.
 * Each case below feeds the classifier the real resolver or the real tool
 * schema, so a mutation of that production code (not of the classifier) reds
 * the row's own test. The recurrence they guard is a user-facing change that
 * no row witnessed: `languages` (#195) and the array-valued item `type` that Copilot's Gemini endpoint
 * rejects (#5873).
 */
describe("release-QA languages-config-applied witnesses a first-line placement (#5915, #195)", () => {
	afterEach(async () => {
		await cleanupTestEnvironmentsDrained("pi-lens-rqa-languages-");
	});

	const SCRIPT = "#!/usr/bin/env python3\nprint('release-qa')\n";

	/** The row's input: `pilens_effective_config` for `bin/deploy`, rendered. */
	async function answerFor(
		projectConfig: unknown,
		script = SCRIPT,
		scriptPath = LANGUAGES_ROW_FILE,
	) {
		const root = setupTestEnvironment("pi-lens-rqa-languages-").tmpDir;
		const projectDir = path.join(root, "project");
		fs.mkdirSync(path.join(projectDir, "bin"), { recursive: true });
		fs.writeFileSync(path.join(projectDir, scriptPath), script);
		const projectConfigPath = path.join(projectDir, ".pi-lens.json");
		fs.writeFileSync(projectConfigPath, `${JSON.stringify(projectConfig)}\n`);
		const view = await effectiveConfig({
			cwd: projectDir,
			file: scriptPath,
			homeDir: path.join(root, "home"),
		});
		const { content } = renderToolText("Config: …", view);
		return { text: content[0].text, projectConfigPath, view };
	}

	const entry = {
		languages: {
			[LANGUAGES_ROW_LANGUAGE]: { lsp: { server: LANGUAGES_ROW_SERVER } },
		},
	};

	it("passes when the first line places the file and the entry's server is selected", async () => {
		const { text, projectConfigPath, view } = await answerFor(entry);
		// The premise the row's wording rests on: the extension-based answer is
		// absent for the script, so `file.language` cannot be the criterion.
		expect((view.file as { language?: string }).language).toBeUndefined();
		const judged = classifyLanguagesConfig(text, projectConfigPath);
		expect(judged).toMatchObject({ status: "pass" });
		expect(judged.shows).toContain("source shebang");
	});

	it("fails when the project has no languages entry", async () => {
		const { text, projectConfigPath } = await answerFor({
			lsp: { enabled: true },
		});
		expect(classifyLanguagesConfig(text, projectConfigPath).status).toBe(
			"fail",
		);
	});

	it("fails when the script has no first line that places it", async () => {
		const { text, projectConfigPath } = await answerFor(
			entry,
			"just some notes\n",
		);
		expect(classifyLanguagesConfig(text, projectConfigPath).status).toBe(
			"fail",
		);
	});

	it("fails when a `files` pattern, not the first line, places the file", async () => {
		const { text, projectConfigPath } = await answerFor(
			{
				languages: {
					[LANGUAGES_ROW_LANGUAGE]: {
						files: [LANGUAGES_ROW_FILE],
						lsp: { server: LANGUAGES_ROW_SERVER },
					},
				},
			},
			"just some notes\n",
		);
		expect(classifyLanguagesConfig(text, projectConfigPath).status).toBe(
			"fail",
		);
	});

	it("fails when the file name, not the first line, places it", async () => {
		const { text, projectConfigPath } = await answerFor(
			entry,
			SCRIPT,
			"bin/deploy.py",
		);
		expect(classifyLanguagesConfig(text, projectConfigPath).status).toBe(
			"fail",
		);
	});

	it("fails an answer that names a different server than the fixture", async () => {
		const { text, projectConfigPath } = await answerFor({
			languages: {
				[LANGUAGES_ROW_LANGUAGE]: { lsp: { server: "python-jedi" } },
			},
		});
		expect(classifyLanguagesConfig(text, projectConfigPath).status).toBe(
			"fail",
		);
	});

	it("fails an answer with no structured view", () => {
		expect(
			classifyLanguagesConfig("Config: 1 file(s)", "/x.json"),
		).toMatchObject({ status: "fail" });
	});
});

describe("release-QA row projects keep the server's path spelling (#5917 review)", () => {
	afterEach(async () => {
		await cleanupTestEnvironmentsDrained("pi-lens-rqa-symlink-");
	});

	// Recurrence: a symlinked scratch root (a `--scratch-root` link, macOS `/var`)
	// gave the row a config path the server, which resolves from the real path,
	// never reports, so `classifyLanguagesConfig` failed a correct configuration.
	it("resolves a symlinked scratch root, and the server's answer then matches", async () => {
		const root = setupTestEnvironment("pi-lens-rqa-symlink-").tmpDir;
		const real = path.join(root, "real");
		const link = path.join(root, "link");
		fs.mkdirSync(real);
		fs.symlinkSync(real, link, "dir");
		const projectDir = rowProjectDir(link, "languages-config-applied");
		expect(projectDir).toBe(
			path.join(fs.realpathSync(real), "languages-config-applied-project"),
		);
		fs.mkdirSync(path.join(projectDir, "bin"));
		fs.writeFileSync(
			path.join(projectDir, LANGUAGES_ROW_FILE),
			"#!/usr/bin/env python3\n",
		);
		const projectConfigPath = path.join(projectDir, ".pi-lens.json");
		fs.writeFileSync(
			projectConfigPath,
			JSON.stringify({
				languages: {
					[LANGUAGES_ROW_LANGUAGE]: { lsp: { server: LANGUAGES_ROW_SERVER } },
				},
			}),
		);
		// The server is started in the symlink's target and reports real paths.
		const view = await effectiveConfig({
			cwd: fs.realpathSync(projectDir),
			file: LANGUAGES_ROW_FILE,
			homeDir: path.join(root, "home"),
		});
		const { content } = renderToolText("Config: …", view);
		expect(
			classifyLanguagesConfig(content[0].text, projectConfigPath),
		).toMatchObject({ status: "pass" });
	});

	it("leaves a scratch root without a symlink unchanged", () => {
		const root = fs.realpathSync(
			setupTestEnvironment("pi-lens-rqa-symlink-").tmpDir,
		);
		expect(rowProjectDir(root, "x")).toBe(path.join(root, "x-project"));
	});
});

describe("release-QA skills-registration verdict (#2619 review N3)", () => {
	const PKG = "/proj/node_modules/pi-lens";
	const skill = (name: string, over: Record<string, unknown> = {}) => ({
		source: "skill",
		name: `skill:${name}`,
		sourceInfo: {
			path: `${PKG}/skills/${name}/SKILL.md`,
			source: "package:manifest",
			...over,
		},
	});
	const four = () => [
		skill("pi-lens-ast-grep"),
		skill("pi-lens-lsp-navigation"),
		skill("pi-lens-write-ast-grep-rule"),
		skill("pi-lens-write-tree-sitter-rule"),
	];

	it("passes four in-package skills registered by the package manifest", () => {
		const verdict = classifySkillsRegistration(four(), PKG);
		expect(verdict.status).toBe("pass");
		expect(verdict.shows).toContain("0 via extension:index, must be 0");
	});

	it("fails when a skill was re-added by the extension's own handler (#1416)", () => {
		// #1416: the handler contributed `<packageRoot>/skills`, pi merged it
		// raw, and every skill it registered is labelled `extension:index` —
		// which undid the settings package filters. One such skill is the
		// regression this row now guards.
		const commands = four();
		commands[0].sourceInfo.source = "extension:index";
		const verdict = classifySkillsRegistration(commands, PKG);
		expect(verdict.status).toBe("fail");
		expect(verdict.shows).toContain("1 via extension:index, must be 0");
	});

	it("fails when a skill resolved outside the installed package", () => {
		const commands = four();
		commands[1].sourceInfo.path = "/somewhere/else/skills/x/SKILL.md";
		expect(classifySkillsRegistration(commands, PKG).status).toBe("fail");
	});

	it("fails when fewer than the four shipped skills registered", () => {
		expect(classifySkillsRegistration(four().slice(0, 3), PKG).status).toBe(
			"fail",
		);
		const none = classifySkillsRegistration([], PKG);
		expect(none.status).toBe("fail");
		expect(none.shows).toContain("(none)");
	});

	it("ignores non-skill commands in the same response", () => {
		const commands = [
			...four(),
			{ source: "extension", name: "lens-health", sourceInfo: { path: PKG } },
		];
		expect(classifySkillsRegistration(commands, PKG).status).toBe("pass");
	});
});

describe("release-QA host-provided peer args (#2586 recombination)", () => {
	// scripts/supply-host-provided-deps.mjs emits ONE ENTRY PER LINE because a
	// peer range can contain a space — its own header says so, added by #2586's
	// review. A whitespace split turns the OR-form range into three argv
	// entries and hands `npm install` the tokens `||` and `^0.85.0` as package
	// names.
	it("keeps an OR-form range in one argv entry", () => {
		expect(
			parseSupplyArgs(
				"typebox@^1.0.0\n@earendil-works/pi-tui@^0.84.1 || ^0.85.0\n",
			),
		).toEqual(["typebox@^1.0.0", "@earendil-works/pi-tui@^0.84.1 || ^0.85.0"]);
	});

	it("drops blank lines and trailing whitespace", () => {
		expect(parseSupplyArgs("  a@1 \n\n b@2\n\n")).toEqual(["a@1", "b@2"]);
		expect(parseSupplyArgs("")).toEqual([]);
	});
});

/**
 * The real CLI out of a throwaway tree, with a fake `npm` first on PATH. One
 * spawn site for the call-site cells below (the ratchets count sites, not cells).
 */
function spawnReleaseQa(root: string, binDir: string, args: string[]) {
	return spawnSync(
		process.execPath,
		[path.join(root, "scripts", "release-qa.mjs"), ...args],
		{
			cwd: root,
			encoding: "utf8",
			timeout: 120_000,
			env: {
				...process.env,
				PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
			},
		},
	);
}

describe("release-QA pack call site (#3887 F1)", () => {
	it("parses lifecycle noise through main()'s npm pack call", () => {
		// F1 mutation (a): reverting main() to
		// `JSON.parse(packJson.slice(packJson.indexOf("[")))` never reaches the
		// `installing <filename>` log. Driving the real CLI out of a throwaway
		// tree with a fake npm and pi proves the call site, not only the exported
		// parser.
		const parent = fs.mkdtempSync(
			path.join(REPO_ROOT, ".probe-home", "release-qa-packcall-"),
		);
		const root = path.join(parent, "tree");
		const binDir = path.join(parent, "bin");
		const scratchRoot = path.join(parent, "scratch");
		const fakePi = path.join(parent, "fake-pi.mjs");
		try {
			fs.mkdirSync(path.join(root, "scripts", "lib"), { recursive: true });
			fs.mkdirSync(binDir, { recursive: true });
			for (const rel of [
				"scripts/release-qa.mjs",
				// release-qa imports the shared RPC driver (#4401), and its phase reader.
				"scripts/rpc-load-check.mjs",
				// and the git-install rows import the smoke's verdict (#6193), which
				// imports the extension entry's message (#6210).
				"scripts/git-install-smoke.mjs",
				"extension-build-guard.mjs",
				"scripts/lib/is-main-module.mjs",
				"scripts/lib/latency-log-phases.mjs",
				"scripts/lib/scratch-home-env.mjs",
				"scripts/lib/md-matrix.mjs",
				"scripts/lib/mcp-stdio-client.mjs",
				"scripts/supply-host-provided-deps.mjs",
				"scripts/lib/host-provided-deps.mjs",
				"package.json",
			]) {
				fs.copyFileSync(path.join(REPO_ROOT, rel), path.join(root, rel));
			}
			// release-qa's Git calls go through the copied helper, which resolves
			// its maintenance policy relative to itself (#4552 R2).
			copyFixtureGitHelper(root);
			gitInit(root, true);

			// `ci` succeeds; `pack --json` writes lifecycle noise (including a
			// valid-JSON non-listing line) then the pack listing; any other npm
			// subcommand fails, ending the run just after the listing is logged.
			const fakeNpm = path.join(binDir, "npm");
			fs.writeFileSync(
				fakeNpm,
				[
					"#!/usr/bin/env node",
					"const args = process.argv.slice(2);",
					'if (args[0] === "ci") process.exit(0);',
					'if (args[0] === "pack") {',
					'\tprocess.stdout.write("[setup-git-hooks] skipped (not a checkout).\\n");',
					'\tprocess.stdout.write(\'[{"event":"postpack"}]\' + "\\n");',
					'\tprocess.stdout.write(\'[{"filename":"pi-lens-4.3.0.tgz","files":[{"path":"package.json"}]}]\' + "\\n");',
					"\tprocess.exit(0);",
					"}",
					"process.exit(1);",
					"",
				].join("\n"),
			);
			fs.chmodSync(fakeNpm, 0o755);

			// The boot probe answers; `pi install` fails, so the run stops before
			// any real MCP session or row probe.
			fs.writeFileSync(
				fakePi,
				[
					"#!/usr/bin/env node",
					"const args = process.argv.slice(2);",
					'if (args[0] === "install") process.exit(1);',
					'process.stdin.setEncoding("utf8");',
					'let buf = "";',
					'process.stdin.on("data", (chunk) => {',
					"\tbuf += chunk;",
					'\tif (buf.includes("get_commands")) {',
					'\t\tprocess.stdout.write(JSON.stringify({ type: "response", command: "get_commands", data: { commands: [] } }) + "\\n");',
					'\t\tbuf = "";',
					"\t}",
					"});",
					"process.stdin.resume();",
					"",
				].join("\n"),
			);
			fs.chmodSync(fakePi, 0o755);

			const result = spawnReleaseQa(root, binDir, [
				"--pi",
				fakePi,
				"--from",
				"tree",
				"--baseline",
				BASELINE_PATH,
				"--scratch-root",
				scratchRoot,
				"--out",
				path.join(parent, "out"),
			]);
			expect(result.error, String(result.error)).toBeUndefined();
			expect(result.stdout).toContain("pi-lens-4.3.0.tgz");
		} finally {
			fs.rmSync(parent, { recursive: true, force: true, maxRetries: 5 });
		}
	}, 150_000);
});

describe("release-QA --mode call site (#6239 review F1)", () => {
	// Recurrence: `main` hands `opts.mode` to `shipVerdict`. Deleting that one
	// line left every pure `shipVerdict` cell green, and `--mode release` then
	// shipped with caveats (exit 2) on a SKIPPED git-install row, the defect the
	// flag exists to end. The real CLI runs out of a throwaway tree with a fake
	// npm and pi and a two-row baseline: `pack-skills-payload` PASSes (a run with
	// no witnessed row is INCONCLUSIVE in either mode) and `git-install-loads` is
	// SKIPPED without `--git-ref`, so the two modes must disagree on the exit code.
	it("carries --mode release from the CLI into the verdict", () => {
		const parent = fs.mkdtempSync(
			path.join(REPO_ROOT, ".probe-home", "release-qa-modecall-"),
		);
		const root = path.join(parent, "tree");
		const binDir = path.join(parent, "bin");
		const fakePi = path.join(parent, "fake-pi.mjs");
		const baseline = path.join(parent, "baseline.md");
		try {
			fs.mkdirSync(path.join(root, "scripts", "lib"), { recursive: true });
			fs.mkdirSync(binDir, { recursive: true });
			for (const rel of [
				"scripts/release-qa.mjs",
				"scripts/rpc-load-check.mjs",
				"scripts/git-install-smoke.mjs",
				"extension-build-guard.mjs",
				"scripts/lib/is-main-module.mjs",
				"scripts/lib/latency-log-phases.mjs",
				"scripts/lib/scratch-home-env.mjs",
				"scripts/lib/md-matrix.mjs",
				"scripts/lib/mcp-stdio-client.mjs",
				"scripts/supply-host-provided-deps.mjs",
				"scripts/lib/host-provided-deps.mjs",
				"package.json",
			]) {
				fs.copyFileSync(path.join(REPO_ROOT, rel), path.join(root, rel));
			}
			copyFixtureGitHelper(root);
			gitInit(root, true);

			fs.writeFileSync(
				baseline,
				[
					"| row id | feature | modality | entry point | pass criterion | witness | reuse | umbrella |",
					"| --- | --- | --- | --- | --- | --- | --- | --- |",
					"| pack-skills-payload | the pack carries the skills | pack | npm pack | present | listing | none | — |",
					"| git-install-loads | a git: install loads | git-install | pi install | loads | log | none | — |",
					"",
				].join("\n"),
			);

			// `npm install` lays down the package directory the runner looks for;
			// nothing else is called on the `--from npm:` path.
			const fakeNpm = path.join(binDir, "npm");
			fs.writeFileSync(
				fakeNpm,
				[
					"#!/usr/bin/env node",
					'import fs from "node:fs";',
					'import path from "node:path";',
					"const args = process.argv.slice(2);",
					'if (args[0] === "install") {',
					'\tconst dir = path.join(process.cwd(), "node_modules", "pi-lens");',
					"\tfs.mkdirSync(dir, { recursive: true });",
					'\tfs.writeFileSync(path.join(dir, "package.json"), "{}");',
					'\tfs.mkdirSync(path.join(dir, "dist"), { recursive: true });',
					'\tfs.writeFileSync(path.join(dir, "dist", "index.js"), "");',
					'\tfor (const n of ["a", "b", "c", "d"]) {',
					'\t\tfs.mkdirSync(path.join(dir, "skills", n), { recursive: true });',
					'\t\tfs.writeFileSync(path.join(dir, "skills", n, "SKILL.md"), "x");',
					"\t}",
					"\tprocess.exit(0);",
					"}",
					"process.exit(1);",
					"",
				].join("\n"),
			);
			fs.chmodSync(fakeNpm, 0o755);

			fs.writeFileSync(
				fakePi,
				[
					"#!/usr/bin/env node",
					"const args = process.argv.slice(2);",
					'if (args[0] === "install") process.exit(0);',
					'process.stdin.setEncoding("utf8");',
					'let buf = "";',
					'process.stdin.on("data", (chunk) => {',
					"\tbuf += chunk;",
					'\tif (buf.includes("get_commands")) {',
					'\t\tprocess.stdout.write(JSON.stringify({ type: "response", command: "get_commands", data: { commands: [] } }) + "\\n");',
					'\t\tbuf = "";',
					"\t}",
					"});",
					"process.stdin.resume();",
					"",
				].join("\n"),
			);
			fs.chmodSync(fakePi, 0o755);

			const drive = (extra: string[], label: string) => {
				const result = spawnReleaseQa(root, binDir, [
					"--pi",
					fakePi,
					"--from",
					"npm:pi-lens@4.3.0",
					"--baseline",
					baseline,
					"--scratch-root",
					path.join(parent, `scratch-${label}`),
					"--out",
					path.join(parent, `out-${label}`),
					...extra,
				]);
				expect(result.error, String(result.error)).toBeUndefined();
				return result;
			};

			const workingTree = drive([], "wt");
			expect(workingTree.stdout, workingTree.stderr).toContain(
				"verdict: SHIP-WITH-CAVEATS",
			);
			expect(workingTree.status).toBe(2);

			const release = drive(["--mode", "release"], "rel");
			expect(release.stdout, release.stderr).toContain("verdict: INCONCLUSIVE");
			expect(release.status).toBe(3);
		} finally {
			fs.rmSync(parent, { recursive: true, force: true, maxRetries: 5 });
		}
	}, 280_000);
});

describe("release-QA dirty-checkout refusal (#2619 review F1)", () => {
	it("passes a clean checkout through", () => {
		expect(dirtyCheckoutRefusal("")).toBeNull();
		expect(dirtyCheckoutRefusal("  \n ")).toBeNull();
	});

	it("refuses a dirty checkout and names what is uncommitted", () => {
		const refusal = dirtyCheckoutRefusal(" M scripts/release-qa.mjs\n");
		expect(refusal).toContain("the checkout is dirty");
		expect(refusal).toContain("M scripts/release-qa.mjs");
		expect(refusal).toContain("--from npm:<spec>");
	});

	it("exits 4 from the real CLI when its own checkout is dirty", () => {
		// #2619 review N3 / MP-E: the pure refusal above is covered, but main()'s
		// CALL to it was not — disabling that call left every test green. The
		// runner resolves REPO_ROOT from its own file location, so running the
		// real script out of a throwaway tree with a dirty git repo at its root
		// exercises the call site itself. No pi, no network: the refusal fires
		// before the scratch root is created.
		const root = fs.mkdtempSync(
			path.join(REPO_ROOT, ".probe-home", "release-qa-dirty-"),
		);
		try {
			fs.mkdirSync(path.join(root, "scripts", "lib"), { recursive: true });
			for (const rel of [
				"scripts/release-qa.mjs",
				// release-qa imports the shared RPC driver (#4401), and its phase reader.
				"scripts/rpc-load-check.mjs",
				// and the git-install rows import the smoke's verdict (#6193), which
				// imports the extension entry's message (#6210).
				"scripts/git-install-smoke.mjs",
				"extension-build-guard.mjs",
				"scripts/lib/is-main-module.mjs",
				"scripts/lib/latency-log-phases.mjs",
				"scripts/lib/scratch-home-env.mjs",
				"scripts/lib/md-matrix.mjs",
				"scripts/lib/mcp-stdio-client.mjs",
			]) {
				fs.copyFileSync(path.join(REPO_ROOT, rel), path.join(root, rel));
			}
			// The copied helper's policy file travels with it (#4552 R2).
			copyFixtureGitHelper(root);
			gitInit(root);
			fs.writeFileSync(path.join(root, "uncommitted.txt"), "dirty\n");

			const result = spawnSync(
				process.execPath,
				[
					path.join(root, "scripts", "release-qa.mjs"),
					"--from",
					"tree",
					"--baseline",
					BASELINE_PATH,
				],
				{ encoding: "utf8", timeout: 60_000 },
			);
			expect(result.status).toBe(4);
			expect(result.stderr).toContain("the checkout is dirty");
			expect(result.stderr).toContain("uncommitted.txt");
		} finally {
			fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
		}
	}, 120_000);
});

describe("release-QA argument parsing (#2606)", () => {
	it("defaults to the committed baseline and a stated polling cap", () => {
		const opts = parseArgs([]);
		expect(opts.from).toBe("tree");
		expect(opts.pollCapMs).toBeGreaterThan(0);
		expect(opts.baseline.replaceAll("\\", "/")).toContain(
			"docs/release-qa-baseline.md",
		);
	});

	it("rejects an unknown option instead of ignoring it", () => {
		expect(() => parseArgs(["--wat"])).toThrow(/unknown option: --wat/);
	});

	it("refuses a non-numeric polling cap rather than running with NaN", () => {
		// A NaN cap makes pollToTerminal expire on its first check, so the polled
		// row goes silently UNTESTED — a typo quietly shrinking the witnessed set
		// is the exact opposite of "coverage counted, not claimed".
		expect(() => parseArgs(["--poll-cap-ms", "abc"])).toThrow(
			/--poll-cap-ms must be a positive number, got abc/,
		);
		expect(() => parseArgs(["--poll-cap-ms", "0"])).toThrow(
			/--poll-cap-ms must be a positive number/,
		);
		expect(parseArgs(["--poll-cap-ms", "5000"]).pollCapMs).toBe(5000);
	});

	it("refuses a trailing value-taking flag rather than carrying undefined", () => {
		expect(() => parseArgs(["--pi"])).toThrow(/--pi requires a value/);
		expect(() => parseArgs(["--out"])).toThrow(/--out requires a value/);
		expect(() => parseArgs(["--git-ref"])).toThrow(
			/--git-ref requires a value/,
		);
	});

	it("accepts an explicit scratch root and the existing keep flag independently", () => {
		const opts = parseArgs(["--scratch-root", "/tmp/qa", "--keep"]);
		expect(opts.scratchRoot).toBe("/tmp/qa");
		expect(opts.keep).toBe(true);
	});

	it("removes an owned scratch root through the real filesystem helper", () => {
		const root = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-release-qa-test-"),
		);
		fs.writeFileSync(path.join(root, "marker"), "owned");
		removeScratchRoot(root);
		expect(fs.existsSync(root)).toBe(false);
	});

	it("removes an owned explicit scratch root on SIGTERM", async () => {
		const parent = fs.mkdtempSync(
			path.join(REPO_ROOT, ".probe-home", "release-qa-signal-"),
		);
		const scratchRoot = path.join(parent, "owned-scratch");
		const fakePi = path.join(parent, "fake-pi.mjs");
		fs.writeFileSync(fakePi, "#!/usr/bin/env node\nprocess.stdin.resume();\n");
		fs.chmodSync(fakePi, 0o755);
		try {
			const child = spawn(
				process.execPath,
				[
					path.join(REPO_ROOT, "scripts/release-qa.mjs"),
					"--pi",
					fakePi,
					"--scratch-root",
					scratchRoot,
					"--from",
					"npm:pi-lens@0.0.0",
					"--poll-cap-ms",
					"1000",
				],
				{ cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
			);
			const result = await new Promise<{
				code: number | null;
				signal: NodeJS.Signals | null;
				stderr: string;
			}>((resolve) => {
				let signalled = false;
				let stderr = "";
				child.stderr.on("data", (chunk: Buffer) => {
					stderr += chunk.toString();
				});
				child.stdout.on("data", (chunk: Buffer) => {
					if (signalled || !chunk.toString().includes("scratch root:")) return;
					signalled = true;
					child.kill("SIGTERM");
				});
				child.once("close", (code, signal) =>
					resolve({ code, signal, stderr }),
				);
			});
			expect(result, result.stderr).toMatchObject({ code: 143, signal: null });
			expect(fs.existsSync(scratchRoot)).toBe(false);
		} finally {
			fs.rmSync(parent, { recursive: true, force: true });
		}
	});
});
// flake-shape: real-process-spawn — this test calls a child-process helper; its boundary remains part of the contention surface

describe("release-QA codemode nested guard row (#3805)", () => {
	// Recurrence it guards: pi 0.99's codemode tool runs `tools.edit/read/bash`
	// from a script. Nothing drove a NESTED call through pi-lens's hooks before
	// #3805, so a pi (or pi-lens) change that let a nested edit skip read-guard,
	// or swallowed the turn_end check behind a script, would have shipped
	// green: the unit suite never sees `parentToolCallId`.
	type Call = {
		id: string;
		nested: boolean;
		toolName: string;
		isError: boolean;
		text: string;
	};
	type Witness = {
		nested: Call[];
		topLevel: Call[];
		providerRows: Array<{ turn: number; userMessages: string[] }>;
		files: { b: string | null; c: string | null };
	};
	// A witness runCodemodeNestedProbe wrote against a real pi 0.99.2 (see its
	// `_provenance`). Every mutation below starts from it, so the classifier is
	// held to the shape pi really emits, not one this file typed.
	const real = (): Witness =>
		JSON.parse(
			fs.readFileSync(
				path.join(
					REPO_ROOT,
					"tests",
					"fixtures",
					"release-qa",
					"codemode-nested-pi-0.99.2.witness.json",
				),
				"utf8",
			),
		);
	const callAt = (w: Witness, id: string) => {
		const call = [...w.nested, ...w.topLevel].find((c) => c.id === id);
		if (!call) throw new Error(`fixture has no call ${id}`);
		return call;
	};
	// c1/4 is the nested edit of the unread c.ts; c1/6 the licensed edit of
	// b.ts; c1/7 the nested dispatch wait; t1 the top-level turn_end wait.

	it("documents the row and implements its probe", () => {
		const { rows } = parseBaselineRows(baselineText());
		expect(rows.find((r) => r.id === CODEMODE_NESTED_ROW_ID)).toBeDefined();
		expect(implementedRowIds()).toContain(CODEMODE_NESTED_ROW_ID);
	});

	it("passes the witness a real pi 0.99.2 wrote", () => {
		const verdict = classifyCodemodeNested(real());
		expect(verdict.status, verdict.detail).toBe("pass");
		expect(verdict.shows).toContain("c1/4");
		expect(verdict.shows).toContain("turn 2");
	});

	it("fails when the nested edit-without-read was not blocked", () => {
		const w = real();
		Object.assign(callAt(w, "c1/4"), {
			isError: false,
			text: "Successfully replaced 1 block(s) in c.ts.",
		});
		const verdict = classifyCodemodeNested(w);
		expect(verdict.status).toBe("fail");
		expect(verdict.detail).toContain("no nested edit was blocked");
	});

	it("fails when read-guard's text came back but c.ts was written anyway", () => {
		const w = real();
		w.files.c = "export const c = 2;\n";
		const verdict = classifyCodemodeNested(w);
		expect(verdict.status).toBe("fail");
		expect(verdict.detail).toContain("c.ts on disk changed");
	});

	it("fails when the block is about a different file than c.ts", () => {
		const w = real();
		callAt(w, "c1/4").text = callAt(w, "c1/4").text.replaceAll("c.ts", "d.ts");
		expect(classifyCodemodeNested(w).status).toBe("fail");
	});

	it("does not read another error on c.ts as read-guard's block", () => {
		const w = real();
		callAt(w, "c1/4").text = "EACCES: permission denied, open c.ts";
		const verdict = classifyCodemodeNested(w);
		expect(verdict.status).toBe("fail");
		expect(verdict.detail).toContain("no nested edit was blocked");
	});

	it("fails when the licensed nested edit of b.ts was blocked too", () => {
		const w = real();
		Object.assign(callAt(w, "c1/6"), {
			isError: true,
			text: "🔄 RETRYABLE — Edit without read: you have not read b.ts",
		});
		const verdict = classifyCodemodeNested(w);
		expect(verdict.status).toBe("fail");
		expect(verdict.detail).toContain("blocked a licensed edit");
	});

	it("fails when b.ts never received the edit", () => {
		const w = real();
		w.files.b = "export const b = 1;\n";
		expect(classifyCodemodeNested(w).detail).toContain("debugger;=false");
	});

	it("fails, naming the cause, when no nested call ran at all", () => {
		const w = real();
		w.nested = [];
		const verdict = classifyCodemodeNested(w);
		expect(verdict.status).toBe("fail");
		expect(verdict.detail).toContain("codemode tool did not run");
	});

	it.each([
		["the nested dispatch wait expired", "c1/7", "POLL_EXPIRED b.ts\n"],
		["the turn_end wait expired", "t1", "POLL_EXPIRED turn_end\n"],
		["the turn_end wait never ran", "t1", ""],
		["the b.ts dispatch wait never ran", "c1/7", "POLL_COMPLETE d.ts\n"],
		[
			"the warm-up wait expired while b.ts completed",
			"c1/7",
			"POLL_EXPIRED d.ts\nPOLL_COMPLETE b.ts\n",
		],
	])("is UNTESTED, never PASS, when %s", (_name, id, text) => {
		const w = real();
		callAt(w, id).text = text;
		const verdict = classifyCodemodeNested(w);
		expect(verdict.status).toBe("expired");
		expect(classifyRowOutcome(verdict).outcome).toBe("UNTESTED");
	});

	it.each([
		[
			"no provider request carries a check",
			(t: string) => t.replace("[pi-lens automated check", "[note"),
		],
		["the check names no file", (t: string) => t.replaceAll("b.ts", "x.ts")],
		[
			"the check names no debugger blocker",
			(t: string) => t.replace(/debugger/gi, "thing"),
		],
	])("fails when %s", (_name, edit) => {
		const w = real();
		for (const row of w.providerRows) {
			row.userMessages = row.userMessages.map(edit);
		}
		const verdict = classifyCodemodeNested(w);
		expect(verdict.status).toBe("fail");
		expect(verdict.detail).toContain(
			"no provider request carried a turn_end check",
		);
	});

	it("reports no provider requests when the provider log is empty", () => {
		const w = real();
		w.providerRows = [];
		expect(classifyCodemodeNested(w).detail).toContain(
			"no provider requests recorded",
		);
	});

	describe("reading pi's RPC event stream", () => {
		// Real `tool_execution_*` events from pi 0.99.2 (nested calls carry
		// `parentToolCallId`; the codemode call that made them does not).
		const events = fs
			.readFileSync(
				path.join(
					REPO_ROOT,
					"tests",
					"fixtures",
					"release-qa",
					"codemode-tool-execution-events-pi-0.99.2.ndjson",
				),
				"utf8",
			)
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));

		it("keeps pi's parentToolCallId as the nested marker", () => {
			const { nested, topLevel } = summarizeToolEnds(events);
			expect(nested.map((c) => c.id)).toEqual(["c1/1", "c1/4"]);
			expect(topLevel.map((c) => c.id)).toEqual(["c1"]);
			expect(nested.find((c) => c.id === "c1/4")).toMatchObject({
				toolName: "edit",
				isError: true,
			});
			expect(nested.find((c) => c.id === "c1/4")?.text).toContain(
				"Edit without read",
			);
		});

		it("ignores events that are not tool_execution_end", () => {
			const all = summarizeToolEnds(events);
			expect(all.nested.length + all.topLevel.length).toBe(3);
		});

		it("reads an empty stream as no calls", () => {
			expect(summarizeToolEnds([])).toEqual({ nested: [], topLevel: [] });
		});
	});

	describe("reachability is decided before the run", () => {
		it.each([
			["pi 0.99.0", true],
			["0.99.2", true],
			["pi 1.0.0", true],
			["0.98.9", false],
			["0.85.1", false],
			["0.80.10", false],
			["not a version", false],
		])("%s reachable=%s", (text, reachable) => {
			expect(
				planCodemodeRow({
					piVersionText: text,
					piAiIndex: "/x/pi-ai/dist/index.js",
				}).reachable,
			).toBe(reachable);
		});

		it("is unreachable without the host's own pi-ai, naming why", () => {
			const plan = planCodemodeRow({
				piVersionText: "0.99.2",
				piAiIndex: null,
			});
			expect(plan.reachable).toBe(false);
			expect(plan.reason).toContain("pi-ai");
		});

		it("reads the first x.y.z out of a --version line", () => {
			expect(parsePiVersion("pi 0.99.2")).toEqual([0, 99, 2]);
			expect(parsePiVersion("v1.2.3-beta.4")).toEqual([1, 2, 3]);
			expect(parsePiVersion("")).toBeNull();
		});

		it("drives no pi and skips, without leaving the run INCONCLUSIVE, on an old pi", async () => {
			const dir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-codemode-old-pi-"),
			);
			try {
				const fakePi = path.join(dir, "fake-pi.mjs");
				fs.writeFileSync(
					fakePi,
					"#!/usr/bin/env node\nconsole.log('0.98.9');\n",
				);
				fs.chmodSync(fakePi, 0o755);
				const probe = await runCodemodeNestedProbe({
					piBin: fakePi,
					env: { PATH: process.env.PATH },
					scratchRoot: dir,
				});
				expect(probe).toMatchObject({
					status: "unreachable",
					unmeasured: false,
				});
				expect(probe.detail).toContain("no built-in codemode tool");
				expect(classifyRowOutcome(probe).outcome).toBe("SKIPPED");
				expect(isUnmeasured(probe)).toBe(false);
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		});

		describe("reads the version from the binary's output, never its path", () => {
			const probeFakePi = async (
				dirName: string,
				script: string,
			): Promise<{ detail: string; status: string }> => {
				const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-qa-4176-"));
				try {
					const binDir = path.join(dir, dirName);
					fs.mkdirSync(binDir);
					const fakePi = path.join(binDir, "fake-pi.mjs");
					fs.writeFileSync(fakePi, `#!/usr/bin/env node\n${script}\n`);
					fs.chmodSync(fakePi, 0o755);
					return await runCodemodeNestedProbe({
						piBin: fakePi,
						env: { PATH: process.env.PATH },
						scratchRoot: dir,
					});
				} finally {
					fs.rmSync(dir, { recursive: true, force: true });
				}
			};

			it("skips an old pi installed under a path that embeds a new version", async () => {
				const probe = await probeFakePi(
					"tools-9.9.9",
					"console.log('0.98.9');",
				);
				expect(probe.status).toBe("unreachable");
				expect(probe.detail).toContain("pi 0.98.9 has no built-in codemode");
			});

			it("does not skip a new pi for age under a path that embeds an old version", async () => {
				const probe = await probeFakePi(
					"tools-0.1.0",
					"console.log('0.99.2');",
				);
				expect(probe.status).toBe("unreachable");
				expect(probe.detail).not.toContain("no built-in codemode");
				expect(probe.detail).toContain("pi-ai");
			});

			it("does not skip a new pi for age under a path with no version", async () => {
				const probe = await probeFakePi("tools", "console.log('0.99.2');");
				expect(probe.detail).not.toContain("no built-in codemode");
				expect(probe.detail).toContain("pi-ai");
			});

			it("reports an unreadable version, not the path's, when --version fails", async () => {
				const probe = await probeFakePi(
					"tools-9.9.9",
					"console.error('boom');process.exit(1);",
				);
				expect(probe.status).toBe("unreachable");
				expect(probe.detail).toContain("could not read a pi version");
				expect(probe.detail).not.toContain("9.9.9");
				expect(probe.detail).not.toContain("has no built-in codemode");
			});
		});
	});

	describe("locating the pi binary's own pi-ai", () => {
		const layout = (hoisted: boolean) => {
			const root = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-pi-ai-locate-"),
			);
			const pkg = path.join(
				root,
				"node_modules",
				"@earendil-works",
				"pi-coding-agent",
			);
			fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
			fs.writeFileSync(
				path.join(pkg, "package.json"),
				JSON.stringify({ name: "@earendil-works/pi-coding-agent" }),
			);
			fs.writeFileSync(path.join(pkg, "dist", "cli.js"), "");
			const piAi = hoisted
				? path.join(root, "node_modules", "@earendil-works", "pi-ai")
				: path.join(pkg, "node_modules", "@earendil-works", "pi-ai");
			fs.mkdirSync(path.join(piAi, "dist"), { recursive: true });
			fs.writeFileSync(path.join(piAi, "dist", "index.js"), "");
			return { root, pkg, index: path.join(piAi, "dist", "index.js") };
		};

		it.each([
			["nested under the host", false],
			["hoisted beside the host", true],
		])("finds pi-ai %s", (_name, hoisted) => {
			const { root, pkg, index } = layout(hoisted);
			try {
				expect(locatePiAiIndex(path.join(pkg, "dist", "cli.js"), {})).toBe(
					index,
				);
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		});

		it("resolves a bare binary name through PATH", () => {
			const { root, pkg, index } = layout(false);
			try {
				expect(
					locatePiAiIndex("cli.js", { PATH: path.join(pkg, "dist") }),
				).toBe(index);
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		});

		it("is null when the binary is not inside a pi-coding-agent package", () => {
			const root = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-pi-ai-none-"),
			);
			try {
				fs.writeFileSync(path.join(root, "pi"), "");
				expect(locatePiAiIndex(path.join(root, "pi"), {})).toBeNull();
				expect(locatePiAiIndex("no-such-binary", { PATH: root })).toBeNull();
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		});
	});

	describe("the scripted scenario", () => {
		const turns = () =>
			buildCodemodeScenario({
				pollScriptPath: "/s/poll.mjs",
				latencyLogPath: "/s/latency.log",
				capMs: 1234,
			});

		it("is a codemode call, a turn_end wait, then a closing text turn", () => {
			const [first, second, third] = turns();
			expect(first[0]).toMatchObject({
				type: "toolCall",
				name: "codemode",
				id: "c1",
			});
			expect(second[0]).toMatchObject({ type: "toolCall", name: "bash" });
			expect(
				(second[0] as { arguments: { command: string } }).arguments.command,
			).toContain("turn_end 1234");
			expect(third).toEqual([{ type: "text", text: "done" }]);
		});

		it("carries a codemode script that compiles", () => {
			const { code } = (turns()[0][0] as { arguments: { code: string } })
				.arguments;
			const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
			expect(() => new AsyncFunction("tools", "text", code)).not.toThrow();
		});
	});

	describe("the latency-log wait the scenario runs", () => {
		const run = (rows: unknown[], key: string, capMs: number) => {
			const dir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-codemode-poll-"),
			);
			try {
				const script = path.join(dir, "poll.mjs");
				const log = path.join(dir, "latency.log");
				fs.writeFileSync(script, CODEMODE_POLL_SCRIPT);
				fs.writeFileSync(
					log,
					`${rows.map((row) => JSON.stringify(row)).join("\n")}\nnot json\n`,
				);
				return spawnSync(process.execPath, [script, log, key, String(capMs)], {
					encoding: "utf8",
				}).stdout.trim();
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		};
		const dispatch = {
			type: "tool_result",
			result: "dispatch_complete",
			filePath: "/p/b.ts",
		};
		const turnEnd = {
			type: "tool_result",
			toolName: "turn_end",
			result: "clean",
		};

		it("completes on the named file's dispatch_complete row", () => {
			expect(run([dispatch], "b.ts", 5000)).toBe("POLL_COMPLETE b.ts");
		});

		it("does not complete on another file's dispatch", () => {
			expect(run([{ ...dispatch, filePath: "/p/d.ts" }], "b.ts", -1)).toBe(
				"POLL_EXPIRED b.ts",
			);
		});

		it("completes turn_end only on the pipeline's tool_result row, not a phase row", () => {
			expect(run([turnEnd], "turn_end", 5000)).toBe("POLL_COMPLETE turn_end");
			expect(
				run(
					[{ type: "phase", toolName: "turn_end", phase: "knip" }],
					"turn_end",
					-1,
				),
			).toBe("POLL_EXPIRED turn_end");
		});

		it("expires, rather than completes, when the row never arrives", () => {
			expect(run([], "b.ts", -1)).toBe("POLL_EXPIRED b.ts");
		});
	});
});

// Recurrence: #6193 and #6194. 4.6.2 shipped with a Bun and a pnpm `git:`
// install of pi-lens both failing, while every release row installed the
// packed tarball, where the root `prepare` never runs. These rows run the
// git install of the candidate commit; `collect` stands in for the process
// boundary (clone, install, probes), and the verdict is the smoke's own.
describe("release-QA git install under Bun and pnpm (#6193, #6194)", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const d of dirs.splice(0))
			fs.rmSync(d, { recursive: true, force: true });
	});
	const scratch = () => {
		const d = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-release-qa-git-"));
		dirs.push(d);
		return d;
	};
	const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
	const clean = (pm: "bun" | "pnpm") => ({
		checkout: { ...ok(), step: "git checkout" },
		install: ok("installed\n"),
		report: ok(
			pm === "bun"
				? "Found 0 untrusted dependencies with scripts.\n"
				: "Automatically ignored builds during installation:\n  None\n",
		),
		binary: {
			path: "/w/pi-lens/node_modules/.bin/ast-grep",
			present: true,
			pinned: "0.51.3",
			run: ok("ast-grep 0.51.3\n"),
		},
		entries: [{ rel: "./dist/index.js", present: true }],
		piLoad: ok("PASS: pi-lens loaded"),
	});

	it("is a documented row for each manager", () => {
		const ids = parseBaselineRows(baselineText()).rows.map((r) => r.id);
		expect(ids).toEqual(
			expect.arrayContaining([
				GIT_INSTALL_PM_ROW_IDS.bun,
				GIT_INSTALL_PM_ROW_IDS.pnpm,
				GIT_INSTALL_PM_ROW_IDS.pnpm12,
			]),
		);
	});

	it("installs the exported commit from the checkout, in the scratch root", () => {
		const scratchRoot = scratch();
		const seen: Array<Record<string, unknown>> = [];
		const raw = runGitInstallPmProbe(
			"pnpm",
			{ exportedCommit: "abc123", scratchRoot, piBin: "/bin/pi" },
			{
				repo: "/repo",
				collect: (args: Record<string, unknown>) => {
					seen.push(args);
					return clean("pnpm");
				},
			},
		);
		expect(seen).toEqual([
			{
				pm: "pnpm",
				repo: "/repo",
				ref: "abc123",
				work: path.join(scratchRoot, "git-install-pnpm"),
				pi: "/bin/pi",
			},
		]);
		expect(raw.status).toBe("pass");
		expect(raw.witness?.content).toContain("installed");
		expect(classifyRowOutcome(raw).outcome).toBe("PASS");
	});

	it("fails the row on the #6193 Bun prepare failure", () => {
		const facts = {
			...clean("bun"),
			install: {
				status: 1,
				stdout: "",
				stderr: 'error: prepare script from "pi-lens" exited with 1\n',
			},
		};
		const raw = runGitInstallPmProbe(
			"bun",
			{ exportedCommit: "abc123", scratchRoot: scratch() },
			{ collect: () => facts },
		);
		expect(raw.status).toBe("fail");
		expect(raw.detail).toContain("[FAIL] install: exit 1");
	});

	// Recurrence (#6210): pnpm 12 skips the root `prepare` under `--prod` and
	// exits 0, so the install reported success and pi loaded nothing. The row
	// passes an unbuilt clone only when pi refuses it with the guard's message.
	describe("pnpm 12 row (#6210)", () => {
		const refused = {
			status: 1,
			stdout: `pi-exit: code=1 signal=null\npi stderr (tail):\nError: Failed to load extension "/w/extension-build-guard.mjs": Failed to load extension: ${MISSING_BUILD_MESSAGE}\n`,
			stderr: "",
		};
		const unbuilt = (over: Record<string, unknown> = {}) => ({
			...clean("pnpm"),
			report: ok(
				"Automatically ignored builds during installation:\n  Cannot identify as no node_modules found\n",
			),
			entries: [
				{ rel: "./dist/index.js", present: false },
				{ rel: "./extension-build-guard.mjs", present: true },
			],
			acceptMissingBuild: true,
			piLoad: refused,
			...over,
		});
		const ctx = () => ({
			exportedCommit: "abc123",
			scratchRoot: scratch(),
			piBin: "/bin/pi",
		});

		it("installs the pinned pnpm 12 and judges the clone in accept mode", () => {
			const seen: Array<Record<string, unknown>> = [];
			const c = ctx();
			const raw = runGitInstallPmProbe("pnpm12", c, {
				repo: "/repo",
				collect: (args: Record<string, unknown>) => {
					seen.push(args);
					return unbuilt({ pmInstall: ok("added 1 package") });
				},
			});
			expect(seen).toEqual([
				{
					pm: "pnpm",
					pmVersion: PNPM_12_PIN,
					acceptMissingBuild: true,
					repo: "/repo",
					ref: "abc123",
					work: path.join(c.scratchRoot, "git-install-pnpm12"),
					pi: "/bin/pi",
				},
			]);
			expect(raw.status).toBe("pass");
			expect(raw.detail).toContain("[PASS] pm-install: installed");
			expect(raw.detail).toContain("[PASS] pi-loads: pi refused");
			expect(classifyRowOutcome(raw).outcome).toBe("PASS");
		});

		it("fails the row when pnpm 12 loads nothing and pi says nothing", () => {
			const raw = runGitInstallPmProbe("pnpm12", ctx(), {
				collect: () => unbuilt({ piLoad: ok("PASS: pi-lens loaded") }),
			});
			expect(raw.status).toBe("fail");
			expect(raw.detail).toContain("[FAIL] pi-loads: pi did not refuse");
		});

		it("skips, never passes, when pnpm 12 cannot be installed", () => {
			const raw = runGitInstallPmProbe("pnpm12", ctx(), {
				collect: () => ({
					acceptMissingBuild: true,
					pmInstall: { status: 1, stderr: "ENOTFOUND registry" },
				}),
			});
			expect(raw.status).toBe("unreachable");
			expect(raw.detail).toContain(
				`pnpm ${PNPM_12_PIN} could not be installed`,
			);
		});

		it("does not install a package manager for the strict rows", () => {
			const seen: Array<Record<string, unknown>> = [];
			runGitInstallPmProbe("pnpm", ctx(), {
				collect: (args: Record<string, unknown>) => {
					seen.push(args);
					return clean("pnpm");
				},
			});
			expect(seen[0]).not.toHaveProperty("pmVersion");
			expect(seen[0]).not.toHaveProperty("acceptMissingBuild");
		});
	});

	it("skips, never passes, when the manager is not on PATH or no commit was exported", () => {
		const enoent = Object.assign(new Error("spawnSync pnpm ENOENT"), {
			code: "ENOENT",
		});
		const missing = runGitInstallPmProbe(
			"pnpm",
			{ exportedCommit: "abc123", scratchRoot: scratch() },
			{
				collect: () => ({
					...clean("pnpm"),
					install: { status: null, error: enoent },
				}),
			},
		);
		expect(missing.status).toBe("unreachable");
		expect(missing.detail).toContain("pnpm is not on PATH");
		let called = false;
		const npmOnly = runGitInstallPmProbe(
			"bun",
			{ exportedCommit: "", scratchRoot: scratch() },
			{
				collect: () => {
					called = true;
					return clean("bun");
				},
			},
		);
		expect(npmOnly.status).toBe("unreachable");
		expect(called).toBe(false);
	});
});
