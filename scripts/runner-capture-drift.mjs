#!/usr/bin/env node
/**
 * Nightly re-capture of the real-bytes runner fixtures, with a drift diff
 * (#5951).
 *
 * The committed fixtures under `tests/fixtures/runner-output/` hold the bytes a
 * real tool printed on the day it was captured. The replay suite proves the
 * parser reads those bytes, and says nothing about what the tool prints today:
 * helm 4 (#4453), golangci-lint v2 (#4455), vitest 5 (#5257), ast-grep 0.51.1
 * (#5424) and credo's exit bitmask (#5608) each reached users while the replay
 * stayed green on frozen bytes.
 *
 * This script runs `capture-runner-fixtures.mjs` over the tools installed on
 * the host, compares every rewritten fixture with the committed one, and stages
 * only the fixtures whose content moved. Content is compared on its stable
 * fields: `capturedAt` and the measurements a tool prints about its own run
 * (wall-clock stamps, dates, "in 1.92 sec") are not drift, so a quiet night
 * stages nothing; the captured bytes themselves stay intact for replay.
 *
 * A changed fixture is staged only when the runner's tool is the fixture's own
 * version or a newer one. A runner whose tool is OLDER than the fixture's (a
 * stale CI pin) would replace newer evidence with older output, and a version
 * that cannot be read or ordered cannot be shown to be neither: both are held,
 * listed with both versions in the step summary ("CI tool older than fixture",
 * "version unknown"), and never re-captured. A fixture committed from another platform (23 of the 51 came
 * from Windows, where paths and line endings differ) is not compared: its bytes
 * would differ on a Linux host whatever the tool did. The working tree is
 * restored to the committed fixtures before the script exits, so a later
 * workflow step never sees the recapture.
 *
 * The staged files and a PR body go to `--stage <dir>` (`files/` at their
 * repository paths, and `runner-drift.md`), the shape `tool-smoke-prs` overlays and
 * opens as the refresh PR (the path the LSP capability docs use). Its CI then
 * replays the new bytes through each parser: a red there is the drift.
 *
 * Usage:
 *   node scripts/runner-capture-drift.mjs --stage <dir> [--bin-dir <dir>]
 *
 * Exit 0: the run completed (drifted or not). Exit 1: nothing was captured, so
 * the night proved nothing (no installed tool resolved). Exit 2: usage.
 * `drifted=true|false`, `drift_count=N` and `held_count=N` go to
 * `$GITHUB_OUTPUT` when set; the held list goes to `$GITHUB_STEP_SUMMARY`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderBotPrBody } from "./lib/bot-pr-body.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { escapeMarkdownCell } from "./lib/markdown-cell.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

/** Repository-relative root of the committed fixtures. */
export const FIXTURE_ROOT = "tests/fixtures/runner-output";

const MAX_TABLE_ROWS = 40;
/**
 * Raw characters the body may take. The PR body lint caps visible text at 5000
 * (`VISIBLE_BODY_MAX_CHARS`, scripts/check-pr-body.mjs); raw text is never
 * shorter than what the lint counts, and the margin covers the title line.
 */
const BODY_BUDGET = 4800;
const MAX_LINE = 100;

/** `*.captured.json` files under `root`, as paths relative to it. */
function listFixtures(root) {
	const out = [];
	if (!fs.existsSync(root)) return out;
	for (const runner of fs
		.readdirSync(root)
		.sort((a, b) =>
			String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
		)) {
		const dir = path.join(root, runner);
		if (!fs.statSync(dir).isDirectory()) continue;
		for (const name of fs
			.readdirSync(dir)
			.sort((a, b) =>
				String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
			)) {
			if (name.endsWith(".captured.json")) out.push(path.join(runner, name));
		}
	}
	return out;
}

function readEnvelope(file) {
	return JSON.parse(fs.readFileSync(file, "utf8"));
}

const clip = (text) =>
	text.length > MAX_LINE ? `${text.slice(0, MAX_LINE - 1)}…` : text;

/** The first line where two byte streams differ, as `old → new`, or "". */
function firstDifference(before, after) {
	const a = String(before ?? "").split("\n");
	const b = String(after ?? "").split("\n");
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		if (a[i] !== b[i])
			return `${JSON.stringify(clip(a[i] ?? ""))} → ${JSON.stringify(clip(b[i] ?? ""))}`;
	}
	return "";
}

