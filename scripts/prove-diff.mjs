#!/usr/bin/env node
/**
 * scripts/prove-diff.mjs (#5854) -- the per-PR proof, in one report.
 *
 *   node scripts/prove-diff.mjs [--base origin/master] [--json out.json]
 *     [--revert-only | --mutate-only] [--accept <test file>=<reason>]...
 *     [--budget-minutes N] [--max-files N] [--test-timeout-minutes N]
 *     [--mutate-slack-minutes N]
 *
 * Revert half (red-first). Cuts a detached tree at HEAD, restores every
 * changed path outside `tests/` from the merge base (an added path is
 * removed), builds, and runs only the changed test files. Everything under
 * `tests/` stays at HEAD, helpers and fixtures included. Per changed test
 * file:
 *   failed        a case failed on the reverted tree, and the file is green at
 *                 HEAD in the same scratch setup: the file proves the change
 *   red_at_head   it failed on the reverted tree but is red at HEAD too, so the
 *                 red is the scratch tree's doing: a finding
 *   compile_only  the reverted tree did not build, or the file did not load:
 *                 no case ran, so it proves nothing
 *   still_passes  every case passed on the reverted tree: a finding
 * The unit is the file. A modified file is `failed` when any case fails; the
 * report lists its passed and failed case names and the first failure.
 *
 * HEAD control. Each `failed` file runs once at HEAD, in the HEAD tree the
 * mutate half uses (one build, shared); with `--revert-only` that tree is cut
 * for the control alone, and only when some file is `failed`.
 *
 * Mutate half. Runs the HEAD tree's own `scripts/stryker-diff.mjs` over the
 * diff in that detached tree (never in place, #3180) and lists the surviving
 * mutants under `mutate.survivors`. Survivors are advisory: they do not change
 * the exit code. A run that evaluated nothing (`zero_mutants`), fewer mutants
 * than it measured (`incomplete`) or was cut short (`partial`) is not a clean
 * pass: the classification is the renderer's (#3592) and the closing line says
 * `not clean`. `--mutate-slack-minutes` (default 15) is a test seam for the
 * backstop past the driver's own budget; a value too small for the driver to
 * finish fails safe as `tool_failure` (exit 1), never as a pass.
 *
 * Exit 0: every changed test file is `failed` (or accepted, or none changed);
 * the closing line says `clean` only when every half was conclusive.
 * Exit 2: a file is `still_passes`, `red_at_head` or `compile_only` with no
 * accepted reason.
 * Exit 1: a tool failure (bad usage, unknown base, uncommitted tracked edits,
 * a build or runner that timed out, no report); it outranks 2 because the
 * report is then incomplete. A signal exits 128 + the signal number.
 * Every exit path removes both detached trees; a SIGKILLed run is reaped by the
 * next one (scripts/lib/scratch-worktree.mjs).
 */
import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { gitExecFileSync } from "./lib/git-fixture-env.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { classifyMutationReport } from "./lib/mutation-report-render.mjs";
import { claimScratchDir, SCRATCH_DIR_ROOT } from "./lib/scratch-dir.mjs";
import { scratchHomeEnv } from "./lib/scratch-home-env.mjs";
import {
	createGroupRunner,
	Interrupted,
	materializeTree,
	reapStaleRuns,
	removeWorktree,
} from "./lib/scratch-worktree.mjs";
import { MUTATION_BUDGET_MINUTES } from "./lib/stryker-diff.mjs";
import { acquireSharedSlot } from "./lib/suite-lock.mjs";

export const EXIT = { OK: 0, TOOL: 1, FINDING: 2 };

const PREFIX = "pi-lens-prove-diff-";
const TREE = "tree";
const USAGE =
	"usage: node scripts/prove-diff.mjs [--base ref] [--json file] [--revert-only|--mutate-only] [--accept <test file>=<reason>]... [--budget-minutes N] [--max-files N] [--test-timeout-minutes N] [--mutate-slack-minutes N]";
const BUILD_TIMEOUT_MS = 20 * 60_000;
// The driver bounds itself by its own budget; the slack past it is the backstop.
const MUTATE_SLACK_MINUTES = 15;
const SURVIVOR_STATUSES = new Set(["Survived", "NoCoverage"]);
const PASSED_SHOWN = 10;

class ToolFailure extends Error {}

/** A changed test file: Vitest collects `tests/**\/*.test.ts` and skips the
 *  fixtures tree. Anything else under `tests/` is a helper and stays at HEAD. */
