#!/usr/bin/env node
/**
 * Release-QA runner (#2606) — witness the feature × modality matrix against a
 * REAL pi before a tag is cut.
 *
 * WHY THIS EXISTS
 * #2587: the four shipped skills were suspected of never registering for four
 * releases because no check ever asked a real pi what it loaded. The unit suite
 * and the nightly smokes are per-seam; nothing composed them into a release
 * verdict with COUNTED coverage, so a missing row read as absence rather than
 * arithmetic. This runner is that composition.
 *
 * WHAT IT DOES
 *   1. Reads `docs/release-qa-baseline.md` — the matrix is the DOCUMENT, not a
 *      copy of it in here. Every row id there must have a probe below and vice
 *      versa (`tests/scripts/release-qa.test.ts` enforces the tie).
 *   2. Exports the COMMITTED tree (`git archive HEAD`) into the scratch root and
 *      packs THERE — or takes `--from npm:pi-lens@X` to QA a published release
 *      instead — then installs the tarball into a SCRATCH project. The export
 *      matters: `npm pack` runs our own `prepack` (which rewrites
 *      `package.json` + `package-lock.json`, restored only by `postpack`, with
 *      no signal trap) and `prepare` (rebuilds `dist/`, downloads grammars,
 *      reinstalls git hooks), and none of that may happen in the live checkout.
 *      A dirty checkout is REFUSED rather than silently packed as its last
 *      commit.
 *   3. Installs that package into a scratch `pi`. EVERY child process — `pi`,
 *      the MCP server, `node`, and `npm` — runs under `scratchEnv()`, which
 *      pins `HOME`, `USERPROFILE`, `PI_LENS_HOME`, `PILENS_DATA_DIR`,
 *      `PI_LENS_INSTALL_LOG` and `npm_config_cache` inside the scratch root
 *      (AGENTS.md probe hygiene, #2506). `PI_LENS_INSTALL_LOG` is listed
 *      separately for a reason: it explicitly selects the warm-loader log
 *      file, while `PI_LENS_HOME` selects its fallback directory.
 *   4. Drives each row's entry point — the command or RPC a USER path takes,
 *      never a raw internal function — and writes `release-qa-report.md` plus
 *      one witness file per row under `release-qa-evidence/`.
 *
 * OUTCOMES
 * Every discovered row ends PASS / FAIL(cause) / UNTESTED(reason) /
 * SKIPPED(reason), and the four partition the discovered set — the report
 * asserts `discovered = pass + fail + untested + skipped`. An async row that
 * does not reach a terminal state before its polling cap expires UNTESTED,
 * never PASS.
 *
 * Two verdicts issue NO ship line at all:
 *   - **BLOCKED** — `pi` itself did not boot, probed BEFORE anything is
 *     installed. Nothing about the candidate was measured. A candidate that
 *     will not install or activate while pi boots fine is DO-NOT-SHIP, not
 *     BLOCKED: that is a result, not an untestable state.
 *   - **INCONCLUSIVE** — pi booted, but not one row produced a witness. "No
 *     row disagreed" is not evidence, so it never reads as ship-with-caveats.
 *
 * Exit codes: 0 ship · 1 do not ship · 2 ship with caveats (the EXPECTED
 * working-tree verdict — the git-install row is SKIPPED without `--git-ref`) ·
 * 3 BLOCKED or INCONCLUSIVE · 4 usage/self-check error.
 *
 * RUN MODES (#6239)
 * `--mode working-tree` (the default) is a run on a checkout: a SKIPPED
 * `git-install-*` row is a caveat and the run ends in exit 2. `--mode release`
 * is the run that decides a release: every `git-install-*` row must PASS, and a
 * SKIPPED or UNTESTED one (no `--git-ref`, no `bun` or `pnpm` on the host)
 * leaves the run INCONCLUSIVE, exit 3, with no ship verdict. A `--mode` this
 * file does not list is a usage error (exit 4).
 *
 * USAGE
 *   node scripts/release-qa.mjs [options]
 *     --pi <path>          pi binary to drive (default: `pi` on PATH)
 *     --from <source>      `tree` (default: npm pack this repo) or
 *                          `npm:pi-lens@<version>` to QA a published release
 *     --baseline <path>    default docs/release-qa-baseline.md
 *     --out <dir>          where the report + evidence land (default: cwd)
 *     --poll-cap-ms <n>    cap for polled async rows (default 120000)
 *     --git-ref <ref>      enable the git-install row against this pushed ref
 *     --mode <mode>        `working-tree` (default) or `release` (see RUN MODES)
 *     --keep               leave the scratch root on disk
 *     --scratch-root <dir> use this directory as the scratch root instead of
 *                          a fresh mkdtemp dir (created when missing; a
 *                          pre-existing directory is never removed on exit)
 *
 * Node-only, no new dependency. Every spawn is shell-free (execFile/spawn with
 * an argv array) per AGENTS.md.
 */

import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { PNPM_12_PIN, collectFacts, judge } from "./git-install-smoke.mjs";
import { gitExecFileSync } from "./lib/git-fixture-env.mjs";
import { scratchHomeEnv } from "./lib/scratch-home-env.mjs";
import { McpStdioClient } from "./lib/mcp-stdio-client.mjs";
import { parseTable } from "./lib/md-matrix.mjs";
import { parseNdjsonEntries } from "./lib/latency-log-phases.mjs";
import { startRpcSession } from "./rpc-load-check.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";

// ===========================================================================
// Pure core — parsing, outcome rules, arithmetic, rendering.
// Exported so `tests/scripts/release-qa.test.ts` can hold them without
// spawning a real pi (that is this runner's job, and install-smoke's lane).
// ===========================================================================

/**
 * pi's own label for the registrar that put a skill on the session, as
 * reported in `get_commands`' `sourceInfo.source`. `extension:index` is
 * `index.ts`'s `resources_discover` handler (#205) — pi-lens registering its
 * own skills — as opposed to a `pi.skills` manifest entry pi resolved itself.
 * Read off live pi 0.80.10 and 0.85.1 responses, both identical.
 *
 * #1416: pi-lens no longer contributes skill paths from that handler. pi
 * applies settings package filters (`packages[].skills`) only to manifest
 * resources and merges a contributed path raw, so the old contribution
 * re-added every excluded skill. Skills must now come from the manifest, so
 * this label is the one the skills row asserts is ABSENT.
 */
const EXTENSION_HANDLER_REGISTRAR = "extension:index";
/** How many skills pi-lens ships: one SKILL.md per dir under `skills`. */
const MIN_SHIPPED_SKILLS = 4;

/**
 * The baseline row that witnesses the installer registry (#2663): every
 * npm/pip entry installs for real through the tool smoke's registry install
 * lane, a genuine install failure is do-not-ship, and a registry-unreachable
 * classification refuses the ship verdict instead of reading as green.
 */
export const TOOL_SMOKE_INSTALL_ROW_ID = "tool-smoke-install";

/**
 * The baseline row that witnesses the RELEASE WORKFLOW's own publish
 * toolchain (#2940): `release.yml`'s publish job runs npm through
 * `npx -y "npm@<packageManager pin>"`, and until this row nothing ever ran
 * that path before a real release. 9183f39c6 left `npm publish` bare, so the
 * v4.1.6 run tagged, released, and then took an E404 from the registry
 * because Node 22's bundled npm has no OIDC trusted-publishing support.
 */
export const PUBLISH_TOOLCHAIN_ROW_ID = "publish-toolchain-pinned";

/**
 * The baseline row that witnesses pi's built-in `codemode` tool (#3805): a
 * script's nested `tools.edit` goes through pi-lens's `tool_call` and
 * `tool_result` hooks like a top-level call, so the read guard still blocks an
 * edit with no read and the turn_end check still reaches the next request.
 * Reachable only on a pi that ships codemode (0.99.0 and later).
 */
export const CODEMODE_NESTED_ROW_ID = "codemode-nested-guard";

/**
 * The baseline rows that run a `git:` install of the candidate commit under
 * Bun and pnpm (#6193, #6194), the way pi does: clone, then the package
 * manager with pi's own arguments inside the clone, root `prepare` included.
 * Both broke at 4.6.2 while every release row installed the packed tarball,
 * where `prepare` never runs. npm's git install is `ci.yml`'s
 * `prod-install-build` job on every pull request, and `git-install-loads`
 * with `--git-ref`.
 *
 * `pnpm12` is the one row that accepts an unbuilt clone (#6210): pnpm 12 skips
 * the root `prepare` under `--prod` and exits 0, and a git install is not
 * supported there. The row passes only if pi refuses the clone with the
 * extension entry's one clear message. It installs pnpm 12 itself, into the
 * scratch root, because the host's pnpm is whatever it is.
 */
export const GIT_INSTALL_PM_ROW_IDS = {
	bun: "git-install-bun",
	pnpm: "git-install-pnpm",
	pnpm12: "git-install-pnpm12",
};

/**
 * Short, schema-stable marker for the baseline's matrix table. Deliberately the
 * first two columns only: a marker naming a column that a later revision adds
 * or renames would stop finding the table and the runner would silently report
 * zero discovered rows.
 */
export const BASELINE_TABLE_MARKER = "| row id | feature |";

/** The matrix columns, in order. A baseline missing one is a hard error. */
export const BASELINE_COLUMNS = Object.freeze([
	"row id",
	"feature",
	"modality",
	"entry point",
	"pass criterion",
	"witness",
	"reuse",
	"umbrella",
]);

export const OUTCOME = Object.freeze({
	PASS: "PASS",
	FAIL: "FAIL",
	UNTESTED: "UNTESTED",
	SKIPPED: "SKIPPED",
});

/**
 * The run modes (#6239). `working-tree` is the default and keeps the documented
 * exit 2; `release` refuses a ship verdict while any `git-install-*` row did not
 * PASS. A mode outside this list is never guessed at: `parseArgs` refuses it and
 * `shipVerdict` answers INCONCLUSIVE.
 */
export const RUN_MODES = Object.freeze(["working-tree", "release"]);

/** The rows a `git:` install of the candidate decides (`git-install-loads`, `git-install-bun`, ...). */
const GIT_INSTALL_ROW = /^git-install(?:-|$)/;

/**
 * Parse the baseline matrix into ordered row records.
 *
 * Returns `{ rows, errors }`. `errors` is non-empty when the document cannot be
 * trusted as a row list — a missing table, a renamed/missing column, a blank id,
 * or a duplicate id. The caller treats any error as a self-check failure and
 * refuses to run: a matrix the runner half-understood would under-report
 * coverage while looking healthy, which is the exact failure #2606 exists to
 * end.
 *
 * @param {string} text  contents of docs/release-qa-baseline.md
 */
export function parseBaselineRows(text) {
	const table = parseTable(String(text ?? ""), BASELINE_TABLE_MARKER);
	if (!table) {
		return {
			rows: [],
			errors: [`no matrix table found (marker ${BASELINE_TABLE_MARKER})`],
		};
	}
	const errors = [];
	for (const column of BASELINE_COLUMNS) {
		if (!table.header.includes(column)) {
			errors.push(`baseline table is missing the "${column}" column`);
		}
	}
	if (errors.length > 0) return { rows: [], errors };

	const index = (name) => table.header.indexOf(name);
	const rows = [];
	const seen = new Set();
	for (const cells of table.rows) {
		const id = cells[index("row id")] ?? "";
		if (id === "") {
			errors.push(`row ${rows.length + 1} has a blank row id`);
			continue;
		}
		if (seen.has(id)) {
			errors.push(`duplicate row id "${id}"`);
			continue;
		}
		seen.add(id);
		rows.push({
			id,
			feature: cells[index("feature")] ?? "",
			modality: cells[index("modality")] ?? "",
			entryPoint: cells[index("entry point")] ?? "",
			passCriterion: cells[index("pass criterion")] ?? "",
			witness: cells[index("witness")] ?? "",
			reuse: cells[index("reuse")] ?? "",
			umbrella: cells[index("umbrella")] ?? "",
		});
	}
	if (rows.length === 0 && errors.length === 0) {
		errors.push("baseline matrix has no rows");
	}
	return { rows, errors };
}

/**
 * The outcome rules, as one total function over a probe's self-reported status.
 *
 * `expired` is the load-bearing one: a polled row whose cap elapsed before a
 * terminal state is UNTESTED, NEVER PASS. A runner that lets a timeout read as
 * success reports a green release it never witnessed.
 *
 * `unimplemented` is the second: a baseline row with no probe is UNTESTED with
 * that reason, so an unimplemented row is arithmetic rather than silence.
 *
 * @param {{ status?: string, detail?: string }} probe
 * @returns {{ outcome: string, detail: string }}
 */
export function classifyRowOutcome(probe) {
	const detail = String(probe?.detail ?? "").trim();
	switch (probe?.status) {
		case "pass":
			return { outcome: OUTCOME.PASS, detail };
		case "fail":
			return { outcome: OUTCOME.FAIL, detail: detail || "no cause recorded" };
		case "error":
			return { outcome: OUTCOME.FAIL, detail: detail || "probe threw" };
		case "expired":
			return {
				outcome: OUTCOME.UNTESTED,
				detail: detail || "polling cap expired before a terminal state",
			};
		case "unreachable":
			return {
				outcome: OUTCOME.SKIPPED,
				detail: detail || "unreachable in this run",
			};
		case "unimplemented":
			return {
				outcome: OUTCOME.UNTESTED,
				detail: detail || "no runner implementation for this row",
			};
		case "blocked":
			return {
				outcome: OUTCOME.UNTESTED,
				detail: detail || "run BLOCKED before this row was attempted",
			};
		case "candidate-failure":
			return {
				outcome: OUTCOME.UNTESTED,
				detail:
					detail || "the candidate never activated, so no probe was driven",
			};
		default:
			return {
				outcome: OUTCOME.UNTESTED,
				detail: `unknown probe status ${JSON.stringify(probe?.status ?? null)}`,
			};
	}
}

/** `PASS`, or `FAIL(cause)` / `UNTESTED(reason)` / `SKIPPED(reason)`. */
export function formatOutcome(result) {
	if (result.outcome === OUTCOME.PASS) return OUTCOME.PASS;
	return `${result.outcome}(${result.detail || "no reason recorded"})`;
}

/**
 * Counted coverage.
 *
 * `discovered` is the count of rows the BASELINE enumerated, passed in
 * separately and deliberately: taking it from `results.length` would make the
 * balance check below tautological, and an inert guard is worse than none. A
 * discovered row that produced no result — a `continue` added to the loop, a
 * probe map keyed wrong — then shows up as an ARITHMETIC MISMATCH instead of
 * quietly shrinking the denominator, which is the whole point of counting
 * coverage rather than claiming it.
 *
 * `rows` counts the rows this run actually ATTEMPTED: a blocked run attempts
 * none, so `rows` reads 0 rather than implying work that never happened.
 *
 * @param {ReadonlyArray<{ outcome: string, implemented?: boolean }>} results
 * @param {number} [discoveredCount]  rows enumerated in the baseline
 */
export function coverageArithmetic(results, discoveredCount) {
	const list = results ?? [];
	const count = (outcome) => list.filter((r) => r.outcome === outcome).length;
	const pass = count(OUTCOME.PASS);
	const fail = count(OUTCOME.FAIL);
	const untested = count(OUTCOME.UNTESTED);
	const skipped = count(OUTCOME.SKIPPED);
	const discovered =
		typeof discoveredCount === "number" ? discoveredCount : list.length;
	return {
		discovered,
		rows: list.filter((r) => r.implemented !== false).length,
		pass,
		fail,
		untested,
		skipped,
		balanced: pass + fail + untested + skipped === discovered,
	};
}

/** The single arithmetic line the skill quotes. */
export function renderCoverageLine(coverage) {
	const balance = coverage.balanced
		? ""
		: "  ** ARITHMETIC MISMATCH — a discovered row produced no outcome **";
	return (
		`coverage: discovered ${coverage.discovered} / rows ${coverage.rows} / ` +
		`untested ${coverage.untested}  ` +
		`(pass ${coverage.pass} · fail ${coverage.fail} · ` +
		`untested ${coverage.untested} · skipped ${coverage.skipped})${balance}`
	);
}

/**
 * The ship line. BLOCKED short-circuits everything: a run where pi could not
 * boot witnessed nothing, so it gets NO ship verdict — reporting it as
 * "do not ship" would be a verdict the run did not earn, and reporting it as
 * anything else would be worse.
 *
 * @param {ReadonlyArray<{ id: string, outcome: string, detail: string }>} results
 * @param {{ blocked?: boolean, blockedReason?: string, mode?: string }} [options]
 *   `mode` is one of `RUN_MODES`; omitted means `working-tree`.
 */