/**
 * The measurements a tool prints about its own run: they move on every capture
 * whatever the tool did. ktlint opens its output with a wall-clock stamp,
 * dotnet-build prints a restore duration and "Time Elapsed", gleam prints
 * "Compiled in 0.27s", and trivy prints ISO timestamps. The corpus test in
 * `tests/scripts/runner-capture-drift.test.ts` reads the committed fixtures
 * for any timing-shaped token these miss, so a new shape reds there first.
 */
const VOLATILE_MEASUREMENTS = [
	// A date, or a date-time with a fraction and a zone ("2026-10-18T01:25:59.688+03:00").
	/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?: ?(?:Z|[+-]\d{2}:?\d{2})(?: UTC)?)?)?/g,
	// A wall-clock time or an elapsed time ("00:55:35.632", "00:00:03.28").
	/\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?/g,
	// A duration the tool reports about itself ("in 1.92 sec", "in 44 ms", "in 0.27s").
	/\bin \d+(?:\.\d+)? ?(?:ms|secs?|seconds?|s)\b/g,
];

/** `text` with every volatile measurement replaced, for comparison only. */
export function stableText(text) {
	return VOLATILE_MEASUREMENTS.reduce(
		(out, pattern) => out.replace(pattern, "<volatile>"),
		String(text ?? ""),
	);
}

/** JSON with object keys sorted: a writer that orders keys differently is not a change. */
const canonical = (value) =>
	JSON.stringify(value, (_key, inner) =>
		inner && typeof inner === "object" && !Array.isArray(inner)
			? Object.fromEntries(
					Object.entries(inner).sort(([a], [b]) =>
						a < b ? -1 : a > b ? 1 : 0,
					),
				)
			: inner,
	);

/** A copy of `envelope` whose captured streams are `stableText`, in the run, the probes and the clean run. */
function stableEnvelope(envelope) {
	const copy = structuredClone(envelope);
	const records = [copy, ...(copy.availability ?? []), copy.clean ?? {}];
	for (const record of records)
		for (const stream of ["stdout", "stderr"])
			if (typeof record[stream] === "string")
				record[stream] = stableText(record[stream]);
	return copy;
}

/**
 * What differs between two envelopes of one fixture, as short lines, on their
 * stable fields. `capturedAt` and the tool's own run measurements are ignored:
 * they move on every capture and are not a change in the tool.
 */
export function envelopeChanges(rawBefore, rawAfter) {
	const before = stableEnvelope(rawBefore);
	const after = stableEnvelope(rawAfter);
	const changes = [];
	const bp = before.provenance ?? {};
	const ap = after.provenance ?? {};
	if (bp.version !== ap.version)
		changes.push(`version ${bp.version ?? "?"} → ${ap.version ?? "?"}`);
	if (before.exitCode !== after.exitCode)
		changes.push(`exit ${before.exitCode} → ${after.exitCode}`);
	for (const stream of ["stdout", "stderr"]) {
		if (before[stream] !== after[stream])
			changes.push(
				`${stream} ${firstDifference(before[stream], after[stream])}`,
			);
	}
	if (canonical(before.availability) !== canonical(after.availability))
		changes.push("availability probe answers");
	if (canonical(before.clean) !== canonical(after.clean))
		changes.push("clean run");
	// Anything else that moved, `capturedAt` aside, still counts as drift.
	const rest = (envelope) => {
		const copy = structuredClone(envelope);
		for (const key of ["exitCode", "stdout", "stderr", "availability", "clean"])
			delete copy[key];
		if (copy.provenance) {
			delete copy.provenance.capturedAt;
			delete copy.provenance.version;
		}
		return canonical(copy);
	};
	if (changes.length === 0 && rest(before) !== rest(after))
		changes.push("provenance or file");
	return changes;
}

/** The dotted numeric core of a version string ("15.2.0-16ubuntu1" is [15, 2, 0]), or null. */
function versionCore(version) {
	if (typeof version !== "string") return null;
	const match = /\d+(?:\.\d+)*/.exec(version);
	return match ? match[0].split(".").map(Number) : null;
}

