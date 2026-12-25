#!/usr/bin/env node
/**
 * scripts/test-growth.mjs (#6614)
 *
 *   node scripts/test-growth.mjs --changes <file> --artifacts <dir> --shards <n>
 *     --journal <test-daily.ndjson>
 *
 * The test time a pull request adds. It runs no test: the run's time comes from
 * the Unit shard artifacts, the baseline from the nightly test-history journal.
 * `--changes` holds `git diff --name-status -z -M <base> <head> -- tests`.
 *
 * Added = each changed test file's time minus its baseline. A new file counts
 * whole, a deleted file subtracts, a renamed file keeps its old baseline. A
 * missing shard, journal or per-file value reads "not measured", never 0 s.
 *
 * Report only: the marks are advisory and the exit code is 0. A crash exits
 * non-zero, so the advisory job goes red.
 */

import fs from "node:fs";
import path from "node:path";
import { buildWeightsFromJournal } from "./gen-test-shard-weights.mjs";
import {
	normalizeTestFile,
	rowsFromArtifacts,
} from "./test-history-rollup.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { median } from "./lib/test-shard-assignment.mjs";

export const PR_MARK_SECONDS = 20;
export const TEST_MARK_SECONDS = 5;
/** Few days, so a test sped up or slowed on master soon leaves the baseline. */
export const BASELINE_DAYS = 3;
export const NOISE_DAYS = 7;

/** A file vitest runs: under `tests/`, not a fixture. */
function isTestFile(file) {
	return (
		file.startsWith("tests/") &&
		!file.startsWith("tests/fixtures/") &&
		/\.test\.[cm]?[jt]sx?$/.test(file)
	);
}

/**
 * `git diff --name-status -z -M` to test-file changes. A rename or a copy
 * carries two paths; a move into or out of the test set is an add or a delete.
 *
 * @returns {Array<{ kind: "added"|"changed"|"deleted"|"renamed", path: string, from?: string }>}
 */
export function parseNameStatus(text) {
	const fields = text.split("\0");
	const changes = [];
	for (let i = 0; i < fields.length && fields[i] !== "";) {
		const status = fields[i++][0];
		const first = fields[i++];
		const second = status === "R" || status === "C" ? fields[i++] : undefined;
		const from = status === "A" || status === "C" ? undefined : first;
		const to = status === "D" ? undefined : (second ?? first);
		const had = from !== undefined && isTestFile(from);
		const has = to !== undefined && isTestFile(to);
		if (had && has)
			changes.push(
				from === to
					? { kind: "changed", path: to }
					: { kind: "renamed", path: to, from },
			);
		else if (has) changes.push({ kind: "added", path: to });
		else if (had) changes.push({ kind: "deleted", path: from });
	}
	return changes;
}

/**
 * The run's time and tests per file, from `<dir>/unit-test-results-linux-shard-<k>/`
 * for k in 1..shards. Any shard that cannot be read makes the whole run unusable.
 */
function readShards(dir, shards) {
	const files = new Map();
	const problems = [];
	for (let shard = 1; shard <= shards; shard += 1) {
		const root = path.join(dir, `unit-test-results-linux-shard-${shard}`);
		try {
			const report = JSON.parse(
				fs.readFileSync(path.join(root, "vitest-results.json"), "utf8"),
			);
			if (!report.testResults?.length) throw new Error("no test results");
			const durations = new Map(
				rowsFromArtifacts([root]).map((row) => [row.file, row.durationMs]),
			);
			for (const result of report.testResults) {
				const file = normalizeTestFile(result.name);
				// A file that only skipped (or did not load) has no time to compare.
				const tests = (result.assertionResults ?? []).filter(
					(test) => test.status === "passed" || test.status === "failed",
				);
				if (tests.length)
					files.set(file, { seconds: durations.get(file) / 1000, tests });
			}
		} catch (error) {
			problems.push(
				`shard ${shard}/${shards} unreadable (${error.code ?? error.message})`,
			);
		}
	}
	return { files, problems };
}