export function isTestFile(path) {
	return /^tests\/(?!fixtures\/).+\.test\.ts$/.test(path);
}

/**
 * Rows of `git diff --name-status -z --no-renames`: `STATUS NUL path NUL ...`.
 * Only the five statuses a rename-free diff holds are admitted; anything else
 * is a tool failure, never a guess.
 */
export function parseNameStatus(text) {
	const fields = text.split("\0");
	if (fields.at(-1) === "") fields.pop();
	if (fields.length % 2 !== 0)
		throw new ToolFailure("unreadable git name-status output");
	const rows = [];
	for (let index = 0; index < fields.length; index += 2) {
		const status = fields[index];
		if (!["A", "M", "D", "T"].includes(status))
			throw new ToolFailure(
				`unrecognized change status ${JSON.stringify(status)} for ${fields[index + 1]}`,
			);
		rows.push({ status, path: fields[index + 1] });
	}
	return rows;
}

/** Test files to prove, and the paths to revert: everything outside `tests/`. */
export function classifyChanges(rows) {
	const tests = rows
		.filter((row) => row.status !== "D" && isTestFile(row.path))
		.map((row) => row.path);
	const sources = rows.filter((row) => !row.path.startsWith("tests/"));
	return { tests, sources };
}

/**
 * The verdict of one test file from its vitest JSON entry. `undefined` entry
 * means vitest reported nothing for the file, which the caller refuses.
 */
export function verdictOf(entry) {
	const cases = entry.assertionResults ?? [];
	const failed = cases.filter((one) => one.status === "failed");
	const passed = cases.filter((one) => one.status === "passed");
	const counts = { passed: passed.length, failed: failed.length };
	const message = (entry.message ?? "").trim().split("\n")[0];
	const firstFailure = (failed[0]?.failureMessages?.[0] ?? entry.message ?? "")
		.trim()
		.split("\n")[0];
	// A hook that fails after cases ran is a red the change caused as much as a
	// failed case is; only a file where no case ran proves nothing.
	if (failed.length || (entry.status === "failed" && passed.length))
		return {
			verdict: "failed",
			...counts,
			failedNames: failed.map((one) => one.fullName),
			passedNames: passed.map((one) => one.fullName),
			...(firstFailure ? { firstFailure } : {}),
		};
	if (entry.status === "failed")
		return {
			verdict: "compile_only",
			...counts,
			detail: message || "the file failed to load; no case ran",
		};
	return {
		verdict: "still_passes",
		...counts,
		...(passed.length ? {} : { detail: "no case executed" }),
	};
}

/** Survivors of a Stryker report, in the diff's own (TypeScript) coordinates. */
export function survivorsOf(report) {
	const rows = [];
	for (const [fileName, file] of Object.entries(report.files ?? {})) {
		for (const mutant of file.mutants ?? []) {
			if (!SURVIVOR_STATUSES.has(mutant.status)) continue;
			rows.push({
				file: mutant.tsLocation?.fileName ?? fileName,
				line: mutant.tsLocation?.line ?? mutant.location?.start?.line ?? null,
				status: mutant.status,
				mutator: mutant.mutatorName ?? null,
				original: mutant.original ?? null,
				replacement: mutant.replacement ?? null,
			});
		}
	}
	return rows.sort(
		(a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0),
	);
}

/**
 * The `mutate` section from the driver's exit status and its report.
 * `driverStatus` is the driver's exit code; null means it was killed.
 */
export function summarizeMutation(driverStatus, report) {
	const meta = report?.piLensMutationDiff;
	if (!meta)
		return {
			status: "tool_failure",
			reason: "the driver wrote no mutation report",
			survivors: [],
		};
	// The renderer's own verdict on the report (#3592), never a second one here.
	const classified = classifyMutationReport(report);
	const common = {
		// The diff the driver mutated, so a reader can match the survivors to it.
		base: meta.base ?? null,
		headSha: meta.headSha ?? null,
		counts: classified.counts,
		score: meta.score ?? null,
		rangesTotal: meta.rangesTotal ?? null,
		rangesEvaluated: meta.rangesEvaluated ?? null,
		rangesSampled: meta.rangesSampled ?? false,
		testsRun: (meta.testsRun ?? []).length,
		survivors: survivorsOf(report),
	};
	// A budget kill exits non-zero but leaves real results: partial, not failure.
	if (meta.partial)
		return { status: "partial", reason: meta.partial.reason, ...common };
	if (driverStatus !== 0)
		return {
			status: "tool_failure",
			reason: meta.zeroMutants?.reason ?? `the driver exited ${driverStatus}`,
			...common,
		};
	if (classified.zeroMutants)
		return {
			status: "zero_mutants",
			reason: classified.zeroMutants.reason,
			...common,
		};
	if (classified.evaluatedMismatch)
		return {
			status: "incomplete",
			reason: `${classified.total} mutant(s) were evaluated but the dry run measured ${meta.measuredTotalMutants}, and the report carries no partial explanation`,
			...common,
		};
	return { status: "ok", ...common };
}