/**
 * Which way the runner's tool moved from the fixture's, as one of three
 * admitted classes or a refusal. A fixture is re-captured only when the runner's
 * tool is the fixture's own version (the bytes changed under it) or a newer one
 * (upstream changed). An older tool would replace newer evidence with older
 * output, and a version that cannot be ordered cannot be shown to be neither:
 * both are held, never re-captured.
 *
 * @returns {{ class: "same-version" | "newer" } | { held: "CI tool older than fixture" | "version unknown" }}
 */
export function classifyVersions(fixtureVersion, runnerVersion) {
	const known = (v) => typeof v === "string" && v.trim() !== "";
	if (!known(fixtureVersion) || !known(runnerVersion))
		return { held: "version unknown" };
	if (fixtureVersion === runnerVersion) return { class: "same-version" };
	const a = versionCore(fixtureVersion);
	const b = versionCore(runnerVersion);
	if (!a || !b) return { held: "version unknown" };
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		const x = a[i] ?? 0;
		const y = b[i] ?? 0;
		if (x !== y)
			return y > x
				? { class: "newer" }
				: { held: "CI tool older than fixture" };
	}
	// The same release under another build suffix: it cannot be ordered.
	return { held: "version unknown" };
}

/**
 * Every fixture under `currentRoot` whose content differs from `baselineRoot`,
 * or that the baseline lacks. A fixture whose only difference is `capturedAt`
 * is not listed, and a fixture the baseline holds from another platform is
 * counted in `otherPlatform` and never compared. A changed fixture whose
 * runner tool is older than the fixture's, or whose versions cannot be read, is
 * listed in `held` and never in `drifted` (see `classifyVersions`).
 *
 * @returns {{ drifted: Array<{ rel: string, kind: "changed" | "added", tool: string, changes: string[], versionClass?: "same-version" | "newer" }>, held: Array<{ rel: string, tool: string, reason: string, fixtureVersion: string, runnerVersion: string }>, otherPlatform: string[], total: number }}
 */
export function diffFixtureTrees(baselineRoot, currentRoot) {
	const drifted = [];
	const held = [];
	const otherPlatform = [];
	const files = listFixtures(currentRoot);
	for (const rel of files) {
		const after = readEnvelope(path.join(currentRoot, rel));
		const tool = after.provenance?.tool ?? path.dirname(rel);
		const baseline = path.join(baselineRoot, rel);
		if (!fs.existsSync(baseline)) {
			drifted.push({ rel, kind: "added", tool, changes: ["new fixture"] });
			continue;
		}
		const before = readEnvelope(baseline);
		if (before.provenance?.platform !== after.provenance?.platform) {
			otherPlatform.push(rel);
			continue;
		}
		const changes = envelopeChanges(before, after);
		if (changes.length === 0) continue;
		const fixtureVersion = before.provenance?.version;
		const runnerVersion = after.provenance?.version;
		const verdict = classifyVersions(fixtureVersion, runnerVersion);
		if ("held" in verdict)
			held.push({
				rel,
				tool,
				reason: verdict.held,
				fixtureVersion: String(fixtureVersion ?? "?"),
				runnerVersion: String(runnerVersion ?? "?"),
			});
		else
			drifted.push({
				rel,
				kind: "changed",
				tool,
				changes,
				versionClass: verdict.class,
			});
	}
	return { drifted, held, otherPlatform, total: files.length };
}

/**
 * The refresh PR's body, in the template shape every bot PR shares
 * (`scripts/lib/bot-pr-body.mjs`, #6011). The PR body lint caps visible text at
 * 5000 characters and a bad night lists dozens of rows, so the lists shrink
 * (40, 20, 10 ... 0 rows each, the rest counted) until the body fits
 * `BODY_BUDGET`; the held list is also in the job summary in full.
 */