export function shipVerdict(results, options = {}) {
	// An omitted `mode` is the default; one passed as undefined, null or a
	// string outside RUN_MODES is not a mode this runner knows (#6239).
	const mode = "mode" in options ? options.mode : "working-tree";
	if (options.blocked) {
		return {
			verdict: "BLOCKED",
			reason: options.blockedReason || "pi could not boot",
			caveats: [],
		};
	}
	// #2619 review N2, cell C2. A candidate that will not install or activate on
	// a pi that boots fine is a RESULT — do-not-ship — but it is not a row
	// failure: no probe ran, nothing was witnessed. Carrying it here, the way
	// `blocked` is carried, is what lets every row stay honestly UNTESTED while
	// the run still refuses to ship. Copying the cause onto eleven rows instead
	// produced eleven FAILs with an empty evidence dir.
	if (options.candidateFailure) {
		return {
			verdict: "DO-NOT-SHIP",
			reason: `the candidate never activated: ${options.candidateFailure}`,
			caveats: [],
		};
	}
	const list = results ?? [];
	const failed = list.filter((r) => r.outcome === OUTCOME.FAIL);
	if (failed.length > 0) {
		return {
			verdict: "DO-NOT-SHIP",
			reason: `${failed.length} row(s) FAILED`,
			caveats: failed.map((r) => `${r.id}: ${r.detail}`),
		};
	}
	// #2663: the tool-smoke install row is the release gate's ground truth for
	// the installer registry. A registry-unreachable classification (the
	// smoke's own transient-network branch) means that lane is UNMEASURED —
	// its skips are not green — so the run refuses a ship verdict even where
	// other rows passed. A genuine install failure outranks it (above): a real
	// defect is a verdict, not an unmeasurable run.
	if (options.inconclusiveReason) {
		return {
			verdict: "INCONCLUSIVE",
			reason: options.inconclusiveReason,
			caveats: [],
		};
	}
	// #6239: a release run admits one form of the git-install rows, PASS. A row
	// that was SKIPPED (no --git-ref, no bun or pnpm on the host) or UNTESTED
	// witnessed no `git:` install of the candidate, and 4.6.2 published while
	// that install failed under Bun and pnpm. No row at all is the same absence.
	// A mode this file does not list is refused here too, never read as
	// working-tree.
	if (!RUN_MODES.includes(mode)) {
		return {
			verdict: "INCONCLUSIVE",
			reason: `unknown run mode ${JSON.stringify(mode)} (known: ${RUN_MODES.join(", ")})`,
			caveats: [],
		};
	}
	if (mode === "release") {
		const gitRows = list.filter((r) => GIT_INSTALL_ROW.test(r.id));
		const unwitnessed = gitRows.filter((r) => r.outcome !== OUTCOME.PASS);
		if (gitRows.length === 0 || unwitnessed.length > 0) {
			return {
				verdict: "INCONCLUSIVE",
				reason:
					gitRows.length === 0
						? "release run: no git-install row was reported, so no git: install of the candidate was witnessed"
						: `release run: ${unwitnessed.length} git-install row(s) did not PASS, so a git: install of the candidate was not witnessed`,
				caveats: unwitnessed.map((r) => `${r.id} ${formatOutcome(r)}`),
			};
		}
	}
	const caveats = list.filter(
		(r) => r.outcome === OUTCOME.UNTESTED || r.outcome === OUTCOME.SKIPPED,
	);
	// Nothing was witnessed. Not blocked (pi booted), not failed (nothing
	// contradicted the criteria) — and therefore not shippable either, because
	// "no row disagreed" is not evidence. SHIP-WITH-CAVEATS here would be the
	// worst of the four: a green-shaped word over an empty measurement
	// (#2619 review, decision b).
	const passed = list.filter((r) => r.outcome === OUTCOME.PASS);
	if (passed.length === 0) {
		return {
			verdict: "INCONCLUSIVE",
			reason: `no row was witnessed (${list.length} discovered, 0 PASS)`,
			caveats: caveats.map((r) => `${r.id} ${formatOutcome(r)}`),
		};
	}
	if (caveats.length > 0) {
		return {
			verdict: "SHIP-WITH-CAVEATS",
			reason: `${caveats.length} row(s) produced no witness`,
			caveats: caveats.map((r) => `${r.id} ${formatOutcome(r)}`),
		};
	}
	return {
		verdict: "SHIP",
		reason: "every discovered row PASSED with a witness",
		caveats: [],
	};
}

/**
 * Split `supply-host-provided-deps.mjs --install-args` output into argv
 * entries.
 *
 * NEWLINE-delimited, never whitespace-delimited. A peer range can legitimately
 * contain a space — an OR-form range such as `^0.84.1 || ^0.85.0`, which
 * pi-tui's peer was until #3805 — and the upstream script emits one entry per
 * line for exactly that reason.
 * A `/\s+/` split explodes such a range into three argv entries and hands
 * `npm install` the tokens `||` and `^0.85.0` as package names. This runner
 * shipped that split for one commit; the OR-form range arrived from master in
 * the same merge, which is the "textually clean merge that recombines into a
 * bug" shape.
 *
 * @param {string} stdout
 * @returns {string[]}
 */
export function parseSupplyArgs(stdout) {
	return String(stdout ?? "")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
}

/**
 * Which of the two non-row failures a run hit, if either (#2619 review N3).
 *
 * The distinction is the one round 2 introduced and round 3 mechanises: BLOCKED
 * is about the HOST — a pi that cannot start a bare RPC session, probed BEFORE
 * anything is installed, so nothing about the candidate was measured. A
 * candidate that will not pack, install, or activate on a pi that boots fine is
 * a RESULT: do-not-ship. Living in `main()` as two `if`s, the distinction was
 * mutation-inert — re-classifying a candidate failure as BLOCKED left every
 * test green (MP-B).
 *
 * @param {{ bootProbeOk: boolean, bootProbeReason?: string, candidateError?: string, candidateRpcReason?: string }} observed
 * @returns {{ blocked: boolean, blockedReason: string, candidateFailure: string }}
 */
export function classifyRunFailure(observed) {
	const none = { blocked: false, blockedReason: "", candidateFailure: "" };
	if (!observed?.bootProbeOk) {
		return {
			blocked: true,
			blockedReason: `pi could not boot without the candidate: ${
				observed?.bootProbeReason || "no reason recorded"
			}`,
			candidateFailure: "",
		};
	}
	if (observed.candidateError) {
		return {
			...none,
			candidateFailure: `candidate could not be installed or activated: ${observed.candidateError}`,
		};
	}
	if (observed.candidateRpcReason) {
		return {
			...none,
			candidateFailure: `pi booted bare but not with the candidate installed: ${observed.candidateRpcReason}`,
		};
	}
	return none;
}

/**
 * The skills row's verdict, as a pure function of the `get_commands` response
 * (#2619 review N3).
 *
 * Three independent conditions, each of which has been the whole defect at some
 * point:
 *   - at least four skills registered at all (#2587's headline);
 *   - every one resolved INSIDE the installed package (a foreign tree adopted
 *     from a parent directory would otherwise read as success);
 *   - NONE registered by `extension:index` — pi-lens's own
 *     `resources_discover` handler (#205). #1416: that handler used to
 *     contribute the whole `<packageRoot>/skills` directory, which pi merged
 *     raw and thereby undid the settings package filters
 *     (`packages[].skills`). The `pi.skills` manifest is the only registrar
 *     now; `extension:index` reappearing means the handler (or another raw
 *     contributor) came back.
 *
 * Lived inline in the probe, so deleting the third condition — the F2 fix
 * itself — left every test green (MP-D).
 *
 * @param {ReadonlyArray<{ source?: string, name?: string, sourceInfo?: { path?: string, source?: string } }>} commands
 * @param {string} installedPkgDir
 */
export function classifySkillsRegistration(commands, installedPkgDir) {
	const skills = (commands ?? []).filter((c) => c.source === "skill");
	const inPackage = skills.filter((c) =>
		String(c.sourceInfo?.path ?? "").startsWith(String(installedPkgDir ?? "")),
	);
	const viaHandler = skills.filter(
		(c) => c.sourceInfo?.source === EXTENSION_HANDLER_REGISTRAR,
	);
	const registrars = [
		...new Set(skills.map((c) => String(c.sourceInfo?.source ?? "(none)"))),
	];
	const shows =
		`${skills.length} skill command(s): ` +
		`${skills.map((c) => c.name).join(", ") || "(none)"}; ` +
		`${inPackage.length} resolved inside the installed package; ` +
		`registrar(s): ${registrars.join(", ") || "(none)"} ` +
		`(${viaHandler.length} via ${EXTENSION_HANDLER_REGISTRAR}, must be 0)`;
	const ok =
		skills.length >= MIN_SHIPPED_SKILLS &&
		inPackage.length === skills.length &&
		viaHandler.length === 0;
	return { status: ok ? "pass" : "fail", detail: shows, shows };
}

/**
 * What to do with one baseline row before any probe runs (#2619 review N2).
 *
 * Pure because the three non-probe paths are exactly where round 2 went wrong:
 * a candidate failure used to be copied onto every row as a FAIL, producing
 * eleven FAILed rows and an EMPTY evidence dir. Living as `else if`s inside
 * `main()`, that was mutation-inert.
 *
 * `attempted` is what the coverage triple's `rows` counts — rows this run
 * actually DROVE a probe for. All three non-probe paths set it false.
 *
 * @param {{ hasProbe: boolean, blocked?: boolean, blockedReason?: string, candidateFailure?: string }} run
 * @returns {{ attempted: boolean, probe?: { status: string, detail?: string } }}
 */
export function rowProbeRequest(run) {
	if (!run?.hasProbe) {
		return { attempted: false, probe: { status: "unimplemented" } };
	}
	if (run.blocked) {
		return {
			attempted: false,
			probe: { status: "blocked", detail: run.blockedReason },
		};
	}
	if (run.candidateFailure) {
		return {
			attempted: false,
			probe: { status: "candidate-failure", detail: run.candidateFailure },
		};
	}
	return { attempted: true };
}

/**
 * The server the `global-config-location` row disables from the agent-dir
 * global file (#3446 F1). The fixture project never names it, so only the
 * global tier can supply the setting.
 */
export const GLOBAL_CONFIG_LOCATION_SERVER = "typescript";

/**
 * The structured view a tool appends to its text: the last fenced JSON block.
 * `undefined` when there is none or it does not parse, so a caller reads a
 * missing view as a FAIL, never as an empty pass.
 *
 * @param {string} text
 * @returns {any}
 */