/** Fold the halves into the exit code. A tool failure outranks a finding. */
export function decideExit(report) {
	const revert = report.revert;
	const mutate = report.mutate;
	if (revert?.status === "tool_failure" || mutate?.status === "tool_failure")
		return EXIT.TOOL;
	const open = (revert?.tests ?? []).some(
		(test) => test.verdict !== "failed" && !test.accepted,
	);
	return open ? EXIT.FINDING : EXIT.OK;
}

/** The range sample a mutate run drew, or "" when it tried every range. */
function sampleNote(mutate) {
	if (!mutate?.rangesSampled) return "";
	return `sampled ${mutate.rangesEvaluated ?? "?"} of ${mutate.rangesTotal ?? "?"} ranges`;
}

/**
 * What a non-failing run did not establish, for the closing line: exit 0 says
 * `clean` only when this is empty.
 */
export function caveatsOf(report) {
	const out = [];
	if (report.revert?.status === "no_tests") out.push("revert no_tests");
	const accepted = (report.revert?.tests ?? []).filter((test) => test.accepted);
	if (accepted.length) out.push(`${accepted.length} accepted`);
	if (report.mutate && report.mutate.status !== "ok")
		out.push(`mutate ${report.mutate.status}`);
	// A sampled run tried part of the diff, so it is never a plain `clean` (#5870 F10).
	else if (sampleNote(report.mutate))
		out.push(`mutate ${sampleNote(report.mutate)}`);
	return out;
}

/**
 * The HEAD control: a `failed` file proves the change only when the same file
 * passes at HEAD in the same scratch setup. `control` is `{ entries }` (vitest
 * entries by file) or `{ failure }`; a failure leaves `failed` unestablished.
 */
export function applyControl(revert, control) {
	if (control.failure)
		return {
			...revert,
			status: "tool_failure",
			reason: `HEAD control: ${control.failure}`,
		};
	return {
		...revert,
		tests: revert.tests.map((test) => {
			if (test.verdict !== "failed") return test;
			const atHead = verdictOf(control.entries[test.file]);
			// A file that ran no case at HEAD establishes nothing either.
			if (atHead.verdict === "still_passes" && atHead.passed > 0) return test;
			return {
				...test,
				verdict: "red_at_head",
				detail: `red at HEAD too: ${atHead.firstFailure ?? atHead.detail ?? "no case passed"}`,
			};
		}),
	};
}

function parseArgs(argv) {
	const args = {
		base: "origin/master",
		json: undefined,
		revert: true,
		mutate: true,
		accept: new Map(),
		budgetMinutes: undefined,
		maxFiles: undefined,
		testTimeoutMinutes: 30,
		mutateSlackMinutes: MUTATE_SLACK_MINUTES,
	};
	const value = (index, flag) => {
		const next = argv[index + 1];
		if (next === undefined) throw new ToolFailure(`${flag} needs a value`);
		return next;
	};
	const positive = (text, flag) => {
		const number = Number(text);
		if (!(number > 0))
			throw new ToolFailure(`${flag} must be a positive number`);
		return number;
	};
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--base") args.base = value(index++, arg);
		else if (arg === "--json") args.json = value(index++, arg);
		else if (arg === "--revert-only") args.mutate = false;
		else if (arg === "--mutate-only") args.revert = false;
		else if (arg === "--budget-minutes")
			args.budgetMinutes = positive(value(index++, arg), arg);
		else if (arg === "--max-files")
			args.maxFiles = positive(value(index++, arg), arg);
		else if (arg === "--test-timeout-minutes")
			args.testTimeoutMinutes = positive(value(index++, arg), arg);
		else if (arg === "--mutate-slack-minutes")
			args.mutateSlackMinutes = positive(value(index++, arg), arg);
		else if (arg === "--accept") {
			const text = value(index++, arg);
			const at = text.indexOf("=");
			const reason = text.slice(at + 1).trim();
			if (at < 1 || reason.length < 8)
				throw new ToolFailure(
					"--accept needs <test file>=<reason> with a reason of 8+ characters",
				);
			args.accept.set(text.slice(0, at), reason);
		} else throw new ToolFailure(`unknown argument ${arg}`);
	}
	if (!args.revert && !args.mutate)
		throw new ToolFailure("--revert-only and --mutate-only exclude each other");
	return args;
}