export function renderDriftBody(
	drifted,
	skipped,
	total,
	otherPlatform = [],
	held = [],
) {
	const compose = (limit) => {
		const rows = drifted
			.slice(0, limit)
			.map(
				({ rel, tool, changes }) =>
					`| \`${rel}\` | ${tool} | ${escapeMarkdownCell(changes.join("; "))} |`,
			);
		return renderBotPrBody({
			summary: [
				`Automated nightly re-capture of ${drifted.length} runner output fixture(s) against the tool-smoke runner's tools (test data only, no runtime code).`,
			],
			refs: [5951],
			// #5951 stays open, and the land gate wants a remainder line for every
			// open Refs issue (#6011): the PR refreshes the corpus and closes nothing.
			remaining: {
				issue: 5951,
				text: "this PR only refreshes the fixture corpus; the rest of #5951's acceptance stays on it.",
			},
			notes: [
				"- CI replays the new bytes through each runner's parser. A red replay is the tool's output drifting from what the parser reads: fix the parser (a user would hit it next). A green replay means the parser already reads the new bytes, and merging only refreshes the corpus.",
				`- ${drifted.length} of ${total - otherPlatform.length} comparable fixture(s) differ from the committed bytes; a fixture that differs only by its capture date is not listed. ${otherPlatform.length} fixture(s) were committed from another platform and are not compared.`,
				"- The bot pushed this draft with the repository `GITHUB_TOKEN`, so its required checks have not started (#5062). Close and reopen it to start them. Nothing arms auto-merge; a maintainer merges it.",
			],
			outline: [
				`- \`${FIXTURE_ROOT}/*/*.captured.json\`: ${drifted.length} re-captured fixture(s), one row each below.`,
				"",
				"| Fixture | Tool | What moved |",
				"| --- | --- | --- |",
				...rows,
				...(drifted.length > limit
					? [`| … | | ${drifted.length - limit} more |`]
					: []),
				...(held.length > 0 ? ["", renderHeld(held, limit)] : []),
				"",
				...(skipped.length > 0
					? [
							`Not re-captured tonight (tool not installed, the capture refused, or the row is frozen): ${skipped.length}. They keep their committed bytes.`,
							"",
							...skipped.slice(0, limit).map((line) => `- ${clip(line)}`),
							...(skipped.length > limit
								? [`- … ${skipped.length - limit} more`]
								: []),
						]
					: ["Every fixture was re-captured."]),
			],
			tests: [
				"Control: tests/clients/dispatch/runners/captured-real-output.test.ts: the replay suite on this head parses each re-captured fixture through its runner's parser; a red replay there is the drift.",
			],
			classSweep: [
				"none: a test-data refresh with no code.",
				"",
				"Alignment: none: fixture bytes touch no alignment-family member",
			],
			observability: [
				"none: test-data refresh with no runtime code and no new failure path.",
			],
			foldCheck: [
				"none: bot-generated fixture refresh with no code mechanism to fold into.",
			],
		});
	};
	// The first limit whose body fits, else the bare counts (limit 0).
	for (const limit of [MAX_TABLE_ROWS, 20, 10, 5, 2, 1]) {
		const body = compose(limit);
		if (body.length <= BODY_BUDGET) return body;
	}
	return compose(0);
}

/** The fixtures a night held back, with both versions: a stale CI pin shows here. */
export function renderHeld(held, limit = MAX_TABLE_ROWS) {
	return [
		`Held, not re-captured (${held.length}): the runner's tool is older than the fixture's, or a version cannot be read. They keep their committed bytes.`,
		"",
		...held
			.slice(0, limit)
			.map(
				({ rel, reason, fixtureVersion, runnerVersion }) =>
					`- \`${rel}\`: ${reason} (fixture ${clip(fixtureVersion)}, runner ${clip(runnerVersion)})`,
			),
		...(held.length > limit ? [`- … ${held.length - limit} more`] : []),
	].join("\n");
}

/**
 * The runner (and case) of each `  skipped <runner>[/<case>]: <reason>` line the
 * capture printed, once each, with `(frozen)` for a frozen row. The reason is
 * dropped: it is a spawn error carrying the host's own paths, and the body only
 * needs to say what kept its committed bytes.
 */
function skippedLabels(output) {
	const labels = new Set();
	for (const match of output.matchAll(/^\s+skipped ([^:\s]+):\s*(.*)$/gm)) {
		labels.add(
			match[2].startsWith("frozen:") ? `${match[1]} (frozen)` : match[1],
		);
	}
	return [...labels].sort((a, b) =>
		String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
	);
}

function copyTree(from, to) {
	fs.rmSync(to, { recursive: true, force: true });
	fs.cpSync(from, to, { recursive: true });
}