/** The baseline and the newest days' per-file seconds, from the journal file. */
function readBaseline(journal) {
	try {
		const linux = fs
			.readFileSync(journal, "utf8")
			.split("\n")
			.filter((line) => line.trim())
			.map((line) => JSON.parse(line))
			.filter((record) => record.lane === "linux")
			.sort((a, b) => String(a.day).localeCompare(String(b.day)));
		return {
			files: buildWeightsFromJournal(linux, BASELINE_DAYS).files,
			days: linux
				.slice(-NOISE_DAYS)
				.map((record) => buildWeightsFromJournal([record], 1).files),
		};
	} catch (error) {
		return { problem: `no baseline (${error.code ?? error.message})` };
	}
}

/**
 * How far the daily total moved from its median, over the files every sampled
 * day holds; undefined with fewer than two days or no such file.
 */
function dailyNoise(files, days) {
	const known = files.filter((file) => days.every((day) => file in day));
	if (known.length === 0 || days.length < 2) return undefined;
	const totals = days.map((day) =>
		known.reduce((sum, file) => sum + day[file], 0),
	);
	const middle = median(totals);
	return {
		seconds: Math.max(...totals.map((total) => Math.abs(total - middle))),
		days: totals.length,
		files: known.length,
	};
}

function measure(changes, run, baseline) {
	const rows = [];
	for (const change of changes) {
		let now = 0;
		let before = 0;
		let reason = run.problems.join("; ");
		if (!reason && change.kind !== "deleted") {
			now = run.files.get(change.path)?.seconds;
			if (now === undefined) reason = "ran no test on the Linux shards";
		}
		if (!reason && change.kind !== "added") {
			before = baseline.files?.[change.from ?? change.path];
			if (before === undefined)
				reason = baseline.problem ?? "not in the test history";
		}
		rows.push(
			reason
				? { ...change, reason }
				: { ...change, now, before, added: now - before },
		);
	}
	const measured = rows.filter((row) => !row.reason);
	let slowest;
	// With a shard missing, the slowest test may be in it.
	if (!run.problems.length)
		for (const change of changes) {
			if (change.kind === "deleted") continue;
			for (const test of run.files.get(change.path)?.tests ?? []) {
				const seconds = test.duration / 1000;
				if (Number.isFinite(seconds) && !(slowest?.seconds >= seconds))
					slowest = { ...change, seconds, title: test.fullName };
			}
		}
	return {
		rows,
		total: measured.length
			? measured.reduce((sum, row) => sum + row.added, 0)
			: undefined,
		slowest,
		noise: baseline.days
			? dailyNoise(
					measured
						.filter((row) => row.kind !== "added")
						.map((row) => row.from ?? row.path),
					baseline.days,
				)
			: undefined,
	};
}