function git(args, cwd) {
	return gitExecFileSync(args, { cwd, encoding: "utf8", stdio: "pipe" });
}

function tail(text) {
	return text.slice(-1500).trim();
}

const verb = { A: "removed", M: "restored", D: "restored", T: "restored" };

/** Put the tree's changed non-test paths back to the merge base. */
function revertSources(tree, mergeBase, sources) {
	for (const row of sources.filter((one) => one.status === "A"))
		rmSync(join(tree, row.path), { force: true });
	const restore = sources.filter((one) => one.status !== "A");
	for (let at = 0; at < restore.length; at += 100)
		git(
			[
				"checkout",
				mergeBase,
				"--",
				...restore.slice(at, at + 100).map((one) => one.path),
			],
			tree,
		);
	return sources.map((row) => ({ path: row.path, action: verb[row.status] }));
}

function readJson(file) {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

export async function main(argv = process.argv.slice(2)) {
	const cwd = process.cwd();
	let args;
	try {
		args = parseArgs(argv);
	} catch (error) {
		if (!(error instanceof ToolFailure)) throw error;
		console.error(`prove-diff: ${error.message}\n${USAGE}`);
		return EXIT.TOOL;
	}

	const report = {
		tool: "prove-diff",
		schema: 1,
		base: args.base,
		baseSha: null,
		mergeBase: null,
		headSha: null,
		untracked: [],
		revert: undefined,
		mutate: undefined,
		outcome: EXIT.TOOL,
	};

	let runner;
	let lock = null;
	let runRoot;
	const tree = () => join(runRoot, TREE);
	try {
		// Everything that can refuse comes before the first tree is cut.
		try {
			report.baseSha = git(
				["rev-parse", "--verify", `${args.base}^{commit}`],
				cwd,
			).trim();
		} catch {
			throw new ToolFailure(`--base ${args.base} is not a commit`);
		}
		report.headSha = git(["rev-parse", "HEAD"], cwd).trim();
		try {
			report.mergeBase = git(
				["merge-base", report.baseSha, report.headSha],
				cwd,
			).trim();
		} catch {
			throw new ToolFailure(`${args.base} and HEAD share no merge base`);
		}
		// The trees are cut from HEAD: a tracked edit would be proven by nothing.
		if (git(["diff", "--name-only", "HEAD"], cwd).trim() !== "")
			throw new ToolFailure(
				"tracked files differ from HEAD; commit them first, the proof covers HEAD",
			);
		report.untracked = git(["ls-files", "--others", "--exclude-standard"], cwd)
			.split("\n")
			.filter(Boolean);
		if (!existsSync(join(cwd, "node_modules")))
			throw new ToolFailure("node_modules is missing; the trees link to it");
		const { tests, sources } = classifyChanges(
			parseNameStatus(
				git(
					[
						"diff",
						"--name-status",
						"-z",
						"--no-renames",
						report.mergeBase,
						"HEAD",
					],
					cwd,
				),
			),
		);
		for (const file of args.accept.keys())
			if (!tests.includes(file))
				throw new ToolFailure(`--accept ${file}: not a changed test file`);

		reapStaleRuns(cwd, PREFIX, TREE, "prove-diff");
		runRoot = realpathSync(claimScratchDir(SCRATCH_DIR_ROOT, PREFIX));
		const tmp = join(runRoot, "tmp");
		const home = join(runRoot, "home");
		mkdirSync(tmp);
		mkdirSync(home);
		const env = {
			...process.env,
			TMPDIR: tmp,
			...scratchHomeEnv(home),
			PI_LENS_TEST_MAX_WORKERS: "6",
		};
		runner = createGroupRunner();
		// #3853: one shared test-suite slot for the whole run, so the driver below
		// is told not to take a second one.
		if (process.env.PI_LENS_TEST_NO_LOCK !== "1")
			lock = await acquireSharedSlot({
				log: (message) => console.error(`prove-diff: ${message}`),
			});
		env.PI_LENS_TEST_NO_LOCK = "1";

		/** A detached tree at HEAD with the shared install linked in. */
		async function withTree(body) {
			try {
				materializeTree({
					cwd,
					worktree: tree(),
					sha: report.headSha,
					tarFile: join(runRoot, "head.tar"),
					ref: "HEAD",
					tool: "prove-diff",
					label: "HEAD tree",
				});
				symlinkSync(
					resolve(cwd, "node_modules"),
					join(tree(), "node_modules"),
					"dir",
				);
				return await body();
			} finally {
				removeWorktree(cwd, tree(), "prove-diff");
			}
		}
		const build = () =>
			runner.run("npm", ["run", "build"], {
				cwd: tree(),
				env,
				timeoutMs: BUILD_TIMEOUT_MS,
			});
		// Changed test files through vitest in the current tree: the entries by
		// file, or the reason there is no verdict to read.
		let vitestRuns = 0;
		const runTests = async (files) => {
			vitestRuns += 1;
			const outputFile = join(runRoot, `vitest-${vitestRuns}.json`);
			const ran = await runner.run(
				resolve(tree(), "node_modules/.bin/vitest"),
				["run", "--reporter=json", `--outputFile=${outputFile}`, ...files],
				{ cwd: tree(), env, timeoutMs: args.testTimeoutMinutes * 60_000 },
			);
			const parsed = readJson(outputFile);
			if (!parsed)
				return {
					failure: ran.timedOut
						? `vitest timed out after ${args.testTimeoutMinutes} minute(s)`
						: `vitest wrote no report (status ${ran.status}): ${tail(ran.output)}`,
				};
			const byFile = new Map(
				(parsed.testResults ?? []).map((entry) => [
					relative(tree(), entry.name).split(sep).join("/"),
					entry,
				]),
			);
			const entries = {};
			for (const file of files) {
				entries[file] = byFile.get(file);
				if (!entries[file])
					return { failure: `vitest reported no result for ${file}` };
			}
			return { entries };
		};

		/** The mutation driver, in the built HEAD tree. */
		const runDriver = async () => {
			const budget = args.budgetMinutes ?? MUTATION_BUDGET_MINUTES;
			const ran = await runner.run(
				process.execPath,
				[
					"scripts/stryker-diff.mjs",
					"--base",
					report.mergeBase,
					"--head-sha",
					report.headSha,
					...(args.budgetMinutes ? ["--budget-minutes", String(budget)] : []),
					...(args.maxFiles ? ["--max-files", String(args.maxFiles)] : []),
				],
				{
					cwd: tree(),
					env,
					timeoutMs: (budget + args.mutateSlackMinutes) * 60_000,
				},
			);
			// A driver killed at the backstop is a tool failure naming the cause,
			// whatever it left on disk: a partial report from a hung driver is not a
			// budget stop.
			if (ran.timedOut)
				return {
					status: "tool_failure",
					reason: "the mutation driver outlived its budget and was killed",
					survivors: [],
				};
			return summarizeMutation(
				ran.status,
				readJson(join(tree(), "reports", "mutation", "mutation.json")),
			);
		};

		if (args.revert) {
			if (tests.length === 0) {
				report.revert = { status: "no_tests", tests: [], reverted: 0 };
			} else {
				report.revert = await withTree(async () => {
					const reverted = revertSources(tree(), report.mergeBase, sources);
					const built = await build();
					if (built.timedOut)
						return {
							status: "tool_failure",
							reason: "the reverted build timed out",
						};
					const section = {
						status: "ok",
						reverted: reverted.length,
						reverts: reverted,
					};
					const finish = (results) => ({
						...section,
						tests: tests.map((file) => ({ file, ...results[file] })),
					});
					if (built.status !== 0)
						return finish(
							Object.fromEntries(
								tests.map((file) => [
									file,
									{
										verdict: "compile_only",
										detail: `the reverted tree's build exited ${built.status}: ${tail(built.output)}`,
									},
								]),
							),
						);
					const ran = await runTests(tests);
					if (ran.failure)
						return { status: "tool_failure", reason: ran.failure };
					return finish(
						Object.fromEntries(
							tests.map((file) => [file, verdictOf(ran.entries[file])]),
						),
					);
				});
			}
		}

		// The HEAD tree, built once: the control for every `failed` file runs in
		// it, then the mutation driver.
		const controlFiles =
			report.revert?.status === "ok"
				? report.revert.tests
						.filter((test) => test.verdict === "failed")
						.map((test) => test.file)
				: [];
		if (args.mutate || controlFiles.length) {
			const atHead = await withTree(async () => {
				const built = await build();
				if (built.timedOut || built.status !== 0)
					return {
						failure: `the HEAD build ${built.timedOut ? "timed out" : `exited ${built.status}`}: ${tail(built.output)}`,
					};
				const out = {};
				if (controlFiles.length) out.control = await runTests(controlFiles);
				if (args.mutate) out.mutate = await runDriver();
				return out;
			});
			if (controlFiles.length)
				report.revert = applyControl(
					report.revert,
					atHead.control ?? { failure: atHead.failure },
				);
			if (args.mutate)
				report.mutate = atHead.mutate ?? {
					status: "tool_failure",
					reason: atHead.failure,
					survivors: [],
				};
		}
		for (const test of report.revert?.tests ?? [])
			if (test.verdict !== "failed" && args.accept.has(test.file))
				test.accepted = args.accept.get(test.file);

		report.outcome = decideExit(report);
	} catch (error) {
		if (error instanceof Interrupted) return 128 + runner.interrupted();
		if (!(error instanceof ToolFailure)) {
			console.error(`prove-diff: ${error.stack ?? error.message}`);
			return EXIT.TOOL;
		}
		console.error(`prove-diff: ${error.message}`);
		return EXIT.TOOL;
	} finally {
		runner?.dispose();
		if (runRoot) rmSync(runRoot, { recursive: true, force: true });
		if (lock) await lock.release();
	}

	if (args.json)
		writeFileSync(
			resolve(cwd, args.json),
			`${JSON.stringify(report, null, 2)}\n`,
		);
	print(report);
	return report.outcome;
}

function print(report) {
	const lines = [
		`prove-diff: base ${report.baseSha} merge-base ${report.mergeBase} head ${report.headSha}`,
	];
	if (report.untracked.length)
		lines.push(
			`warning: ${report.untracked.length} untracked file(s) are not in the proof: ${report.untracked.join(", ")}`,
		);
	const revert = report.revert;
	if (revert) {
		lines.push(
			revert.status === "ok"
				? `revert: ${revert.reverted} source path(s) restored to the merge base`
				: `revert: ${revert.status}${revert.reason ? ` (${revert.reason})` : ""}`,
		);
		for (const test of revert.tests ?? []) {
			lines.push(
				`  ${test.verdict.padEnd(12)} ${test.file} (${test.failed ?? 0} failed, ${test.passed ?? 0} passed)${test.accepted ? ` accepted: ${test.accepted}` : ""}${test.detail ? ` ${test.detail.split("\n")[0]}` : ""}`,
			);
			// A reader compares the passing cases with the ones the diff adds: a
			// new case that passes on the reverted tree proves nothing.
			if (test.firstFailure)
				lines.push(`    first failure: ${test.firstFailure}`);
			for (const name of (test.passedNames ?? []).slice(0, PASSED_SHOWN))
				lines.push(`    passed on the reverted tree: ${name}`);
			if ((test.passedNames ?? []).length > PASSED_SHOWN)
				lines.push(
					`    ... ${test.passedNames.length - PASSED_SHOWN} more passed cases in the JSON report`,
				);
		}
	}
	const mutate = report.mutate;
	if (mutate) {
		// A survivor count belongs to a run that evaluated mutants.
		const counted = mutate.status === "ok" || mutate.status === "partial";
		// A sampled `ok` names its sample here and on the closing line (#5870 F10).
		const sample = mutate.status === "ok" ? sampleNote(mutate) : "";
		lines.push(
			`mutate: ${mutate.status}${mutate.reason ? ` (${mutate.reason})` : ""}${mutate.score ? `, score ${mutate.score}` : ""}${counted ? `, ${mutate.survivors.length} survivor(s)` : ""}${sample ? ` (${sample})` : ""}`,
		);
		for (const survivor of mutate.survivors.slice(0, 30))
			lines.push(
				`  ${survivor.status} ${survivor.file}:${survivor.line} ${survivor.mutator ?? ""} ${survivor.original ?? ""} -> ${survivor.replacement ?? ""}`,
			);
		if (mutate.survivors.length > 30)
			lines.push(
				`  ... ${mutate.survivors.length - 30} more in the JSON report`,
			);
	}
	let kind = "finding";
	if (report.outcome === EXIT.OK) {
		const caveats = caveatsOf(report);
		kind = caveats.length ? `not clean: ${caveats.join(", ")}` : "clean";
	} else if (report.outcome === EXIT.TOOL) kind = "tool failure";
	lines.push(`prove-diff: exit ${report.outcome} (${kind})`);
	console.log(lines.join("\n"));
}

if (isMainModule(import.meta.url)) process.exitCode = await main();