/**
 * Run `capture`, stage the drift under `stageDir`, restore the fixtures.
 *
 * @param {{ root: string, stageDir: string, capture: (root: string) => { status: number, output: string }, summaryFile?: string }} options
 */
export function runCaptureDrift({ root, stageDir, capture, summaryFile }) {
	const fixtures = path.join(root, FIXTURE_ROOT);
	const snapshot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-drift-"));
	// A copy that fails part-way (ENOSPC, EACCES) must not arm the restore: it
	// would replace the committed fixtures with the partial snapshot. Fail with
	// the tree untouched and the capture unrun.
	try {
		copyTree(fixtures, snapshot);
	} catch (error) {
		fs.rmSync(snapshot, { recursive: true, force: true });
		throw error;
	}
	try {
		const run = capture(root);
		const { drifted, held, otherPlatform, total } = diffFixtureTrees(
			snapshot,
			fixtures,
		);
		const skipped = skippedLabels(run.output);
		if (held.length > 0 && summaryFile)
			fs.appendFileSync(
				summaryFile,
				`### Runner fixtures held back tonight\n\n${renderHeld(held)}\n`,
			);
		if (drifted.length > 0) {
			for (const { rel } of drifted) {
				const dest = path.join(stageDir, "files", FIXTURE_ROOT, rel);
				fs.mkdirSync(path.dirname(dest), { recursive: true });
				fs.copyFileSync(path.join(fixtures, rel), dest);
			}
			fs.writeFileSync(
				path.join(stageDir, "runner-drift.md"),
				renderDriftBody(drifted, skipped, total, otherPlatform, held),
			);
		}
		return {
			drifted,
			held,
			otherPlatform,
			total,
			skipped,
			captureStatus: run.status,
		};
	} finally {
		// The recapture never survives into a later step's tree. A restore that
		// fails keeps the snapshot on disk for recovery.
		copyTree(snapshot, fixtures);
		fs.rmSync(snapshot, { recursive: true, force: true });
	}
}

function captureWithScript(binDir) {
	return (root) => {
		const result = spawnSync(
			process.execPath,
			[
				path.join(root, "scripts", "capture-runner-fixtures.mjs"),
				...(binDir ? ["--bin-dir", binDir] : []),
			],
			{ cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
		);
		const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
		process.stdout.write(output);
		return { status: result.status ?? 1, output };
	};
}

function main() {
	const argv = process.argv.slice(2);
	let stageDir = "";
	let binDir = "";
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--stage") stageDir = argv[++i] ?? "";
		else if (argv[i] === "--bin-dir") binDir = argv[++i] ?? "";
		else {
			console.error(`unknown argument ${argv[i]}`);
			process.exit(2);
		}
	}
	if (!stageDir) {
		console.error(
			"usage: runner-capture-drift.mjs --stage <dir> [--bin-dir <dir>]",
		);
		process.exit(2);
	}
	const result = runCaptureDrift({
		root: repoRoot,
		stageDir: path.resolve(stageDir),
		capture: captureWithScript(binDir || undefined),
		summaryFile: process.env.GITHUB_STEP_SUMMARY || undefined,
	});
	console.log(
		`runner-capture-drift: ${result.drifted.length} of ${result.total - result.otherPlatform.length} comparable fixture(s) drifted, ${result.otherPlatform.length} from another platform, ${result.skipped.length} not re-captured`,
	);
	for (const { rel, changes } of result.drifted)
		console.log(`  drift ${rel}: ${changes.join("; ")}`);
	for (const { rel, reason, fixtureVersion, runnerVersion } of result.held)
		console.log(
			`  held ${rel}: ${reason} (fixture ${fixtureVersion}, runner ${runnerVersion})`,
		);
	if (process.env.GITHUB_OUTPUT) {
		fs.appendFileSync(
			process.env.GITHUB_OUTPUT,
			`drifted=${result.drifted.length > 0}\ndrift_count=${result.drifted.length}\nheld_count=${result.held.length}\n`,
		);
	}
	// A night that captured nothing proved nothing: say so, do not read it as quiet.
	process.exit(result.captureStatus === 0 ? 0 : 1);
}

if (isMainModule(import.meta.url)) {
	main();
}