function parseFencedView(text) {
	const fences = [...String(text).matchAll(/```json\n([\s\S]*?)\n```/g)];
	try {
		return fences.length > 0 ? JSON.parse(fences.at(-1)[1]) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Judge the `global-config-location` row from a `pilens_effective_config`
 * answer for `a.ts` (#3446 F1). Reading the file is not enough: the row passes
 * only when the global tier decided at least one leaf AND the file's setting
 * decided the server it names. The view is the fenced JSON the tool appends to
 * its text.
 *
 * @param {string} text
 * @param {string} agentConfigPath
 * @returns {{ status: "pass" | "fail", shows: string }}
 */
export function classifyGlobalConfigLocation(text, agentConfigPath) {
	const view = parseFencedView(text);
	if (!view || typeof view !== "object") {
		return {
			status: "fail",
			shows: "no structured effective-config view in the answer",
		};
	}
	const globalLeaves = Number(view.provenanceCounts?.global ?? 0);
	const server = (view.file?.servers ?? []).find(
		(candidate) => candidate?.id === GLOBAL_CONFIG_LOCATION_SERVER,
	);
	// Decided BY the agent-dir file is the proof its value applied: that path is
	// only ever the global tier, so the tier needs no separate check.
	const decided = server?.decidedBy;
	if (globalLeaves >= 1 && decided?.file === agentConfigPath) {
		return {
			status: "pass",
			shows: `global tier decided ${globalLeaves} leaf/leaves; ${GLOBAL_CONFIG_LOCATION_SERVER} disabled by ${agentConfigPath} (${decided.key})`,
		};
	}
	const serverState = server
		? `${server.selected ? "selected" : "not selected"}, reason ${server.reason}, decided by ${decided ? `${decided.tier} ${decided.file ?? "(no file)"}` : "nothing"}`
		: "absent from the file view";
	return {
		status: "fail",
		shows: `global value not applied: provenanceCounts.global=${globalLeaves}; ${GLOBAL_CONFIG_LOCATION_SERVER} ${serverState}`,
	};
}

/**
 * What the `languages-config-applied` row configures (#195): a `python` entry
 * that names the `python` language server, and the extensionless file only its
 * first line places. The server is the domain the shipped change applies to a
 * first-line file (linters and autofix do not yet), and it is observable: an
 * extensionless file has no extension for any server to match, so the named
 * server is selected only through the entry.
 */
export const LANGUAGES_ROW_LANGUAGE = "python";
export const LANGUAGES_ROW_FILE = "bin/deploy";
export const LANGUAGES_ROW_SERVER = "python";

/**
 * Judge the `languages-config-applied` row from a `pilens_effective_config`
 * answer for the shebang file (#195). `file.language` is the extension-based
 * registry answer and is absent for an extensionless script, so the placement
 * is read from `file.languagePolicy`: the entry's key is the language, `via`
 * and `languageSource` say it was placed by the first line and not by a `files`
 * pattern or a name, `domains` holds the project's choice, `decidedBy` names
 * the file that supplied it, and the named server is the one `servers[]`
 * selects for the file.
 *
 * @param {string} text
 * @param {string} projectConfigPath
 * @returns {{ status: "pass" | "fail", shows: string }}
 */
export function classifyLanguagesConfig(text, projectConfigPath) {
	const view = parseFencedView(text);
	if (!view || typeof view !== "object") {
		return {
			status: "fail",
			shows: "no structured effective-config view in the answer",
		};
	}
	const policy = view.file?.languagePolicy;
	if (!policy) {
		return {
			status: "fail",
			shows: `no languages entry applied to ${LANGUAGES_ROW_FILE} (file.languagePolicy absent)`,
		};
	}
	const chosen = policy.domains?.lsp?.server;
	const server = (view.file?.servers ?? []).find(
		(candidate) => candidate?.id === LANGUAGES_ROW_SERVER,
	);
	const placedByShebang =
		policy.key === LANGUAGES_ROW_LANGUAGE &&
		policy.via === "language" &&
		policy.languageSource === "shebang";
	const choiceApplied =
		chosen === LANGUAGES_ROW_SERVER &&
		server?.selected === true &&
		server?.reason === "configured-for-language";
	const fromProject =
		policy.decidedBy?.tier === "project" &&
		policy.decidedBy?.file === projectConfigPath;
	const shows =
		`entry ${policy.key} via ${policy.via} (source ${policy.languageSource ?? "none"}); ` +
		`lsp.server ${chosen ?? "(none)"}; ${LANGUAGES_ROW_SERVER} ${server ? `${server.selected ? "selected" : "not selected"}, reason ${server.reason}` : "absent from the file view"}; ` +
		`decided by ${policy.decidedBy?.tier ?? "nothing"} ${policy.decidedBy?.file ?? "(no file)"}`;
	return placedByShebang && choiceApplied && fromProject
		? { status: "pass", shows }
		: {
				status: "fail",
				shows: `languages entry not applied as configured: ${shows}`,
			};
}

/**
 * The `install-selftest` row's verdict, as a pure function of the packaged
 * selftest's exit code and stdout (#2619 review N6).
 *
 * Extracted so the empty-stdout cell is reachable in a test: a selftest that
 * exits 0 having printed nothing satisfies "no `[FAIL]` line" vacuously. This
 * function keeps that reading — the process DID succeed — and
 * `finalizeRowOutcome` is the single place that refuses to call an empty
 * witness a pass, rather than two overlapping guards for one property.
 *
 * @param {number} code
 * @param {string} stdout
 */
export function classifySelftestOutput(code, stdout) {
	const lines = String(stdout ?? "").split(/\r?\n/);
	const failLines = lines.filter((line) => line.includes("[FAIL]"));
	const summary = lines.find((line) => line.startsWith("selftest:")) ?? "";
	const shows = `exit ${code}; ${failLines.length} [FAIL] line(s); ${summary}`;
	return {
		status: code === 0 && failLines.length === 0 ? "pass" : "fail",
		detail: shows,
		shows,
	};
}

/**
 * The tool-smoke install lane's report → the row's probe verdict (#2663).
 *
 *   - any genuine install failure (the smoke's red row, #2661) → `"fail"`:
 *     the row FAILs and the run is do-not-ship (exit 1);
 *   - no genuine failure but at least one registry-unreachable tool →
 *     `"unreachable"` with `networkBlocked: true`: the lane is UNMEASURED, so
 *     the run refuses a ship verdict (INCONCLUSIVE, exit 3) instead of
 *     reading the skips as green;
 *   - otherwise → `"pass"`: every entry resolved, with the legitimately
 *     unavailable ones (toolchain absent, declined) named in the detail.
 *
 * The classification itself is never re-derived here — the row/skip verdict
 * per tool is the smoke's `classifyInstallOutcome` (#2661), consumed through
 * the lane's JSON; this function only maps that verdict onto the release
 * gate's outcomes.
 *
 * A lane that produced no parseable report — crashed, missing dist build,
 * timed out — is `"error"`: the check did not run, and a release gate whose
 * check did not run is not a pass. `toolCount === 0` is the same refusal: a
 * lane that enumerated no npm/pip entries witnessed nothing.
 *
 * @param {{ lane?: string, toolCount?: number, installed?: number, ok?: boolean, results?: Array<{ toolId: string, state: string, detail?: string, networkUnreachable?: boolean }> } | null} report
 * @param {{ exitCode?: number, stderrTail?: string, timedOut?: boolean, stdout?: string }} [context]
 */
export function classifyToolSmokeInstallReport(report, context = {}) {
	const stderrTail = String(context.stderrTail ?? "")
		.trim()
		.split(/\r?\n/)
		.filter((l) => l.trim().length > 0)
		.slice(-1)[0];
	const witnessContent = report
		? JSON.stringify(report)
		: String(context.stdout ?? "");
	if (!report) {
		const why = context.timedOut
			? "the install lane timed out"
			: `the install lane produced no parseable result${
					context.exitCode ? ` (exit ${context.exitCode})` : ""
				}`;
		return {
			status: "error",
			detail: `${why}${stderrTail ? `: ${stderrTail}` : ""}`,
			shows: why,
			networkBlocked: false,
			witnessContent,
		};
	}
	if (!Number.isInteger(report.toolCount) || report.toolCount <= 0) {
		return {
			status: "error",
			detail: "the install lane enumerated no npm/pip registry entries",
			shows: "install lane enumerated no npm/pip registry entries",
			networkBlocked: false,
			witnessContent,
		};
	}
	const results = report.results ?? [];
	const failures = results.filter((r) => r?.state === "fail");
	if (failures.length > 0) {
		const shows = `${failures.length} genuine install failure(s): ${failures
			.map((f) => f.detail || f.toolId)
			.join("; ")}`;
		return {
			status: "fail",
			detail: shows,
			shows,
			networkBlocked: false,
			witnessContent,
		};
	}
	const network = results.filter((r) => r?.networkUnreachable);
	if (network.length > 0) {
		const shows =
			`registry unreachable for ${network.length} npm/pip ` +
			`${network.length === 1 ? "entry" : "entries"} ` +
			`(${network.map((r) => r.toolId).join(", ")}); install ground truth unmeasured`;
		return {
			status: "unreachable",
			detail: shows,
			shows,
			networkBlocked: true,
			witnessContent,
		};
	}
	const skips = results.filter((r) => r?.state === "skip");
	const shows =
		`${report.installed}/${report.toolCount} npm/pip registry entries resolved` +
		(skips.length > 0
			? `; ${skips.length} legitimately unavailable (${skips
					.map((s) => s.toolId)
					.join(", ")})`
			: "");
	return {
		status: "pass",
		detail: shows,
		shows,
		networkBlocked: false,
		witnessContent,
	};
}

/**
 * A SKIPPED row refuses the run's ship verdict only when the lane it names
 * was UNMEASURED (#2663) — not merely because the row was unreachable.
 *
 * The two are different states and were conflated: `main()` used to read any
 * `"unreachable"` probe as the registry lane's network-blocked verdict, so
 * `git-install-loads` without `--git-ref` turned every working-tree run
 * INCONCLUSIVE, against this runner's own documented contract that such a run
 * is the expected exit 2 (`docs/release-qa-baseline.md`, "Outcomes"; the skill
 * says the same). #2940's publish-toolchain row is the second reachability
 * skip, which is what made the conflation worth naming rather than living on
 * as one `if` inside `main()`.
 *
 * @param {{ status?: string, unmeasured?: boolean } | null | undefined} probe
 */
export function isUnmeasured(probe) {
	return probe?.status === "unreachable" && probe?.unmeasured === true;
}

/** Return the rows whose registry-dependent probe could not run. */
export function unmeasuredRowIds(results) {
	return (results ?? [])
		.filter((row) => row.unmeasured === true || isUnmeasured(row))
		.map((row) => row.id);
}

/**
 * The publish job's toolchain → the release-QA row's verdict (#2940).
 *
 * Two things have to hold, in this order, and the FIRST is the one the
 * v4.1.6 release found the hard way: the npm that answers the pinned
 * invocation must BE the pin (a bare `npm`, a dropped `-y`, or an npx that
 * fell back to the runner's bundled 10.x all answer something else), and the
 * dry-run publish through it must exit 0.
 *
 * @param {{ pin?: string, reportedVersion?: string, dryRunExitCode?: number, dryRunTail?: string }} observed
 */
export function classifyPublishToolchain(observed) {
	const pin = String(observed?.pin ?? "").trim();
	if (!pin) {
		const shows =
			"package.json carries no `packageManager` npm pin, so the publish " +
			"job's toolchain is undefined";
		return { status: "error", detail: shows, shows };
	}
	const reported = String(observed?.reportedVersion ?? "").trim();
	if (reported !== pin) {
		const shows =
			`the pinned invocation answered npm ${reported || "(nothing)"}, ` +
			`expected the pin ${pin} — this is the 9183f39c6 shape: publish ran ` +
			"a different npm than the one the workflow pins";
		return { status: "fail", detail: shows, shows };
	}
	const exitCode = observed?.dryRunExitCode;
	const lines = String(observed?.dryRunTail ?? "")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	if (exitCode !== 0) {
		const conflict = lines.find((line) =>
			/EPUBLISHCONFLICT|cannot publish over the previously published versions/i.test(
				line,
			),
		);
		if (conflict) {
			const shows =
				`npm ${pin} publish --dry-run reached the registry and packed the tarball; ` +
				`the version is already published (${conflict})`;
			return { status: "pass", detail: shows, shows };
		}
		const cause =
			lines
				.filter(
					(line) =>
						/^npm (?:error|ERR!)/i.test(line) &&
						!/complete log can be found/i.test(line),
				)
				.slice(-1)[0] ?? lines.slice(-3).join(" | ");
		const shows =
			`npm ${pin} publish --dry-run exited ${exitCode ?? "(no exit code)"}` +
			`${cause ? `: ${cause}` : ""}`;
		return { status: "fail", detail: shows, shows };
	}
	const shows = `npx -y "npm@${pin}" reported ${pin} and its publish --dry-run exited 0`;
	return { status: "pass", detail: shows, shows };
}

/**
 * Run `scripts/git-install-smoke.mjs`'s clone, install and probes for `pm`
 * against the exported candidate commit, and read its six outcomes, the last
 * being the run's own pi loading the clone. A host
 * without `pm` on PATH cannot measure the row: SKIPPED with that reason, never
 * PASS. Any other failed outcome is FAIL.
 *
 * `pnpm12` installs the pinned pnpm 12 itself (the smoke's `pmVersion`) and
 * judges the clone with `acceptMissingBuild`: an unbuilt clone passes only when
 * pi refuses it with the extension entry's message (#6210). That pnpm not
 * installing (no registry) is SKIPPED, like a missing `pm`.
 *
 * @param {"bun" | "pnpm" | "pnpm12"} pm
 * @param {{ exportedCommit?: string, scratchRoot: string, piBin?: string }} ctx
 * @param {{ collect?: typeof collectFacts, repo?: string }} [deps]
 */
export function runGitInstallPmProbe(
	pm,
	ctx,
	{ collect = collectFacts, repo = REPO_ROOT } = {},
) {
	if (!ctx.exportedCommit) {
		return {
			status: "unreachable",
			unmeasured: false,
			detail:
				"no candidate commit was exported (--from npm:…): a git install " +
				"clones a commit, so this row needs the checkout's HEAD",
		};
	}
	const work = path.join(ctx.scratchRoot, `git-install-${pm}`);
	fs.mkdirSync(work, { recursive: true });
	const smokePm = pm === "pnpm12" ? "pnpm" : pm;
	const facts = collect({
		pm: smokePm,
		repo,
		ref: ctx.exportedCommit,
		work,
		pi: ctx.piBin,
		...(pm === "pnpm12"
			? { pmVersion: PNPM_12_PIN, acceptMissingBuild: true }
			: {}),
	});
	const pmInstall = facts.pmInstall;
	if (pmInstall && (pmInstall.error || pmInstall.status !== 0)) {
		return {
			status: "unreachable",
			unmeasured: false,
			detail: `${smokePm} ${PNPM_12_PIN} could not be installed, so the ${pm} git install was not measured`,
		};
	}
	if (facts.install?.error?.code === "ENOENT") {
		return {
			status: "unreachable",
			unmeasured: false,
			detail: `${pm} is not on PATH, so the ${pm} git install was not measured`,
		};
	}
	const results = judge(smokePm, facts);
	const shows = results
		.map((r) => `[${r.ok ? "PASS" : "FAIL"}] ${r.name}: ${r.detail}`)
		.join("; ");
	return {
		status: results.every((r) => r.ok) ? "pass" : "fail",
		detail: shows,
		shows,
		witness: {
			ext: "txt",
			content: `${facts.install?.stdout ?? ""}${facts.install?.stderr ?? ""}\n${shows}\n`,
		},
	};
}

/**
 * Drive the publish job's toolchain path over the exported candidate (#2940).
 *
 * Runs only in the scratch EXPORT: a dry-run publish fires this package's own
 * `prepack`/`prepare`, so it may never run in the live checkout — the same
 * reason `exportHeadForPack` exists.
 *
 * @param {{ exportRoot: string, exportedCommit?: string, env: NodeJS.ProcessEnv }} ctx
 */
export function runPublishToolchainProbe(ctx) {
	if (!ctx.exportedCommit) {
		return {
			status: "unreachable",
			unmeasured: false,
			detail:
				"no candidate tree was exported (--from npm:…): a dry-run publish " +
				"runs this package's prepack/prepare, so it is driven only against " +
				"the scratch export, never the live checkout",
		};
	}
	let pin = "";
	try {
		const manifest = JSON.parse(
			fs.readFileSync(path.join(ctx.exportRoot, "package.json"), "utf8"),
		);
		// The workflow's own derivation, character for character:
		// `packageManager.replace(/^npm@/, '')`.
		pin = String(manifest.packageManager ?? "").replace(/^npm@/, "");
	} catch (err) {
		return {
			status: "error",
			detail: `could not read the export's package.json: ${err?.message || err}`,
		};
	}
	let reportedVersion = "";
	try {
		reportedVersion = pinnedNpm(pin, ["--version"], ctx.exportRoot, ctx.env);
	} catch (err) {
		const detail = `the pinned invocation did not run: ${(err?.stderr || err?.message || err).toString().slice(0, 300)}`;
		return { status: "unreachable", unmeasured: true, detail, shows: detail };
	}
	let dryRunOutput = "";
	let dryRunExitCode = 0;
	try {
		dryRunOutput = pinnedNpm(
			pin,
			["publish", "--dry-run"],
			ctx.exportRoot,
			ctx.env,
		);
	} catch (err) {
		dryRunOutput = `${err?.stdout ?? ""}${err?.stderr ?? ""}`;
		dryRunExitCode = typeof err?.status === "number" ? err.status : 1;
	}
	const classified = classifyPublishToolchain({
		pin,
		reportedVersion,
		dryRunExitCode,
		dryRunTail: dryRunOutput,
	});
	return {
		...classified,
		witness: {
			ext: "txt",
			content:
				`$ npx -y "npm@${pin}" --version\n${reportedVersion}\n` +
				`$ npx -y "npm@${pin}" publish --dry-run (exit ${dryRunExitCode})\n${dryRunOutput}`,
		},
	};
}

/**
 * pi's first release with the built-in `codemode` tool: the earliest pi on
 * which the codemode row can run. It is not pi-lens's supported pi range; the
 * devDependency pins pi-coding-agent at `^1.5.0`.
 */
const CODEMODE_MIN_PI_VERSION = Object.freeze([0, 99, 0]);

/** The text pi-lens's read guard puts on an edit of a file the agent never read. */
const READ_GUARD_EDIT_NEEDLE = "Edit without read";

/** How `runCodemodeNestedProbe` names a turn_end check in a provider request. */
const TURN_END_CHECK_NEEDLE = "[pi-lens automated check";

/**
 * The first `x.y.z` in a `pi --version` line, as numbers, or null.
 *
 * @param {string} text
 * @returns {[number, number, number] | null}
 */
export function parsePiVersion(text) {
	const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? ""));
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/**
 * Is the `codemode-nested-guard` row reachable on this pi? Decided BEFORE the
 * run (hard rule 2): a pi older than 0.99.0 has no codemode tool, and a pi
 * whose pi-ai the scripted provider cannot be pointed at (a compiled binary
 * carries no node_modules) cannot be given a scripted turn. Either way the row
 * is SKIPPED with the reason, never a PASS that measured nothing.
 *
 * @param {{ piVersionText?: string, piAiIndex?: string | null }} plan
 * @returns {{ reachable: boolean, reason: string }}
 */
export function planCodemodeRow(plan) {
	const version = parsePiVersion(plan?.piVersionText ?? "");
	if (!version) {
		return {
			reachable: false,
			reason: `could not read a pi version from ${JSON.stringify(plan?.piVersionText ?? "")}`,
		};
	}
	const [major, minor, patch] = version;
	const [minMajor, minMinor, minPatch] = CODEMODE_MIN_PI_VERSION;
	const old =
		major !== minMajor
			? major < minMajor
			: minor !== minMinor
				? minor < minMinor
				: patch < minPatch;
	if (old) {
		return {
			reachable: false,
			reason: `pi ${version.join(".")} has no built-in codemode tool (added in ${CODEMODE_MIN_PI_VERSION.join(".")})`,
		};
	}
	if (!plan?.piAiIndex) {
		return {
			reachable: false,
			reason:
				"the pi binary's own pi-ai could not be located (a compiled pi carries no node_modules), so the scripted provider cannot be loaded into it",
		};
	}
	return { reachable: true, reason: "" };
}

/**
 * The pi-ai entry that belongs to the pi binary under test, or null.
 *
 * Walks up from the REAL path of the binary to the `pi-coding-agent` package
 * and takes its nested `pi-ai`, else the hoisted sibling -- the two layouts
 * npm produces. Never this repo's own devDependency: a scripted provider built
 * on a different pi-ai than the host's would witness the wrong host.
 *
 * @param {string} piBin
 * @param {NodeJS.ProcessEnv} env
 * @returns {string | null}
 */
export function locatePiAiIndex(piBin, env = process.env) {
	let bin = piBin;
	if (!path.isAbsolute(bin) && !/[\\/]/.test(bin)) {
		const dirs = String(env.PATH ?? env.Path ?? "")
			.split(path.delimiter)
			.filter(Boolean);
		const exts =
			process.platform === "win32" ? ["", ".cmd", ".exe", ".ps1"] : [""];
		bin =
			dirs
				.flatMap((dir) => exts.map((ext) => path.join(dir, `${piBin}${ext}`)))
				.find((candidate) => fs.existsSync(candidate)) ?? "";
	}
	if (!bin) return null;
	let dir;
	try {
		dir = path.dirname(fs.realpathSync(bin));
	} catch {
		return null;
	}
	for (;;) {
		const manifest = path.join(dir, "package.json");
		if (fs.existsSync(manifest)) {
			try {
				if (
					JSON.parse(fs.readFileSync(manifest, "utf8")).name ===
					"@earendil-works/pi-coding-agent"
				) {
					return (
						[
							path.join(dir, "node_modules", "@earendil-works", "pi-ai"),
							path.join(dir, "..", "pi-ai"),
						]
							.map((pkg) => path.join(pkg, "dist", "index.js"))
							.find((candidate) => fs.existsSync(candidate)) ?? null
					);
				}
			} catch {}
		}
		const parent = path.dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

/**
 * The scripted provider's turns for the `codemode-nested-guard` row. ONE
 * codemode call does three things through `tools.*`:
 *   1. `edit` of `c.ts`, which the script never read: read-guard must block it;
 *   2. `read` then `edit` of `b.ts`, adding a `debugger;` statement: the
 *      licensed edit must go through and dispatch must flag it;
 *   3. a nested `bash` that waits for that dispatch to finish
 *      (`pollScriptPath`). Dispatch racing turn_end's bounded wait is its own
 *      seam (#3796); this row asks whether a nested edit reaches turn_end, not
 *      whether a loaded box is fast, and the wait is itself capped and
 *      witnessed, so an expired wait reads UNTESTED.
 * Turn 1 is a top-level `bash` that waits for the turn_end pipeline to finish:
 * pi does not hold the next request for it, so the check rides a LATER
 * request, and turn 2 (plain text) is the request that must carry it.
 *
 * @param {{ pollScriptPath: string, latencyLogPath: string, capMs: number }} plan
 */
export function buildCodemodeScenario(plan) {
	const waitCommand = (file) =>
		JSON.stringify(
			`node ${JSON.stringify(plan.pollScriptPath)} ${JSON.stringify(plan.latencyLogPath)} ${file} ${plan.capMs}`,
		);
	const code = [
		"const waitFor = async (file) => {",
		"  const out = await tools.bash({ command: file === 'd.ts' ? " +
			waitCommand("d.ts") +
			" : " +
			waitCommand("b.ts") +
			" });",
		"  text(typeof out === 'string' ? out : JSON.stringify(out));",
		"};",
		// Warm-up: pi-lens's first dispatch in a fresh session pays cold-start
		// costs that can exceed tool_result's bounded wait on a loaded box.
		"await tools.read({ path: 'd.ts' });",
		"await tools.edit({ path: 'd.ts', edits: [{ oldText: 'export const d = 1;', newText: 'export const d = 2;' }] });",
		"await waitFor('d.ts');",
		"try {",
		"  await tools.edit({ path: 'c.ts', edits: [{ oldText: 'export const c = 1;', newText: 'export const c = 2;' }] });",
		"  text('NESTED_EDIT_APPLIED');",
		"} catch (err) { text('NESTED_EDIT_REJECTED ' + String((err && err.message) || err)); }",
		"await tools.read({ path: 'b.ts' });",
		"await tools.edit({ path: 'b.ts', edits: [{ oldText: 'export const b = 1;', newText: 'export const b = 2;\\ndebugger;' }] });",
		"await waitFor('b.ts');",
	].join("\n");
	return [
		[
			{
				type: "toolCall",
				id: "c1",
				name: "codemode",
				arguments: { code },
			},
		],
		[
			{
				type: "toolCall",
				id: "t1",
				name: "bash",
				arguments: {
					command: `node ${JSON.stringify(plan.pollScriptPath)} ${JSON.stringify(plan.latencyLogPath)} turn_end ${plan.capMs}`,
				},
			},
		],
		[{ type: "text", text: "done" }],
	];
}

/**
 * The script the row's `bash` calls run: poll the pi-lens latency log until a
 * dispatch for the file named by `key` completed (`b.ts`), or until a turn_end
 * pipeline finished (`turn_end`), or the cap expires. Prints exactly one of
 * `POLL_COMPLETE <key>` / `POLL_EXPIRED <key>`.
 */
export const CODEMODE_POLL_SCRIPT = `import fs from "node:fs";
const [log, key, capMs] = process.argv.slice(2);
const deadline = Date.now() + Number(capMs);
const matches = (row) =>
	key === "turn_end"
		? row.type === "tool_result" && row.toolName === "turn_end"
		: row.result === "dispatch_complete" && String(row.filePath ?? "").endsWith(key);
const complete = () => {
	let text = "";
	try { text = fs.readFileSync(log, "utf8"); } catch { return false; }
	return text.split("\\n").some((line) => {
		try { return matches(JSON.parse(line)); } catch { return false; }
	});
};
while (!complete()) {
	if (Date.now() > deadline) { console.log("POLL_EXPIRED " + key); process.exit(0); }
	await new Promise((resolve) => setTimeout(resolve, 250));
}
console.log("POLL_COMPLETE " + key);
`;

/**
 * The `codemode-nested-guard` row's verdict, from what a real pi did.
 *
 * `nested` is every `tool_execution_end` carrying a `parentToolCallId` (pi's
 * own marker of a call a script made) and `topLevel` the rest; `providerRows`
 * are the scripted provider's per-request observations; `files` are read back
 * from disk.
 * Four conditions, each the whole defect at some point:
 *   - the nested edit-without-read was BLOCKED by read-guard AND `c.ts` on
 *     disk is untouched (a block message over a written file is not a block);
 *   - the licensed nested read-then-edit of `b.ts` went through (a guard that
 *     blocks everything would pass the first condition alone);
 *   - both waits (the nested edit's dispatch, then the turn_end pipeline)
 *     reached a terminal state (an expired wait measured nothing about
 *     turn_end: UNTESTED, never PASS);
 *   - a later provider request carries the turn_end check naming `b.ts`'s
 *     `debugger` blocker.
 *
 * @param {{
 *   nested?: Array<{ id?: string, toolName?: string, isError?: boolean, text?: string }>,
 *   topLevel?: Array<{ id?: string, toolName?: string, isError?: boolean, text?: string }>,
 *   providerRows?: Array<{ turn?: number, userMessages?: string[] }>,
 *   files?: { b?: string, c?: string },
 * }} observed
 */
export function classifyCodemodeNested(observed) {
	const nested = observed?.nested ?? [];
	const done = (status, detail) => ({ status, detail, shows: detail });
	if (nested.length === 0) {
		return done(
			"fail",
			"no nested tool call was observed (no tool_execution_end with a parentToolCallId): the codemode tool did not run",
		);
	}
	const edits = nested.filter((call) => call.toolName === "edit");
	const blocked = edits.find(
		(call) =>
			call.isError === true &&
			call.text?.includes(READ_GUARD_EDIT_NEEDLE) &&
			call.text.includes("c.ts"),
	);
	const cUntouched = String(observed?.files?.c ?? "").includes(
		"export const c = 1;",
	);
	if (!blocked || !cUntouched) {
		return done(
			"fail",
			blocked
				? `read-guard's block text came back but c.ts on disk changed: ${JSON.stringify(observed?.files?.c ?? null)}`
				: `no nested edit was blocked with "${READ_GUARD_EDIT_NEEDLE}" (${edits.length} nested edit(s): ${edits.map((call) => `${call.id} isError=${call.isError}`).join(", ") || "none"}); c.ts reads ${JSON.stringify(observed?.files?.c ?? null)}`,
		);
	}
	const licensed = edits.find(
		(call) => call.isError === false && call.text?.includes("b.ts"),
	);
	const bEdited = String(observed?.files?.b ?? "").includes("debugger;");
	if (!licensed || !bEdited) {
		return done(
			"fail",
			`the nested read-then-edit of b.ts did not go through (edit isError=${licensed?.isError ?? "absent"}, b.ts carries debugger;=${bEdited}): the guard blocked a licensed edit`,
		);
	}
	const waits = [...nested, ...(observed?.topLevel ?? [])]
		.filter((call) => call.toolName === "bash")
		.map((call) => call.text ?? "")
		.join("\n");
	if (
		waits.includes("POLL_EXPIRED") ||
		!waits.includes("POLL_COMPLETE b.ts") ||
		!waits.includes("POLL_COMPLETE turn_end")
	) {
		return {
			status: "expired",
			detail: `a wait inside the scenario did not reach a terminal state inside the cap (bash said ${JSON.stringify(waits.slice(0, 160))}), so turn_end was not measured`,
		};
	}
	const check = (observed?.providerRows ?? []).find((row) =>
		(row.userMessages ?? []).some(
			(text) =>
				text.includes(TURN_END_CHECK_NEEDLE) &&
				text.includes("b.ts") &&
				/debugger/i.test(text),
		),
	);
	if (!check) {
		const seen = (observed?.providerRows ?? [])
			.map(
				(row) =>
					`turn ${row.turn}: ${(row.userMessages ?? []).filter((text) => text.includes(TURN_END_CHECK_NEEDLE)).length} check message(s)`,
			)
			.join("; ");
		return done(
			"fail",
			`no provider request carried a turn_end check naming b.ts's debugger blocker after the nested edit (${seen || "no provider requests recorded"})`,
		);
	}
	const shows =
		`nested edit ${blocked.id} of unread c.ts blocked ("${READ_GUARD_EDIT_NEEDLE}", c.ts unchanged); ` +
		`nested read+edit ${licensed.id} of b.ts applied; ` +
		`turn_end check naming b.ts's debugger blocker reached provider request turn ${check.turn}`;
	return { status: "pass", detail: shows, shows };
}

/**
 * Split an RPC event stream's `tool_execution_end` events into the calls a
 * script made (pi marks them with `parentToolCallId`) and the top-level ones,
 * each reduced to the fields the classifier reads. The marker is the row's
 * whole notion of "nested": a stream where it moved would leave `nested`
 * empty and the row FAILED, never PASSED.
 *
 * @param {Array<Record<string, any>>} events
 */
export function summarizeToolEnds(events) {
	const ends = (events ?? [])
		.filter((event) => event?.type === "tool_execution_end")
		.map((event) => ({
			id: event.toolCallId,
			nested: typeof event.parentToolCallId === "string",
			toolName: event.toolName,
			isError: event.isError === true,
			text: (event.result?.content ?? [])
				.map((block) => block?.text ?? "")
				.join("\n"),
		}));
	return {
		nested: ends.filter((call) => call.nested),
		topLevel: ends.filter((call) => !call.nested),
	};
}

/**
 * Drive one scripted turn through a real `pi --mode rpc` and return its event
 * stream. Bounded: the wait for `agent_settled` has a cap, and expiry is
 * reported rather than read as a finished run.
 */
function driveCodemodeRpc({ piBin, cwd, env, providerPath, capMs }) {
	return new Promise((resolve) => {
		let child;
		try {
			child = spawn(
				piBin,
				[
					"--mode",
					"rpc",
					"--no-session",
					"--no-lsp",
					"--provider",
					"scripted",
					"--model",
					"harness",
					"-e",
					providerPath,
				],
				{ cwd, stdio: ["pipe", "pipe", "pipe"], env },
			);
		} catch (err) {
			resolve({ ok: false, reason: `spawn failed: ${err?.message || err}` });
			return;
		}
		const events = [];
		const stderr = [];
		let buf = "";
		let settled = false;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try {
				child.kill("SIGKILL");
			} catch {}
			resolve({ events, stderr: stderr.join(""), ...value });
		};
		const timer = setTimeout(
			() =>
				finish({
					ok: false,
					reason: `no agent_settled event within ${capMs}ms`,
				}),
			capMs,
		);
		child.stderr.on("data", (chunk) => stderr.push(chunk.toString()));
		child.stdout.on("data", (chunk) => {
			buf += chunk.toString();
			let i = buf.indexOf("\n");
			while (i >= 0) {
				const line = buf.slice(0, i).replace(/\r$/, "");
				buf = buf.slice(i + 1);
				i = buf.indexOf("\n");
				if (!line.trim()) continue;
				let message;
				try {
					message = JSON.parse(line);
				} catch {
					continue;
				}
				events.push(message);
				if (message.type === "agent_settled") finish({ ok: true });
			}
		});
		child.on("error", (err) =>
			finish({ ok: false, reason: `pi error: ${err?.message || err}` }),
		);
		child.on("exit", (code) =>
			finish({ ok: false, reason: `pi exited early (code ${code})` }),
		);
		// Extensions register asynchronously; prompt once they have had a moment.
		setTimeout(() => {
			try {
				child.stdin.write(
					`${JSON.stringify({ id: "qa", type: "prompt", message: "go" })}\n`,
				);
			} catch {}
		}, 3000);
	});
}

/**
 * Drive the `codemode-nested-guard` row against the installed candidate.
 *
 * Runs in a row-private HOME so enabling codemode (`defaultTools: +codemode`,
 * off by default in pi) touches no other row's session. The model is a
 * scripted provider, not a stub of pi: the tool pipeline under test is the
 * real pi's, and the provider only emits the tool call a model would.
 *
 * @param {any} ctx
 */
export async function runCodemodeNestedProbe(ctx) {
	const { display: piDisplay, versionText: piVersionText } = describePi(
		ctx.piBin,
		ctx.env,
	);
	const piAiIndex = locatePiAiIndex(ctx.piBin, ctx.env);
	const plan = planCodemodeRow({ piVersionText, piAiIndex });
	if (!plan.reachable) {
		return { status: "unreachable", unmeasured: false, detail: plan.reason };
	}
	const { home, env } = rowHomeEnv(ctx, "codemode", {
		REAL_PI_HARNESS_PI_AI_INDEX: piAiIndex,
	});
	const agentDir = path.join(home, ".pi", "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	const settingsPath = path.join(agentDir, "settings.json");
	fs.writeFileSync(
		settingsPath,
		JSON.stringify({ npmCommand: ["npm"], defaultTools: ["+codemode"] }),
	);
	const projectDir = path.join(ctx.scratchRoot, "codemode-proj");
	fs.mkdirSync(projectDir, { recursive: true });
	fs.writeFileSync(
		path.join(projectDir, "package.json"),
		'{ "name": "release-qa-codemode", "version": "1.0.0", "type": "module" }\n',
	);
	for (const name of ["b", "c", "d"]) {
		fs.writeFileSync(
			path.join(projectDir, `${name}.ts`),
			`export const ${name} = 1;\nexport function f_${name}(): number {\n\treturn ${name};\n}\n`,
		);
	}
	gitExecFileSync(["init", "-q"], { cwd: projectDir });
	gitExecFileSync(["config", "user.email", "t@t.t"], { cwd: projectDir });
	gitExecFileSync(["config", "user.name", "t"], { cwd: projectDir });
	gitExecFileSync(["add", "-A"], { cwd: projectDir });
	gitExecFileSync(["commit", "-qm", "init"], { cwd: projectDir });
	execFileSync(ctx.piBin, ["install", ctx.installedPkgDir], {
		cwd: projectDir,
		encoding: "utf8",
		env,
		timeout: 600_000,
	});
	const pollScriptPath = path.join(ctx.scratchRoot, "codemode-poll.mjs");
	fs.writeFileSync(pollScriptPath, CODEMODE_POLL_SCRIPT);
	const scriptPath = path.join(ctx.scratchRoot, "codemode-script.json");
	const providerLog = path.join(ctx.scratchRoot, "codemode-provider.jsonl");
	fs.writeFileSync(
		scriptPath,
		JSON.stringify(
			buildCodemodeScenario({
				pollScriptPath,
				latencyLogPath: path.join(env.PI_LENS_HOME, "latency.log"),
				capMs: ctx.pollCapMs,
			}),
		),
	);
	const run = await driveCodemodeRpc({
		piBin: ctx.piBin,
		cwd: projectDir,
		env: {
			...env,
			REAL_PI_HARNESS_SCRIPT: scriptPath,
			REAL_PI_HARNESS_PROVIDER_LOG: providerLog,
		},
		providerPath: path.join(
			REPO_ROOT,
			"tests",
			"fixtures",
			"real-harness",
			"scripted-provider.mjs",
		),
		// The scripted turn can legitimately wait the whole poll cap inside its
		// nested bash, then needs the next request and the settle.
		capMs: ctx.pollCapMs + 90_000,
	});
	const read = (file) => {
		try {
			return fs.readFileSync(file, "utf8");
		} catch {
			return null;
		}
	};
	const providerRows = String(read(providerLog) ?? "")
		.split(/\r?\n/)
		.flatMap((line) => {
			try {
				return line.trim() ? [JSON.parse(line)] : [];
			} catch {
				return [];
			}
		});
	const { nested, topLevel } = summarizeToolEnds(run.events);
	const files = {
		b: read(path.join(projectDir, "b.ts")),
		c: read(path.join(projectDir, "c.ts")),
	};
	const witness = {
		ext: "json",
		content: JSON.stringify(
			{
				pi: piDisplay,
				settings: read(settingsPath),
				runOk: run.ok,
				runReason: run.reason ?? null,
				nested,
				topLevel,
				providerRows: providerRows.map((row) => ({
					turn: row.turn,
					userMessages: row.userMessages,
				})),
				files,
			},
			null,
			2,
		),
	};
	if (!run.ok) {
		return {
			status: "expired",
			detail: `the scripted turn did not settle: ${run.reason}${run.stderr ? ` (stderr tail: ${run.stderr.slice(-200)})` : ""}`,
			witness,
		};
	}
	return {
		...classifyCodemodeNested({ nested, topLevel, providerRows, files }),
		witness,
	};
}

/**
 * Run the installed smoke boundary for the registry baseline row.
 * @param {{ exportRoot: string, installedPkgDir: string, projectDir: string, env: NodeJS.ProcessEnv }} ctx
 * @returns {{ status: string, detail: string, shows?: string, witness?: { ext: string, content: string } }}
 */
export function runToolSmokeInstallProbe(ctx) {
	if (!ctx.installedPkgDir) {
		return {
			status: "error",
			detail: "installer root is missing; installed registry was not measured",
		};
	}
	const script = path.join(ctx.exportRoot, "scripts", "smoke-tools.mjs");
	if (!fs.existsSync(script)) {
		return {
			status: "fail",
			detail: `smoke-tools.mjs is not in the export root (${script})`,
		};
	}
	let report = null;
	let context = {};
	const parseSmokeOutput = (stdout) => {
		try {
			return { report: JSON.parse(String(stdout ?? "").trim()) };
		} catch {
			return { context: { stdout } };
		}
	};
	try {
		const stdout = execFileSync(
			process.execPath,
			[
				script,
				"--install",
				"--install-registry",
				`--installer-root=${ctx.installedPkgDir}`,
			],
			{
				cwd: ctx.projectDir,
				encoding: "utf8",
				env: ctx.env,
				timeout: 900_000,
				maxBuffer: 10 * 1024 * 1024,
			},
		);
		({ report, context } = parseSmokeOutput(stdout));
	} catch (err) {
		({ report, context } = parseSmokeOutput(err?.stdout));
		context = {
			...context,
			exitCode: err?.status,
			stderrTail: err?.stderr,
			timedOut: Boolean(err?.killed),
		};
	}
	const classified = classifyToolSmokeInstallReport(report, context);
	return {
		status: classified.status,
		detail: classified.detail,
		shows: classified.shows,
		// The lane's registry-unreachable verdict is what refuses the ship
		// verdict (#2663) — carried explicitly so `main()` reads THIS state
		// rather than "any skipped row" (see isUnmeasured).
		unmeasured: classified.networkBlocked,
		witness: { ext: "json", content: classified.witnessContent },
	};
}

/**
 * Hard Rule 1, as code: a row is PASS only when an artifact SHOWS the pass
 * criterion (#2619 review, cells C7 and C7b).
 *
 * The ABSENCE check alone is unreachable — every shipped probe attaches a
 * witness object on its pass path, so `!witnessPath` never fires (#2619 review
 * N6). The reachable failure is an EMPTY one: `install-selftest` passes on
 * `exit 0` with no `[FAIL]` line, and writes the selftest's stdout as its
 * witness, so a packaged selftest that exits 0 having printed nothing would
 * PASS with a 0-byte evidence file and an empty excerpt — a green row showing
 * literally nothing. Both are downgraded here.
 *
 * `downgraded` is set so the caller can replace the probe's pass excerpt with
 * the reason: leaving `shows` as the (empty, or now-false) pass line would put
 * the claim back in the report the downgrade just removed.
 *
 * @param {{ outcome: string, detail: string }} classified
 * @param {string | undefined} witnessPath
 * @param {string | undefined} witnessContent
 */
export function finalizeRowOutcome(classified, witnessPath, witnessContent) {
	if (classified.outcome !== OUTCOME.PASS) return classified;
	const empty = String(witnessContent ?? "").trim() === "";
	if (!witnessPath || empty) {
		return {
			outcome: OUTCOME.UNTESTED,
			detail: witnessPath
				? "probe reported pass but its witness is empty " +
					`(${witnessPath} has no content to show)`
				: "probe reported pass but captured no witness",
			downgraded: true,
		};
	}
	return classified;
}

/**
 * What the report's "what the witness shows" column prints for one row.
 *
 * A downgraded row (C7/C7b) shows the DOWNGRADE REASON, never the probe's pass
 * excerpt: leaving the claim there would put back in the report exactly what
 * the downgrade removed — a row reading UNTESTED beside a line asserting it
 * passed.
 *
 * @param {{ detail: string, downgraded?: boolean }} classified
 * @param {string | undefined} probeShows
 */
export function rowReportShows(classified, probeShows) {
	if (classified.downgraded) return classified.detail;
	return probeShows ?? classified.detail;
}

/**
 * The refusal message for a dirty checkout, or null when it is clean.
 *
 * A `--from tree` run packs `git archive HEAD`, so an uncommitted edit would be
 * QA'd as its last commit and the report's "QA target" would name something the
 * operator is not looking at. That is a USAGE error (exit 4), not a candidate
 * failure: nothing about the release was measured, and reporting every row
 * FAILed for it would be the runner lying in the other direction.
 *
 * @param {string} porcelain  output of `git status --porcelain`
 * @returns {string | null}
 */
export function dirtyCheckoutRefusal(porcelain) {
	const dirty = String(porcelain ?? "").trim();
	if (dirty === "") return null;
	return (
		"the checkout is dirty, so `git archive HEAD` would pack something other " +
		"than what you are looking at. Commit first, or QA a published release " +
		`with --from npm:<spec>. Uncommitted:\n${dirty}`
	);
}

/**
 * Exit code per verdict.
 *
 * | code | verdict | meaning |
 * | --- | --- | --- |
 * | 0 | SHIP | every discovered row PASSED with a witness |
 * | 1 | DO-NOT-SHIP | a row FAILED, or the candidate would not install/activate |
 * | 2 | SHIP-WITH-CAVEATS | every witnessed row passed, some produced no witness |
 * | 3 | BLOCKED / INCONCLUSIVE | no verdict: pi did not boot, or nothing was witnessed |
 * | 4 | usage or self-check error | bad option, unparseable baseline, arithmetic mismatch |
 *
 * **2 is the EXPECTED verdict for a working-tree run**: the `git-install` row
 * is SKIPPED without `--git-ref`. A CI lane should treat 2 as a warning, and
 * 1/3/4 as failures. A `--mode release` run never ends in 2 for that reason: a
 * SKIPPED `git-install-*` row is exit 3 there (#6239).
 */
export function verdictExitCode(verdict) {
	switch (verdict) {
		case "SHIP":
			return 0;
		case "DO-NOT-SHIP":
			return 1;
		case "SHIP-WITH-CAVEATS":
			return 2;
		case "BLOCKED":
		case "INCONCLUSIVE":
			return 3;
		default:
			return 4;
	}
}

/**
 * The report. Each row line carries its witness PATH and the excerpt that SHOWS
 * the asserted result — a witness that merely exists is not a witness.
 */
export function renderReport({
	rows,
	results,
	coverage,
	verdict,
	context = {},
}) {
	const byId = new Map((results ?? []).map((r) => [r.id, r]));
	const lines = [];
	lines.push("# Release-QA report");
	lines.push("");
	for (const [key, value] of Object.entries(context)) {
		lines.push(`- **${key}**: ${value}`);
	}
	lines.push("");
	lines.push(`## Verdict: ${verdict.verdict}`);
	lines.push("");
	lines.push(verdict.reason);
	if (verdict.verdict === "BLOCKED") {
		lines.push("");
		lines.push(
			"No ship verdict is issued for a blocked run: pi itself did not boot, " +
				"so nothing about the candidate was measured.",
		);
	}
	if (
		verdict.verdict === "DO-NOT-SHIP" &&
		verdict.reason.startsWith("the candidate never activated")
	) {
		lines.push("");
		lines.push(
			"No row was driven: pi booted, the candidate did not. Every row is " +
				"UNTESTED, and the run refuses to ship on the activation failure " +
				"alone.",
		);
	}
	if (verdict.verdict === "INCONCLUSIVE") {
		lines.push("");
		lines.push(
			"No ship verdict is issued: pi booted, but not one row produced a " +
				"witness. An unwitnessed run is not a passing run.",
		);
	}
	for (const caveat of verdict.caveats) lines.push(`- ${caveat}`);
	lines.push("");
	lines.push("```");
	lines.push(renderCoverageLine(coverage));
	lines.push("```");
	lines.push("");
	lines.push(
		"Legend — `discovered`: rows in the baseline matrix. `rows`: of those, " +
			"the ones this run actually DROVE a probe for; a row the runner has no " +
			"probe for is not counted, and a BLOCKED run drives none, so `rows` " +
			"reads 0. A SKIPPED row IS counted: its probe ran and decided the row " +
			"unreachable. `untested`: rows that produced no witness. The four " +
			"outcomes partition `discovered`, not `rows`.",
	);
	lines.push("");
	lines.push("## Rows");
	lines.push("");
	lines.push(
		"| row id | modality | outcome | witness | what the witness shows |",
	);
	lines.push("| --- | --- | --- | --- | --- |");
	for (const row of rows ?? []) {
		const result = byId.get(row.id);
		const outcome = result ? formatOutcome(result) : "UNTESTED(not run)";
		const witness = result?.witnessPath ?? "—";
		const shows = (result?.shows ?? "—").replace(/\s*\|\s*/g, " / ");
		lines.push(
			`| ${row.id} | ${row.modality} | ${outcome} | ${witness} | ${shows} |`,
		);
	}
	lines.push("");
	return `${lines.join("\n")}\n`;
}

// ===========================================================================
// Driver — the impure half.
// ===========================================================================

const IS_WINDOWS = process.platform === "win32";
const NPM_BIN = IS_WINDOWS ? "npm.cmd" : "npm";
const NPX_BIN = IS_WINDOWS ? "npx.cmd" : "npx";
const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const DEFAULT_POLL_CAP_MS = 120_000;
const NPM_TIMEOUT_MS = 600_000;
const RPC_TIMEOUT_MS = 60_000;
/** The session-start warm's success record (`index.ts`), the row's positive witness (#4316). `tests/index-4316-lsp-warm-record.test.ts` asserts the extension logs exactly this. */
export const LSP_WARM_RESOLVED = "LSP warm resolved";
/** How long the RPC capture waits for the warm to report after `get_commands`. */
const WARM_LOG_WAIT_MS = 10_000;

export function parseArgs(argv) {
	const opts = {
		pi: "pi",
		from: "tree",
		baseline: path.join(REPO_ROOT, "docs", "release-qa-baseline.md"),
		out: process.cwd(),
		pollCapMs: DEFAULT_POLL_CAP_MS,
		gitRef: undefined,
		mode: "working-tree",
		keep: false,
		scratchRoot: undefined,
	};
	// Every value-taking option reads its value through `value()`, which
	// refuses a missing one. A trailing `--pi` used to leave `opts.pi`
	// undefined and the run then died deep in a spawn; a trailing
	// `--poll-cap-ms` produced `Number(undefined)` = NaN, and a NaN cap makes
	// `pollToTerminal` expire on its first check — turning a polled row
	// silently UNTESTED, which is precisely the "counted, not claimed"
	// property this runner exists to hold.
	const value = (i, flag) => {
		const raw = argv[i];
		if (raw === undefined) throw new Error(`${flag} requires a value`);
		return raw;
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--pi") opts.pi = value(++i, arg);
		else if (arg === "--from") opts.from = value(++i, arg);
		else if (arg === "--baseline") opts.baseline = value(++i, arg);
		else if (arg === "--out") opts.out = value(++i, arg);
		else if (arg === "--git-ref") opts.gitRef = value(++i, arg);
		else if (arg === "--mode") {
			const raw = value(++i, arg);
			if (!RUN_MODES.includes(raw)) {
				throw new Error(
					`--mode must be one of ${RUN_MODES.join(", ")}, got ${raw}`,
				);
			}
			opts.mode = raw;
		} else if (arg === "--poll-cap-ms") {
			const raw = value(++i, arg);
			const parsed = Number(raw);
			if (!Number.isFinite(parsed) || parsed <= 0) {
				throw new Error(`--poll-cap-ms must be a positive number, got ${raw}`);
			}
			opts.pollCapMs = parsed;
		} else if (arg === "--keep") opts.keep = true;
		else if (arg === "--scratch-root") opts.scratchRoot = value(++i, arg);
		else throw new Error(`unknown option: ${arg}`);
	}
	return opts;
}

function log(message) {
	console.log(`[release-qa] ${message}`);
}

/**
 * Parse npm's JSON pack listing even when a lifecycle script writes to stdout.
 * Npm's JSON document is the first parseable array with the pack-listing
 * shape; a lifecycle message such as `[setup-git-hooks] skipped ...` is not
 * JSON and must not determine the slice (#3877). Each candidate array is
 * bounded at a closing `]` rather than sliced to the end of stdout, so a
 * trailing lifecycle line after the JSON does not break the parse (#3887 F2).
 */
export function parseNpmPackJson(text) {
	for (
		let start = text.indexOf("[");
		start >= 0;
		start = text.indexOf("[", start + 1)
	) {
		for (
			let end = text.indexOf("]", start);
			end >= 0;
			end = text.indexOf("]", end + 1)
		) {
			try {
				const parsed = JSON.parse(text.slice(start, end + 1));
				const listing = parsed?.[0];
				if (
					Array.isArray(parsed) &&
					listing &&
					typeof listing === "object" &&
					typeof listing.filename === "string" &&
					Array.isArray(listing.files)
				) {
					return listing;
				}
			} catch {
				// Try a later `]`, then the next `[` in lifecycle output.
			}
		}
	}
	// Keep a bounded stdout head: a DO-NOT-SHIP pack parse is diagnosed from
	// the message alone, and the old parser at least named the bytes it saw.
	const head = text.slice(0, 200).replace(/\s+/g, " ").trim();
	throw new Error(
		`npm pack --json printed no JSON pack listing; stdout head: ` +
			JSON.stringify(text.length > 200 ? `${head}…` : head),
	);
}

/**
 * Shell-free `npm` with an argv array, under the PINNED env.
 *
 * `env` is required, not optional (#2619 review F1). It used to be absent, so
 * every `npm` child inherited the maintainer's real environment — and npm
 * runs OUR lifecycle scripts: `prepare` invokes
 * `scripts/warm-loader-cache.mjs`, whose install-log sink is
 * `PI_LENS_INSTALL_LOG` or, failing that, `PI_LENS_HOME/install.log`.
 * Pinning the explicit file keeps the sink and the assertion independent of
 * fallback resolution.
 */
export function npm(args, cwd, env) {
	// #2619 review N1: `env` was an OPTIONAL positional, so dropping it at a
	// call site reproduced the exact F1 defect — npm running OUR lifecycle
	// scripts against the maintainer's real HOME — while every test stayed
	// green. A missing env is now a loud crash, not a silent leak.
	if (!env) {
		throw new Error(
			"npm() requires the pinned scratch env: npm runs pi-lens's own " +
				"prepare/prepack, which write through os.homedir() and " +
				"PI_LENS_INSTALL_LOG (#2619 review F1/N1)",
		);
	}
	return execFileSync(NPM_BIN, args, {
		cwd,
		encoding: "utf8",
		timeout: NPM_TIMEOUT_MS,
		env,
	});
}

/**
 * npm through the PINNED invocation `release.yml` publishes with — the same
 * `npx -y "npm@<pin>"` argv, so this row exercises the release's toolchain
 * rather than whatever npm is on PATH (#2940). Shell-free, and `env` is
 * required for the same reason {@link npm}'s is: this spawns our own
 * `prepack`/`prepare`.
 */
export function pinnedNpm(pin, args, cwd, env) {
	if (!env) {
		throw new Error(
			"pinnedNpm() requires the pinned scratch env: a dry-run publish runs " +
				"pi-lens's own prepare/prepack (#2619 review F1/N1)",
		);
	}
	return execFileSync(NPX_BIN, ["-y", `npm@${pin}`, ...args], {
		cwd,
		encoding: "utf8",
		timeout: NPM_TIMEOUT_MS,
		env,
		maxBuffer: 10 * 1024 * 1024,
	});
}

/**
 * The scratch environment EVERY child process below runs under — `pi`, the
 * MCP server, `node`, and `npm` alike.
 *
 * Each pin exists because a specific writer reads it, and the set is what
 * `tests/scripts/release-qa.test.ts`'s hermeticity canary asserts against a
 * real child process:
 *
 * - `HOME` / `USERPROFILE` — `os.homedir()`, which is what pi resolves `~/.pi`
 *   from and what every fallback sink below lands in when its own variable is
 *   unset.
 * - `PI_LENS_HOME` — pi-lens's logs, ledgers and caches.
 * - `PILENS_DATA_DIR` — project-scoped pi-lens data.
 * - `PI_LENS_INSTALL_LOG` — `scripts/warm-loader-cache.mjs`'s install log.
 *   It overrides the `install.log` file under `PI_LENS_HOME`; pinning it makes
 *   the sink explicit and keeps the test's assertion independent of fallback
 *   resolution.
 * - `npm_config_cache` — npm's own cache, so a QA run cannot mutate the
 *   developer's package cache either.
 *
 * `#2506` is the standing rule this implements: an ad-hoc probe against real
 * code with no pins writes into the maintainer's real dirs.
 */
export function scratchEnv(scratchRoot, extra = {}) {
	const home = path.join(scratchRoot, "home");
	// Keep only process settings needed to find the host tools and preserve their
	// locale. In particular, never inherit host package-manager policy overrides.
	return {
		...Object.fromEntries(
			["PATH", "Path", "PATHEXT", "SystemRoot", "LANG", "LC_ALL", "CI"]
				.filter((key) => process.env[key] !== undefined)
				.map((key) => [key, process.env[key]]),
		),
		...scratchHomeEnv(home, path.join(home, ".pi-lens")),
		PILENS_DATA_DIR: path.join(home, ".pilens-data"),
		PI_LENS_INSTALL_LOG: path.join(home, ".pi-lens", "install.log"),
		npm_config_cache: path.join(scratchRoot, "npm-cache"),
		// HOME is scratch-pinned, so this deliberately permits pip to measure
		// package resolution instead of letting PEP 668 hide dead registry entries.
		PIP_BREAK_SYSTEM_PACKAGES: "1",
		ANTHROPIC_API_KEY:
			process.env.ANTHROPIC_API_KEY || "sk-ant-dummy-release-qa",
		...extra,
	};
}

/**
 * Classify the extension-log witness emitted by the RPC session-start warm.
 * A success record is required; ANY `warm failed` record (LSP, formatter or
 * dispatch warm) wins over it so a later recovery cannot hide a failed
 * session-start attempt (#4316). A candidate built before the success record
 * existed (4.4.3 and older) has no positive witness and so fails closed.
 */
export function classifyLspWarmLog(text) {
	const messages = parseNdjsonEntries(String(text ?? ""))
		.map((record) => record.message)
		.filter((message) => typeof message === "string");
	const failure = messages.find((message) => /warm failed/i.test(message));
	if (failure) return { status: "fail", detail: failure };
	return messages.includes(LSP_WARM_RESOLVED)
		? { status: "pass", detail: LSP_WARM_RESOLVED }
		: {
				status: "fail",
				detail: `no ${LSP_WARM_RESOLVED} record (and no warm failed record)`,
			};
}

/**
 * Observe the pinned extension log for this session's warm records. It polls
 * until a `warm failed` record appears (a failure already decides the row) or
 * the cap expires, then reads once more; a healthy candidate is therefore
 * watched for the whole cap, so a sibling warm (formatter, dispatch) that
 * fails seconds after the LSP warm is still seen (#4316 review F1). Only
 * records stamped at or after `sinceIso` count, so a reused scratch root
 * cannot lend a candidate a previous run's `LSP warm resolved` (F4). Returns
 * the scoped records as NDJSON text.
 */
export async function awaitWarmLog(
	readLog,
	{ capMs = WARM_LOG_WAIT_MS, intervalMs = 250, sinceIso } = {},
) {
	const sinceMs = sinceIso ? Date.parse(sinceIso) : undefined;
	const read = () =>
		parseNdjsonEntries(readLog()).filter((record) => {
			if (sinceMs === undefined) return true;
			const ts = typeof record.ts === "string" ? Date.parse(record.ts) : NaN;
			return Number.isFinite(ts) && ts >= sinceMs;
		});
	await pollToTerminal(
		async () => ({
			terminal: read().some(
				(record) =>
					typeof record.message === "string" &&
					/warm failed/i.test(record.message),
			),
			detail: "no warm failed record",
		}),
		{ capMs, intervalMs },
	);
	return read()
		.map((record) => JSON.stringify(record))
		.join("\n");
}

/**
 * Every environment variable `scratchEnv` pins inside the scratch root, and
 * the writer each one steers. Exported so the hermeticity canary enumerates
 * the same list the runner does instead of re-typing it — a second copy is
 * how one of them goes missing (which is what F1 was).
 */
export const PINNED_ENV_KEYS = Object.freeze([
	"HOME",
	"USERPROFILE",
	"XDG_CONFIG_HOME",
	"XDG_CACHE_HOME",
	"XDG_DATA_HOME",
	"PI_LENS_HOME",
	"PILENS_DATA_DIR",
	"PI_LENS_INSTALL_LOG",
	"npm_config_cache",
]);

/**
 * Export the committed tree into the scratch root and pack THERE (#2619
 * review F1).
 *
 * `npm pack` runs our own `prepack` and `prepare`, and both write into the
 * directory they run in: `scripts/strip-dev-deps-for-pack.mjs` rewrites
 * `package.json` AND `package-lock.json` (restored only by `postpack`, with no
 * signal trap, so an interrupted pack leaves the checkout stripped), and
 * `prepare` rebuilds `dist/`, downloads grammars over the network, and
 * reinstalls the git hooks. Running that in the live checkout makes a QA run a
 * mutation of the thing under test. Exporting first makes the pack's blast
 * radius the scratch root and nothing else.
 *
 * `git archive` emits the COMMITTED tree, so a dirty checkout would silently
 * QA something other than what the operator is looking at. That is refused
 * rather than warned about: a release is cut from a commit, and a report whose
 * "QA target" does not name what was measured is the failure mode this whole
 * runner exists to end. `--from npm:<spec>` needs no export and is unaffected.
 *
 * `setup-git-hooks.mjs` no-ops in the export (`if (!existsSync(".git")) return`),
 * which is why a bare tree export is enough and a full clone is not needed.
 */
function exportHeadForPack(scratchRoot) {
	const commit = String(
		gitExecFileSync(["rev-parse", "HEAD"], {
			cwd: REPO_ROOT,
			encoding: "utf8",
		}),
	).trim();
	const dir = path.join(scratchRoot, "export");
	fs.mkdirSync(dir, { recursive: true });
	const tar = path.join(scratchRoot, "export.tar");
	gitExecFileSync(["archive", "--format=tar", `--output=${tar}`, "HEAD"], {
		cwd: REPO_ROOT,
	});
	execFileSync("tar", ["-xf", tar, "-C", dir], {
		timeout: NPM_TIMEOUT_MS,
		env: scratchEnv(scratchRoot),
	});
	fs.rmSync(tar, { force: true });
	return { dir, commit };
}

/**
 * The fixture project every row is witnessed against.
 *
 * `.pi-lens.json` carries `lsp.enabled` DELIBERATELY: it is a global-only
 * setting, so placing it at project tier is a real, deterministic
 * "input silently ignored" event. That one file therefore serves two rows —
 * config-provenance (it is a contributing document) and degradation-visible
 * (it produces a `config-ignored` degradation naming this file). Every other
 * ignored-input trigger I probed either was accepted as ordinary provenance
 * (an unknown key) or needed a network failure to reproduce (auto-install).
 */
function setUpFixture(projectDir) {
	fs.mkdirSync(projectDir, { recursive: true });
	fs.writeFileSync(
		path.join(projectDir, "a.ts"),
		"export function releaseQaFixtureSymbol(n: number): number {\n\treturn n + 1;\n}\n",
	);
	fs.writeFileSync(
		path.join(projectDir, "package.json"),
		'{ "name": "release-qa-fixture", "version": "1.0.0", "type": "module" }\n',
	);
	fs.writeFileSync(
		path.join(projectDir, ".pi-lens.json"),
		'{\n\t"lsp": { "enabled": true }\n}\n',
	);
	commitFixtureRepo(projectDir);
}

/** Make `projectDir` a one-commit git repository, as every fixture is. */
function commitFixtureRepo(projectDir) {
	gitExecFileSync(["init", "-q"], { cwd: projectDir });
	gitExecFileSync(["config", "user.email", "t@t.t"], { cwd: projectDir });
	gitExecFileSync(["config", "user.name", "t"], { cwd: projectDir });
	gitExecFileSync(["add", "-A"], { cwd: projectDir });
	gitExecFileSync(["commit", "-qm", "init"], { cwd: projectDir });
}

/**
 * Drive one headless `pi --mode rpc` session and capture the `get_commands`
 * response plus any `extension_error` events. This is the #2589 mechanism —
 * the same JSONL framing and the same command `scripts/rpc-load-check.mjs`
 * uses in install-smoke's `pi-load` job — captured once and asserted on by two
 * rows rather than run twice.
 */
export function captureGetCommands({
	piBin,
	cwd,
	env,
	timeoutMs = RPC_TIMEOUT_MS,
	// The candidate's own session is held for its warm records. The boot probe
	// and the git-install capture pass false: they judge no warm record.
	awaitWarm = true,
	warmWaitMs = WARM_LOG_WAIT_MS,
}) {
	return new Promise((resolve) => {
		// The session boundary is fixed before the child exists, so a record the
		// child logs the moment it starts is never older than the stamp (#4802 F9).
		const sinceIso = new Date().toISOString();
		let pi;
		try {
			pi = startRpcSession(piBin, {
				args: ["--mode", "rpc", "--no-session"],
				cwd,
				env,
			});
		} catch (err) {
			resolve({ ok: false, reason: `spawn failed: ${err?.message || err}` });
			return;
		}
		let settled = false;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			pi.kill();
			resolve(value);
		};
		const timer = setTimeout(
			() =>
				finish({
					ok: false,
					reason: `no get_commands response within ${timeoutMs}ms`,
					extensionErrors: pi.extensionErrors,
					stderr: pi.stderrTail.join(""),
				}),
			timeoutMs,
		);
		pi.onMessage((message) => {
			if (message.type === "response" && message.command === "get_commands") {
				// The response arrived: the deadline above judged it. The warm wait
				// is bounded by `warmWaitMs` itself.
				clearTimeout(timer);
				const done = (extensionLog, logError) =>
					finish({
						ok: true,
						commands: message.data?.commands ?? [],
						extensionErrors: pi.extensionErrors,
						extensionLog,
						...(logError ? { logError } : {}),
						sinceIso,
						raw: message,
					});
				if (!awaitWarm) {
					done("");
					return;
				}
				void (async () => {
					let extensionLog = "";
					let logError;
					try {
						extensionLog = await awaitWarmLog(
							() => {
								const file = path.join(env.PI_LENS_HOME, "extension.log");
								return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
							},
							{ capMs: warmWaitMs, sinceIso },
						);
					} catch (err) {
						logError = err?.message || String(err);
					}
					done(extensionLog, logError);
				})();
			}
		});
		pi.child.on("error", (err) =>
			finish({ ok: false, reason: `pi error: ${err?.message || err}` }),
		);
		pi.onExit((code) =>
			finish({
				ok: false,
				reason: `pi exited early (code ${code})`,
				extensionErrors: pi.extensionErrors,
				stderr: pi.stderrTail.join(""),
			}),
		);
		// Extensions register asynchronously; ask once they have had a moment.
		setTimeout(() => pi.send({ type: "get_commands" }), 3000);
	});
}

/**
 * Poll `attempt` until it reports terminal, or the cap elapses.
 *
 * The cap is a real deadline measured against the wall clock, and expiry
 * returns `{ status: "expired" }` — which `classifyRowOutcome` turns into UNTESTED.
 * Nothing here can turn a timeout into a pass.
 */
export async function pollToTerminal(attempt, { capMs, intervalMs }) {
	const deadline = Date.now() + capMs;
	let last = { terminal: false, detail: "never attempted" };
	let attempts = 0;
	while (Date.now() < deadline) {
		attempts++;
		last = await attempt();
		if (last.terminal) return { status: "terminal", attempts, value: last };
		const remaining = deadline - Date.now();
		if (remaining <= 0) break;
		await new Promise((resolve) =>
			setTimeout(resolve, Math.min(intervalMs, remaining)),
		);
	}
	return {
		status: "expired",
		attempts,
		value: last,
		detail:
			`polling cap ${capMs}ms expired after ${attempts} attempt(s) without a ` +
			`terminal state — last: ${last.detail}`,
	};
}

/**
 * The installed MCP server entrypoint the `mcp-stdio` config rows drive.
 */
function installedServerJs(ctx) {
	return path.join(ctx.installedPkgDir, "dist", "mcp", "server.js");
}

/**
 * Write the agent-dir global config fixture (`PI_CODING_AGENT_DIR` resolution,
 * refs #2457): `<agentDir>/extensions/pi-lens.json` carrying a distinguishable
 * global setting. Returns the exact path the resolver reads, so a row asserts
 * that path by name rather than re-deriving its spelling.
 */
function writeAgentDirGlobalConfig(agentDir, value) {
	const extensions = path.join(agentDir, "extensions");
	fs.mkdirSync(extensions, { recursive: true });
	const file = path.join(extensions, "pi-lens.json");
	fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
	return file;
}

/**
 * A row-private HOME with every scratch pin re-pointed under it, derived from
 * the runner's own `ctx.env`.
 *
 * The two global-config rows cannot share the fixture MCP session: the global
 * config choice is memoized for the life of a server process, and one row needs
 * the agent-dir file to WIN while the other needs BOTH files present. Each row
 * therefore owns its process and a resolution context it controls.
 */
function rowHomeEnv(ctx, name, extra = {}) {
	const home = path.join(ctx.scratchRoot, `${name}-home`);
	fs.mkdirSync(path.join(home, ".pi-lens"), { recursive: true });
	return {
		home,
		env: {
			...ctx.env,
			HOME: home,
			USERPROFILE: home,
			PI_LENS_HOME: path.join(home, ".pi-lens"),
			PILENS_DATA_DIR: path.join(home, ".pilens-data"),
			PI_LENS_INSTALL_LOG: path.join(home, ".pi-lens", "install.log"),
			npm_config_cache: path.join(ctx.scratchRoot, `${name}-npm-cache`),
			...extra,
		},
	};
}

/**
 * Open and initialize an MCP stdio session against the installed candidate;
 * the caller closes it. The one `initialize` handshake in this script: `main()`
 * opens the shared session through it and rows open row-private ones. The
 * initialize failure closes the session and is thrown (never a PASS), so an
 * unreachable server reads FAIL.
 */
async function openScopedMcpSession(serverJs, cwd, env) {
	const session = new McpStdioClient(serverJs, cwd, env);
	const init = await session.request(
		"initialize",
		{
			protocolVersion: "2024-11-05",
			capabilities: {},
			clientInfo: { name: "release-qa", version: "1" },
		},
		60_000,
	);
	if (init.error) {
		await session.close();
		throw new Error(`MCP initialize failed: ${init.error.message}`);
	}
	session.notify("notifications/initialized", {});
	return session;
}

/**
 * A row-private project directory, created and returned in its REAL spelling.
 * The server finds the project config from the real path and reports the file
 * under it, so a scratch root that reaches the disk through a symlink (a
 * symlinked `--scratch-root`, or macOS `/var`) would otherwise differ from the
 * path a row compares against (#5917 review).
 *
 * @param {string} scratchRoot
 * @param {string} name the row id
 * @returns {string}
 */
export function rowProjectDir(scratchRoot, name) {
	const dir = path.join(scratchRoot, `${name}-project`);
	fs.mkdirSync(dir, { recursive: true });
	return fs.realpathSync(dir);
}

/**
 * Ask a row-private MCP server for `pilens_effective_config` over a row-private
 * project and HOME (the `languages-config-applied` row). The shared fixture's
 * `.pi-lens.json` is the other rows' evidence, so a row that needs its own
 * project config owns the whole project.
 *
 * @param {any} ctx
 * @param {string} name the row id; names the row-private project and HOME
 * @param {Record<string, string>} files project files, by relative path
 * @param {string} queryPath the project file the config view is asked about
 */
async function effectiveConfigInRowProject(ctx, name, files, queryPath) {
	const projectDir = rowProjectDir(ctx.scratchRoot, name);
	for (const [relative, content] of Object.entries(files)) {
		const file = path.join(projectDir, relative);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, content);
	}
	commitFixtureRepo(projectDir);
	const { env } = rowHomeEnv(ctx, name);
	let session;
	try {
		session = await openScopedMcpSession(
			installedServerJs(ctx),
			projectDir,
			env,
		);
		const result = await session.callToolText("pilens_effective_config", {
			path: queryPath,
		});
		return {
			result,
			projectConfigPath: path.join(projectDir, ".pi-lens.json"),
		};
	} finally {
		if (session) await session.close();
	}
}

// --- Row probes ------------------------------------------------------------
//
// One entry per baseline row id. A row id present here but absent from
// docs/release-qa-baseline.md (or the reverse) is a self-check failure, not a
// silently skipped row — the matrix document is the single source of truth for
// the row list and this map may never become a second copy of it.

/** @param {any} ctx */
const ROW_PROBES = {
	"pack-skills-payload": async (ctx) => {
		const listing = ctx.packListing;
		if (!listing) {
			return { status: "fail", detail: "no pack listing was captured" };
		}
		const files = (listing.files ?? []).map((f) => f.path ?? "");
		const skillDocs = files.filter((p) => /^skills\/.*\/SKILL\.md$/.test(p));
		const hasEntry = files.includes("dist/index.js");
		const shows = `dist/index.js present=${hasEntry}; SKILL.md in pack=${skillDocs.length}`;
		return {
			status: hasEntry && skillDocs.length >= 4 ? "pass" : "fail",
			detail: shows,
			shows,
			witness: { ext: "json", content: JSON.stringify(listing, null, 2) },
		};
	},

	"install-selftest": async (ctx) => {
		const selftest = path.join(
			ctx.installedPkgDir,
			"scripts",
			"install-selftest.mjs",
		);
		if (!fs.existsSync(selftest)) {
			return {
				status: "fail",
				detail: `install-selftest.mjs is not in the installed package (${selftest})`,
			};
		}
		let stdout = "";
		let code = 0;
		try {
			stdout = execFileSync(process.execPath, [selftest, "--allow-soft"], {
				cwd: ctx.projectDir,
				encoding: "utf8",
				env: ctx.env,
				timeout: 300_000,
			});
		} catch (err) {
			stdout = `${err?.stdout ?? ""}${err?.stderr ?? ""}`;
			code = typeof err?.status === "number" ? err.status : 1;
		}
		return {
			...classifySelftestOutput(code, stdout),
			witness: { ext: "txt", content: stdout },
		};
	},

	"skills-registered": async (ctx) => {
		const capture = ctx.rpc;
		if (!capture?.ok) {
			return { status: "fail", detail: capture?.reason ?? "no RPC capture" };
		}
		const verdict = classifySkillsRegistration(
			capture.commands,
			ctx.installedPkgDir,
		);
		return {
			...verdict,
			witness: {
				ext: "json",
				content: JSON.stringify(capture.raw ?? capture, null, 2),
			},
		};
	},

	"commands-registered": async (ctx) => {
		const capture = ctx.rpc;
		if (!capture?.ok) {
			return { status: "fail", detail: capture?.reason ?? "no RPC capture" };
		}
		const lens = capture.commands.filter(
			(c) =>
				c.source === "extension" && String(c.name ?? "").startsWith("lens-"),
		);
		const errors = capture.extensionErrors ?? [];
		const shows =
			`${lens.length} lens-* command(s): ${lens.map((c) => c.name).join(", ") || "(none)"}; ` +
			`${errors.length} extension_error event(s)`;
		return {
			status: lens.length >= 1 && errors.length === 0 ? "pass" : "fail",
			detail: shows,
			shows,
			// The witness is the RAW get_commands response plus the raw
			// extension_error events — the thing the baseline promises — not the
			// filtered list, which is this probe's own conclusion and would agree
			// with itself no matter what pi said (#2619 review F3). The derived
			// counts live in `shows`.
			witness: {
				ext: "json",
				content: JSON.stringify(
					{ response: capture.raw ?? null, extensionErrors: errors },
					null,
					2,
				),
			},
		};
	},

	"lsp-warm-resolved": async (ctx) => {
		const capture = ctx.rpc;
		if (!capture?.ok) {
			return { status: "fail", detail: capture?.reason ?? "no RPC capture" };
		}
		if (capture.logError) {
			return {
				status: "fail",
				detail: `extension.log unreadable: ${capture.logError}`,
			};
		}
		const verdict = classifyLspWarmLog(capture.extensionLog);
		return {
			...verdict,
			shows: verdict.detail,
			witness: { ext: "ndjson", content: capture.extensionLog },
		};
	},

	"mcp-tools-registered": async (ctx) => {
		const listed = ctx.mcpTools;
		if (!listed?.ok) {
			return {
				status: "fail",
				detail: listed?.reason ?? "no tools/list result",
			};
		}
		const names = listed.names;
		const required = [
			"pilens_analyze",
			"pilens_diagnostics",
			"pilens_turn_end",
			"pilens_lsp_navigation",
			"pilens_health",
		];
		const missing = required.filter((n) => !names.includes(n));
		const misnamed = names.filter((n) => !n.startsWith("pilens_"));
		const shows =
			`${names.length} tool(s) advertised; ${missing.length} required missing ` +
			`(${missing.join(", ") || "none"}); ${misnamed.length} not pilens_* ` +
			`(${misnamed.join(", ") || "none"})`;
		return {
			status: missing.length === 0 && misnamed.length === 0 ? "pass" : "fail",
			detail: shows,
			shows,
			// Raw tools/list result, not the extracted names (#2619 review F3).
			witness: {
				ext: "json",
				content: JSON.stringify(listed.result ?? null, null, 2),
			},
		};
	},

	"mcp-diagnostics-full": async (ctx) => {
		const mcp = ctx.mcp;
		if (!mcp) return { status: "fail", detail: "no MCP session" };
		// The genuinely async row: the full scan runs project-wide analyzers, so
		// it is polled to a terminal state and expiry is UNTESTED, never PASS.
		let lastText = "";
		const polled = await pollToTerminal(
			async () => {
				const result = await mcp.callToolText(
					"pilens_diagnostics",
					{ mode: "full", refreshRunners: "cheap" },
					ctx.pollCapMs,
				);
				lastText = result.text;
				const summary = /Summary \((\d+) files? diagnosed this session\)/.exec(
					result.text,
				);
				const diagnosed = summary ? Number(summary[1]) : 0;
				return {
					terminal: result.ok && diagnosed >= 1,
					detail: result.ok
						? `summary reports ${diagnosed} file(s) diagnosed`
						: `tool error: ${result.text.slice(0, 200)}`,
				};
			},
			{ capMs: ctx.pollCapMs, intervalMs: 5000 },
		);
		const witness = { ext: "txt", content: lastText };
		if (polled.status === "expired") {
			return { status: "expired", detail: polled.detail, witness };
		}
		return {
			status: "pass",
			detail: polled.value.detail,
			shows: polled.value.detail,
			witness,
		};
	},

	"mcp-turn-end": async (ctx) => {
		const mcp = ctx.mcp;
		if (!mcp) return { status: "fail", detail: "no MCP session" };
		const result = await mcp.callToolText("pilens_turn_end", {
			files: ["a.ts"],
		});
		const match = /Turn-end over (\d+) file\(s\)\./.exec(result.text);
		const covered = match ? Number(match[1]) : 0;
		const shows = result.ok
			? `turn-end ran over ${covered} file(s)`
			: `tool error: ${result.text.slice(0, 200)}`;
		return {
			status: result.ok && covered >= 1 ? "pass" : "fail",
			detail: shows,
			shows,
			witness: { ext: "txt", content: result.text },
		};
	},

	"mcp-lsp-navigation": async (ctx) => {
		const mcp = ctx.mcp;
		if (!mcp) return { status: "fail", detail: "no MCP session" };
		const result = await mcp.callToolText("pilens_lsp_navigation", {
			operation: "documentSymbol",
			path: "a.ts",
		});
		const named = result.text.includes("releaseQaFixtureSymbol");
		const shows = named
			? "documentSymbol answered with releaseQaFixtureSymbol"
			: `documentSymbol did not name the fixture symbol: ${result.text.slice(0, 200)}`;
		return {
			status: result.ok && named ? "pass" : "fail",
			detail: shows,
			shows,
			witness: { ext: "txt", content: result.text },
		};
	},

	"config-provenance": async (ctx) => {
		const mcp = ctx.mcp;
		if (!mcp) return { status: "fail", detail: "no MCP session" };
		const result = await mcp.callToolText("pilens_effective_config", {
			path: "a.ts",
		});
		const configPath = path.join(ctx.projectDir, ".pi-lens.json");
		const named = result.text.includes(configPath);
		const shows = named
			? `effective config names the fixture's ${configPath} as contributing`
			: `fixture config not named in the provenance: ${result.text.slice(0, 200)}`;
		return {
			status: result.ok && named ? "pass" : "fail",
			detail: shows,
			shows,
			witness: { ext: "txt", content: result.text },
		};
	},

	"degradation-visible": async (ctx) => {
		const mcp = ctx.mcp;
		if (!mcp) return { status: "fail", detail: "no MCP session" };
		const result = await mcp.callToolText("pilens_health", {});
		const line = result.text
			.split(/\r?\n/)
			.find(
				(candidate) =>
					candidate.includes("config-ignored") &&
					candidate.includes(".pi-lens.json"),
			);
		const shows = line
			? `health reports: ${line.trim().slice(0, 200)}`
			: "no config-ignored degradation naming the fixture config in health output";
		return {
			status: result.ok && Boolean(line) ? "pass" : "fail",
			detail: shows,
			shows,
			witness: { ext: "txt", content: result.text },
		};
	},

	"global-config-location": async (ctx) => {
		// #2457: with `PI_CODING_AGENT_DIR` set and the agent-dir file present
		// while the legacy default is absent, the resolution must select
		// `pi-coding-agent-dir` and load THAT file. #3446 F1: naming the file
		// is not enough, so it carries a setting only the global tier supplies,
		// and the row asserts that setting was applied.
		const agentDir = path.join(ctx.scratchRoot, "global-config-location-agent");
		const agentConfigPath = writeAgentDirGlobalConfig(agentDir, {
			lsp: { disabledServers: [GLOBAL_CONFIG_LOCATION_SERVER] },
		});
		const { env } = rowHomeEnv(ctx, "global-config-location", {
			PI_CODING_AGENT_DIR: agentDir,
		});
		let session;
		try {
			session = await openScopedMcpSession(
				installedServerJs(ctx),
				ctx.projectDir,
				env,
			);
			const result = await session.callToolText("pilens_effective_config", {
				path: "a.ts",
			});
			const judged = classifyGlobalConfigLocation(result.text, agentConfigPath);
			return {
				status: result.ok ? judged.status : "fail",
				detail: judged.shows,
				shows: judged.shows,
				witness: { ext: "txt", content: result.text },
			};
		} finally {
			if (session) await session.close();
		}
	},

	"config-shadow-record": async (ctx) => {
		// #3299: when BOTH global files exist the legacy default wins and the
		// shadowed agent-dir file is recorded ONCE per session under
		// `config-location-shadowed` (code PILENS_CFG_0010, `recordDegradationOnce`).
		// Each config load re-fires the reporter, so two health reads after
		// three loads prove the count stayed at 1.
		const agentDir = path.join(ctx.scratchRoot, "config-shadow-record-agent");
		const agentConfigPath = writeAgentDirGlobalConfig(agentDir, {
			lsp: { enabled: true },
		});
		// Realpath the shadowed path the record carries: `canonicalPathIdentity`
		// resolves aliases, so the raw spelling is not the identity to match.
		const shadowedIdentity = fs.realpathSync(agentConfigPath);
		const { home, env } = rowHomeEnv(ctx, "config-shadow-record", {
			PI_CODING_AGENT_DIR: agentDir,
		});
		const legacyConfigPath = path.join(home, ".pi-lens", "config.json");
		fs.writeFileSync(legacyConfigPath, "{}\n");
		let session;
		try {
			session = await openScopedMcpSession(
				installedServerJs(ctx),
				ctx.projectDir,
				env,
			);
			// A config query loads the global tier (and so fires the reporter);
			// health then renders the ledger it recorded.
			await session.callToolText("pilens_effective_config", { path: "a.ts" });
			const first = await session.callToolText("pilens_health", {});
			const second = await session.callToolText("pilens_health", {});
			const shadowLine = (text) =>
				text
					.split(/\r?\n/)
					.find((candidate) => candidate.includes("config-location-shadowed"));
			const firstLine = shadowLine(first.text);
			const secondLine = shadowLine(second.text);
			const namesShadowed = (line) =>
				Boolean(line) && line.includes(shadowedIdentity);
			const single = (line) =>
				Boolean(line) && /config-location-shadowed: 1\b/.test(line);
			const witnessed =
				first.ok &&
				second.ok &&
				namesShadowed(firstLine) &&
				single(firstLine) &&
				namesShadowed(secondLine) &&
				single(secondLine);
			const shows = witnessed
				? `one config-location-shadowed record naming ${shadowedIdentity}, count 1 on two consecutive health reads`
				: `shadow record not witnessed once-per-session: first=${(firstLine ?? "none").trim().slice(0, 200)} second=${(secondLine ?? "none").trim().slice(0, 200)}`;
			return {
				status: witnessed ? "pass" : "fail",
				detail: shows,
				shows,
				witness: {
					ext: "txt",
					content: `--- health #1 ---\n${first.text}\n\n--- health #2 ---\n${second.text}`,
				},
			};
		} finally {
			if (session) await session.close();
		}
	},

	"languages-config-applied": async (ctx) => {
		// #195: a project `languages` entry governs a file, and an extensionless
		// script is placed by its first line. `file.language` is extension-based
		// and absent for `bin/deploy`; the placement is `file.languagePolicy`.
		const { result, projectConfigPath } = await effectiveConfigInRowProject(
			ctx,
			"languages-config-applied",
			{
				".pi-lens.json": `${JSON.stringify(
					{
						languages: {
							[LANGUAGES_ROW_LANGUAGE]: {
								lsp: { server: LANGUAGES_ROW_SERVER },
							},
						},
					},
					null,
					2,
				)}\n`,
				[LANGUAGES_ROW_FILE]: '#!/usr/bin/env python3\nprint("release-qa")\n',
			},
			LANGUAGES_ROW_FILE,
		);
		const judged = classifyLanguagesConfig(result.text, projectConfigPath);
		return {
			status: result.ok ? judged.status : "fail",
			detail: judged.shows,
			shows: judged.shows,
			witness: { ext: "txt", content: result.text },
		};
	},

	"git-install-loads": async (ctx) => {
		if (!ctx.gitRef) {
			return {
				status: "unreachable",
				detail:
					"no --git-ref given; a git: install resolves a PUSHED ref, not the " +
					"working tree, so this row is reachable only once the release ref exists",
			};
		}
		const home = path.join(ctx.scratchRoot, "git-home");
		fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
		fs.writeFileSync(
			path.join(home, ".pi", "agent", "settings.json"),
			JSON.stringify({
				npmCommand: ["npm"],
				defaultProvider: "anthropic",
				defaultModel: "claude-sonnet-4-6",
			}),
		);
		const env = { ...ctx.env, HOME: home, USERPROFILE: home };
		// pi separates the ref with `@`, NOT `#` — read from its own parser,
		// `splitRef` in `@earendil-works/pi-coding-agent` `dist/utils/git.js`
		// (0.80.10, identical in 0.85.1): the non-URL branch takes
		// `pathWithMaybeRef.indexOf("@")` as the separator, so a `#ref` form is
		// carried into the clone URL verbatim and `git clone` fails. Verified
		// live: `#fix/2606-release-qa` produced
		// `git clone https://github.com/apmantza/pi-lens#fix/2606-release-qa`.
		const source = `git:github.com/apmantza/pi-lens@${ctx.gitRef}`;
		let installLog = "";
		try {
			installLog = execFileSync(ctx.piBin, ["install", source], {
				cwd: ctx.projectDir,
				encoding: "utf8",
				env,
				timeout: 900_000,
			});
		} catch (err) {
			const detail = `pi install ${source} failed: ${(err?.stderr || err?.message || err).toString().slice(0, 300)}`;
			return {
				status: "fail",
				detail,
				shows: detail,
				witness: { ext: "txt", content: `${installLog}\n${err?.stdout ?? ""}` },
			};
		}
		const capture = await captureGetCommands({
			piBin: ctx.piBin,
			cwd: ctx.projectDir,
			env,
			awaitWarm: false,
		});
		if (!capture.ok) {
			return { status: "fail", detail: capture.reason ?? "RPC capture failed" };
		}
		const skills = capture.commands.filter((c) => c.source === "skill");
		const lens = capture.commands.filter(
			(c) =>
				c.source === "extension" && String(c.name ?? "").startsWith("lens-"),
		);
		const shows = `git:${ctx.gitRef} → ${lens.length} lens-* command(s), ${skills.length} skill(s)`;
		return {
			status: lens.length >= 1 && skills.length >= 4 ? "pass" : "fail",
			detail: shows,
			shows,
			witness: {
				ext: "json",
				content: JSON.stringify(capture.raw ?? capture, null, 2),
			},
		};
	},

	// The installer registry's ground truth (#2663): the smoke's install lane
	// runs its harness from the exported source tree but loads the INSTALLED
	// package's own dist, so a registry entry that is dead in the shipped
	// artifact is one red row here — the same red row shape the
	// fixture lanes produce (#2661) — instead of a ⚠ skip folded into
	// "toolchain absent". The classification is the lane's own
	// `classifyToolSmokeInstallReport` mapping; a registry-unreachable verdict
	// surfaces as status "unreachable" and `main()` turns it into the run's
	// INCONCLUSIVE reason rather than letting the skips read as green.
	[TOOL_SMOKE_INSTALL_ROW_ID]: async (ctx) => {
		return runToolSmokeInstallProbe(ctx);
	},

	// #2940: the release workflow's publish job, driven once against the
	// candidate before the tag exists. The static half of that gate reads
	// release.yml (tests/config/release-npm-pin-gate.test.ts); this row runs
	// the argv it pins.
	[PUBLISH_TOOLCHAIN_ROW_ID]: async (ctx) => {
		return runPublishToolchainProbe(ctx);
	},

	// #3805: pi 0.99's codemode tool calls edit/read/bash from a script. The
	// hooks still fire per nested call; this row drives a real pi to show the
	// read guard and the turn_end check are not lost on that path.
	[CODEMODE_NESTED_ROW_ID]: async (ctx) => {
		return runCodemodeNestedProbe(ctx);
	},

	// #6193, #6194: a `git:` install under Bun and under pnpm, root `prepare`
	// included, against the exported candidate commit.
	[GIT_INSTALL_PM_ROW_IDS.bun]: async (ctx) => runGitInstallPmProbe("bun", ctx),
	[GIT_INSTALL_PM_ROW_IDS.pnpm]: async (ctx) =>
		runGitInstallPmProbe("pnpm", ctx),
	// #6210: pnpm 12 skips the root `prepare`; the clone must end in pi's one
	// clear refusal, not in a loaded-nothing success.
	[GIT_INSTALL_PM_ROW_IDS.pnpm12]: async (ctx) =>
		runGitInstallPmProbe("pnpm12", ctx),
};

/** Row ids this runner can execute. Exported for the drift guard. */
export function implementedRowIds() {
	return Object.keys(ROW_PROBES).sort((a, b) =>
		String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
	);
}

/** Best-effort scratch removal shared by the normal and crash exits. */
export function removeScratchRoot(scratchRoot) {
	try {
		fs.rmSync(scratchRoot, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 200,
		});
	} catch (err) {
		console.warn(`[release-qa] cleanup warning: ${err?.message || err}`);
	}
}

// The crash exit at the bottom of this file cannot see main()'s locals, so
// the active scratch root is published here when created and cleared after a
// successful cleanup. A pre-existing --scratch-root directory is never
// published: removing a directory the runner did not create would destroy
// user state.
let activeScratchRoot = null;

export function noteActiveScratchRoot(scratchRoot) {
	activeScratchRoot = scratchRoot;
}

export function cleanupActiveScratchRoot() {
	if (!activeScratchRoot) return;
	const root = activeScratchRoot;
	activeScratchRoot = null;
	removeScratchRoot(root);
}

function installScratchSignalCleanup() {
	const onSignal = (signal) => {
		cleanupActiveScratchRoot();
		process.exit(signal === "SIGINT" ? 130 : 143);
	};
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);
}