/** PR file names and test titles are untrusted: one line, no code-span break. */
const clean = (value) => String(value).replace(/[`|\r\n]+/g, " ");
const signed = (seconds) => `${seconds < 0 ? "" : "+"}${seconds.toFixed(1)} s`;

function render({ rows, total, slowest, noise }) {
	const out = ["## Test time this pull request adds", ""];
	const marks = [];
	if (rows.length === 0) {
		out.push("No test file changed.");
		return { markdown: `${out.join("\n")}\n`, marks, unmeasured: [] };
	}
	const unmeasured = rows.filter((row) => row.reason);
	const reasons = [...new Set(unmeasured.map((row) => row.reason))];
	if (total === undefined) {
		out.push(`Added: not measured (${clean(reasons.join("; "))}).`);
	} else {
		let line = `Added: ${signed(total)} over ${rows.length - unmeasured.length} of ${rows.length} changed test files`;
		if (unmeasured.length) line += ` (${unmeasured.length} not measured)`;
		if (total > PR_MARK_SECONDS) {
			line += `. MARK: more than ${PR_MARK_SECONDS} s`;
			marks.push(`adds ${signed(total)} of test time`);
		}
		out.push(`${line}.`);
		out.push(
			"Counted: from a file's first test to its last. Imports, and hooks before or after those, are not in the figure.",
		);
	}
	if (slowest) {
		let line = `Slowest test in the ${slowest.kind === "added" ? "new" : "changed"} files: ${slowest.seconds.toFixed(1)} s, \`${clean(slowest.title)}\` (\`${clean(slowest.path)}\`)`;
		if (slowest.seconds > TEST_MARK_SECONDS) {
			line += `. MARK: more than ${TEST_MARK_SECONDS} s`;
			marks.push(`has a ${slowest.seconds.toFixed(1)} s test in those files`);
		}
		out.push(
			slowest.kind === "added"
				? `${line}.`
				: `${line}. The history has no per-test times, so this test may predate this pull request.`,
		);
	} else out.push("Slowest test: not measured.");
	if (noise) {
		let line = `Noise: the daily total of ${noise.files} of the existing files moved up to ${noise.seconds.toFixed(1)} s from its median over ${noise.days} days of history (day means; one run moves more).`;
		if (
			total !== undefined &&
			Math.abs(total - PR_MARK_SECONDS) <= noise.seconds
		)
			line += ` The added figure is within that of ${PR_MARK_SECONDS} s, so the ${PR_MARK_SECONDS} s line does not decide it.`;
		out.push(line);
	} else if (rows.some((row) => !row.reason && row.kind !== "added"))
		out.push("Noise: not measured (the existing files are too new).");
	out.push(
		"",
		"| file | change | run | baseline | added |",
		"|---|---|---|---|---|",
	);
	for (const row of rows) {
		const name = row.from
			? `${clean(row.from)} -> ${clean(row.path)}`
			: clean(row.path);
		out.push(
			row.reason
				? `| \`${name}\` | ${row.kind} | not measured: ${clean(row.reason)} | | |`
				: `| \`${name}\` | ${row.kind} | ${row.now.toFixed(1)} s | ${row.kind === "added" ? "new" : `${row.before.toFixed(1)} s`} | ${signed(row.added)} |`,
		);
	}
	if (marks.length)
		out.push(
			"",
			"State the reason for the marked time in the pull request body; the reviewer accepts or refuses it.",
		);
	return { markdown: `${out.join("\n")}\n`, marks, unmeasured: reasons };
}

export function main(argv, env = process.env) {
	const options = {};
	for (let i = 0; i < argv.length; i += 2) {
		const name = /^--(changes|artifacts|shards|journal)$/.exec(argv[i])?.[1];
		if (!name || argv[i + 1] === undefined)
			throw new Error(`bad argument ${argv[i]}`);
		options[name] = argv[i + 1];
	}
	const shards = Number(options.shards);
	if (
		!options.changes ||
		!options.artifacts ||
		!options.journal ||
		!Number.isInteger(shards) ||
		shards < 1
	)
		throw new Error(
			"usage: test-growth.mjs --changes <file> --artifacts <dir> --shards <n> --journal <file>",
		);
	const changes = parseNameStatus(fs.readFileSync(options.changes, "utf8"));
	const report = render(
		measure(
			changes,
			readShards(options.artifacts, shards),
			readBaseline(options.journal),
		),
	);
	process.stdout.write(report.markdown);
	// `%` is escaped: an annotation decodes it, and an error message may hold it.
	const annotation = (level, message) =>
		process.stdout.write(
			`::${level} title=Test growth::${clean(message).replaceAll("%", "%25")}\n`,
		);
	if (report.marks.length)
		annotation(
			"warning",
			`This pull request ${report.marks.join(" and ")}. State the reason in the PR body.`,
		);
	if (report.unmeasured.length)
		annotation("notice", `not measured: ${report.unmeasured.join("; ")}`);
	if (env.GITHUB_STEP_SUMMARY)
		fs.appendFileSync(env.GITHUB_STEP_SUMMARY, report.markdown);
}

if (isMainModule(import.meta.url)) main(process.argv.slice(2));