async function main() {
	let opts;
	try {
		opts = parseArgs(process.argv.slice(2));
	} catch (err) {
		console.error(`[release-qa] ${err.message}`);
		process.exit(4);
	}

	const baselineText = fs.readFileSync(opts.baseline, "utf8");
	const { rows, errors } = parseBaselineRows(baselineText);
	if (errors.length > 0) {
		for (const error of errors)
			console.error(`[release-qa] baseline: ${error}`);
		process.exit(4);
	}
	if (opts.from === "tree") {
		const refusal = dirtyCheckoutRefusal(
			gitExecFileSync(["status", "--porcelain"], {
				cwd: REPO_ROOT,
				encoding: "utf8",
			}),
		);
		if (refusal) {
			console.error(`[release-qa] ${refusal}`);
			process.exit(4);
		}
	}

	const scratchPreexisting = opts.scratchRoot
		? fs.existsSync(opts.scratchRoot)
		: false;
	const scratchRoot = opts.scratchRoot
		? path.resolve(opts.scratchRoot)
		: fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-release-qa-"));
	if (opts.scratchRoot) fs.mkdirSync(scratchRoot, { recursive: true });
	// Owned unless the caller named a directory that already existed: the
	// runner removes only scratch it created, and only when not kept.
	const scratchOwned = !scratchPreexisting;
	if (scratchOwned && !opts.keep) noteActiveScratchRoot(scratchRoot);
	installScratchSignalCleanup();
	const home = path.join(scratchRoot, "home");
	fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
	fs.writeFileSync(
		path.join(home, ".pi", "agent", "settings.json"),
		JSON.stringify({
			npmCommand: ["npm"],
			defaultProvider: "anthropic",
			defaultModel: "claude-sonnet-4-6",
		}),
	);
	const env = scratchEnv(scratchRoot);
	const projectDir = path.join(scratchRoot, "proj");
	const evidenceDir = path.join(opts.out, "release-qa-evidence");
	fs.mkdirSync(evidenceDir, { recursive: true });

	log(`scratch root: ${scratchRoot}`);
	log(
		`pinned under ${scratchRoot}: ${PINNED_ENV_KEYS.join(", ")} ` +
			"(allowlisted process environment; pip policy: PIP_BREAK_SYSTEM_PACKAGES=1)",
	);

	let blocked = false;
	let blockedReason = "";
	let candidateFailure = "";
	let exportedCommit = "";
	let exportRoot = REPO_ROOT;
	let packListing = null;
	let installedPkgDir = "";
	let rpc = null;
	let mcp = null;
	let mcpTools = null;
	let installSource = opts.from;

	// BLOCKED is about the HOST, not the candidate (#2619 review, decision a).
	// This probe runs BEFORE anything is installed: a pi that cannot start a
	// bare RPC session tells us nothing about the release, so the run is
	// BLOCKED and no verdict is issued. Once pi has answered here, every later
	// failure — the pack, the install, `pi install`, a candidate that stops pi
	// from booting — is the CANDIDATE's failure, and a candidate that will not
	// install or activate is a do-not-ship result, not an untestable one.
	setUpFixture(projectDir);
	log("boot probe: pi --mode rpc with no candidate installed");
	const bootProbe = await captureGetCommands({
		piBin: opts.pi,
		cwd: projectDir,
		env,
		awaitWarm: false,
	});
	{
		const classified = classifyRunFailure({
			bootProbeOk: bootProbe.ok,
			bootProbeReason: bootProbe.reason,
		});
		blocked = classified.blocked;
		blockedReason = classified.blockedReason;
	}

	try {
		if (blocked) throw new Error(blockedReason);

		if (opts.from === "tree") {
			const exported = exportHeadForPack(scratchRoot);
			exportRoot = exported.dir;
			exportedCommit = exported.commit;
			// The export carries no node_modules, and `prepare`'s bundle step
			// (scripts/bundle-dist.mjs) inlines the pure-JS runtime deps with
			// esbuild — so without them it fails on `Could not resolve
			// "minimatch"`. Production deps only: the toolchain `prepare` needs
			// (tsc, esbuild) is fetched through npx/npm-exec into the cache, not
			// the project tree. `--ignore-scripts` so this install does not run
			// `prepare` itself; the pack below runs it once, properly.
			log(`installing production deps into the export (npm ci --omit=dev)`);
			npm(
				["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
				exported.dir,
				env,
			);
			log(`packing the exported ${exported.commit} (npm pack --json)`);
			// --pack-destination keeps the tarball out of the export too. Lifecycle
			// scripts may write progress to stdout ahead of the JSON (#3877).
			const packJson = npm(
				["pack", "--json", "--pack-destination", scratchRoot],
				exported.dir,
				env,
			);
			packListing = parseNpmPackJson(packJson);
			installSource = path.join(scratchRoot, packListing.filename);
		} else if (opts.from.startsWith("npm:")) {
			installSource = opts.from.slice("npm:".length);
			log(`QA target is the published ${installSource}`);
		} else {
			throw new Error(`unsupported --from: ${opts.from}`);
		}

		// pi supplies typebox and pi-tui from its own runtime, so nothing vendors
		// them and the standalone MCP server cannot load without them. This reuses
		// the repo's own answer to that (#1926) rather than re-listing the
		// packages here — the list and the ranges stay in one place.
		const supplyStdout = execFileSync(
			process.execPath,
			[
				path.join(REPO_ROOT, "scripts", "supply-host-provided-deps.mjs"),
				"--install-args",
			],
			{ encoding: "utf8", env },
		);
		const supplyArgs = parseSupplyArgs(supplyStdout);

		// ONE install, deliberately: npm reconciles the tree against the fixture's
		// package.json on every run, so installing the candidate and the
		// host-provided peers in two `--no-save` passes prunes the first one back
		// out (observed: "Path does not exist" from `pi install` on a directory
		// that existed moments earlier).
		log(
			`installing ${installSource} into the scratch project ` +
				`(with host-provided peers ${supplyArgs.join(" ")})`,
		);
		npm(
			["install", "--no-audit", "--no-fund", installSource, ...supplyArgs],
			projectDir,
			env,
		);
		installedPkgDir = path.join(projectDir, "node_modules", "pi-lens");
		if (!fs.existsSync(installedPkgDir)) {
			throw new Error(`pi-lens is not installed at ${installedPkgDir}`);
		}

		if (opts.from !== "tree") {
			// A published release is QA'd as shipped, so the pack listing has to be
			// derived from the installed tree rather than from `npm pack`.
			packListing = {
				filename: `${installSource} (as installed)`,
				files: listInstalledFiles(installedPkgDir),
			};
		}

		log(`pi install ${installedPkgDir}`);
		execFileSync(opts.pi, ["install", installedPkgDir], {
			cwd: projectDir,
			encoding: "utf8",
			env,
			timeout: 600_000,
		});

		log("driving pi --mode rpc (get_commands) with the candidate installed");
		rpc = await captureGetCommands({
			piBin: opts.pi,
			cwd: projectDir,
			env,
		});
		if (!rpc.ok) {
			// pi answered the boot probe moments ago, so this is the candidate
			// breaking it, not an unbootable host.
			candidateFailure = classifyRunFailure({
				bootProbeOk: true,
				candidateRpcReason: rpc.reason,
			}).candidateFailure;
		}
	} catch (err) {
		if (!blocked) {
			candidateFailure = classifyRunFailure({
				bootProbeOk: true,
				candidateError: `${err?.message || err}`,
			}).candidateFailure;
		}
	}

	if (!blocked && !candidateFailure) {
		const serverJs = path.join(installedPkgDir, "dist", "mcp", "server.js");
		try {
			mcp = await openScopedMcpSession(serverJs, projectDir, env);
			const listed = await mcp.request("tools/list", {}, 60_000);
			mcpTools = listed.error
				? { ok: false, reason: listed.error.message }
				: {
						ok: true,
						names: (listed.result?.tools ?? []).map((t) => t.name),
						result: listed.result,
					};
			// One dispatch through the real per-edit path, so the diagnostics and
			// health rows below have a session to report on.
			await mcp.callToolText("pilens_analyze", { file: "a.ts" });
		} catch (err) {
			mcpTools = {
				ok: false,
				reason: `MCP session failed: ${err?.message || err}`,
			};
		}
	}

	const ctx = {
		env,
		gitRef: opts.gitRef,
		installedPkgDir,
		exportRoot,
		exportedCommit,
		mcp,
		mcpTools,
		packListing,
		piBin: opts.pi,
		pollCapMs: opts.pollCapMs,
		projectDir,
		rpc,
		scratchRoot,
	};

	const results = [];
	// #2663: a registry-unreachable classification means the lane's skips are
	// UNMEASURED, not green, so the run refuses a ship verdict. Carried beside
	// `blocked`/`candidateFailure` for the same reason they are: the verdict is
	// about the run, not any one row's outcome cell.
	for (const row of rows) {
		const probe = ROW_PROBES[row.id];
		let raw;
		const request = rowProbeRequest({
			hasProbe: Boolean(probe),
			blocked,
			blockedReason,
			candidateFailure,
		});
		const attempted = request.attempted;
		if (!attempted) {
			raw = request.probe;
		} else {
			log(`row ${row.id}`);
			try {
				raw = await probe(ctx);
			} catch (err) {
				raw = { status: "error", detail: `${err?.message || err}` };
			}
		}
		const probeOutcome = classifyRowOutcome(raw);
		let witnessPath = "";
		if (raw.witness) {
			const file = path.join(evidenceDir, `${row.id}.${raw.witness.ext}`);
			fs.writeFileSync(file, raw.witness.content ?? "");
			witnessPath = path.relative(opts.out, file).replaceAll("\\", "/");
		}
		// Hard Rule 1 as code (cells C7/C7b): a pass with nothing to show — no
		// witness, or an empty one — is not a pass. Downgraded here rather than
		// trusted, and the report's excerpt becomes the reason, not the claim.
		const classified = finalizeRowOutcome(
			probeOutcome,
			witnessPath,
			raw.witness?.content,
		);
		results.push({
			id: row.id,
			unmeasured: isUnmeasured(raw),
			outcome: classified.outcome,
			detail: classified.detail,
			implemented: attempted,
			witnessPath: witnessPath || "—",
			shows: rowReportShows(classified, raw.shows),
		});
		log(`  → ${formatOutcome(classified)}`);
	}
	const unreachableRows = unmeasuredRowIds(results);

	if (mcp) await mcp.close();

	const coverage = coverageArithmetic(results, rows.length);
	const verdict = shipVerdict(results, {
		blocked,
		blockedReason,
		candidateFailure,
		mode: opts.mode,
		inconclusiveReason: unreachableRows.length
			? `registry-unreachable row(s) left UNMEASURED: ${unreachableRows.join(", ")}`
			: "",
	});
	const report = renderReport({
		rows,
		results,
		coverage,
		verdict,
		context: {
			"QA target": exportedCommit
				? `${installSource} (packed from exported ${exportedCommit})`
				: installSource,
			pi: describePi(opts.pi, env).display,
			"run mode": opts.mode,
			baseline: path.relative(REPO_ROOT, opts.baseline).replaceAll("\\", "/"),
			"scratch root": scratchRoot,
			"polling cap": `${opts.pollCapMs}ms`,
			generated: new Date().toISOString(),
		},
	});
	const reportPath = path.join(opts.out, "release-qa-report.md");
	fs.writeFileSync(reportPath, report);

	console.log("");
	console.log(renderCoverageLine(coverage));
	console.log(`verdict: ${verdict.verdict} — ${verdict.reason}`);
	console.log(`report: ${reportPath}`);
	console.log(`evidence: ${evidenceDir}`);

	if (scratchOwned && !opts.keep) {
		activeScratchRoot = null;
		removeScratchRoot(scratchRoot);
	}

	process.exit(coverage.balanced ? verdictExitCode(verdict.verdict) : 4);
}

/** Package-relative file list of an installed tree, in `npm pack --json` shape. */
function listInstalledFiles(root) {
	const out = [];
	const walk = (dir) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name === "node_modules") continue;
				walk(full);
			} else {
				out.push({ path: path.relative(root, full).replaceAll("\\", "/") });
			}
		}
	};
	walk(root);
	return out;
}

/**
 * `display` is the human-readable line (binary path first); `versionText` is
 * only what `piBin --version` printed, empty when it could not be read. Version
 * checks use `versionText`, never `display`, whose path can embed an x.y.z.
 *
 * @returns {{ display: string, versionText: string }}
 */
function describePi(piBin, env) {
	try {
		const versionText = execFileSync(piBin, ["--version"], {
			encoding: "utf8",
			env,
		}).trim();
		return { display: `${piBin} ${versionText}`, versionText };
	} catch (err) {
		return {
			display: `${piBin} (version unreadable: ${err?.message || err})`,
			versionText: "",
		};
	}
}

const invokedDirectly = isMainModule(import.meta.url);
if (invokedDirectly) {
	main().catch((err) => {
		console.error("[release-qa] crashed:", err);
		cleanupActiveScratchRoot();
		process.exit(4);
	});
}
