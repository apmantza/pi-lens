import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { gitExecFileSync } from "./lib/git-fixture-env.mjs";
import { scratchHomeEnv } from "./lib/scratch-home-env.mjs";
import { claimScratchDir, SCRATCH_DIR_ROOT } from "./lib/scratch-dir.mjs";
import {
	buildTree,
	createGroupRunner,
	Interrupted,
	materializeTree,
	reapStaleRuns,
	removeWorktree,
} from "./lib/scratch-worktree.mjs";
import { acquireSharedSlot } from "./lib/suite-lock.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";

// Verdicts are PER TEST (file + full name from vitest's JSON report), never per
// file: a red test that also fails on base must not hide a sibling test in the
// same file that the change broke (#3724 review r1, F3). Only RED-ON-BASE for
// every failing test justifies calling a red "unrelated".
export const EXIT = {
	OK: 0, // RED-ON-BASE for every failing test, or ALL-GREEN
	CAUSED: 1,
	USAGE: 2,
	INCONCLUSIVE: 3,
	BUILD: 4,
};

export const HEAD_GREEN_MESSAGE =
	"HEAD green when run alone; the red may be concurrency OR a flaky change. Not evidence of unrelated.";
const LOAD_FAILURE_MESSAGE =
	"The suite failed to load on both HEAD and base with different errors. Not evidence of unrelated.";

const RUN_PREFIX = "pi-lens-red-on-base-";
const USAGE =
	"usage: node scripts/red-on-base.mjs <test files…> [--base ref] [--repeat N]";

class UsageError extends Error {}

/**
 * Classify each HEAD-failing test against the base run.
 * `head` is one `{ failed: string[] }` per HEAD run; `base` is `{ failed }`.
 */
export function decideVerdict({ head, base }) {
	const runs = head.length;
	const redCounts = new Map();
	for (const run of head)
		for (const id of new Set(run.failed))
			redCounts.set(id, (redCounts.get(id) ?? 0) + 1);
	const baseFailed = new Set(base.failed);
	// A suite-load failure has one id per file whatever the cause, so "red on
	// both sides" only means "same cause" when the load error text matches.
	const headLoadErrors = new Map();
	for (const run of head)
		for (const [id, message] of Object.entries(run.loadErrors ?? {}))
			headLoadErrors.set(id, [...(headLoadErrors.get(id) ?? []), message]);
	const tests = [...redCounts].map(([id, count]) => {
		if (count < runs)
			return {
				id,
				verdict: "INCONCLUSIVE",
				detail: `red in ${count}/${runs} HEAD runs`,
			};
		if (
			baseFailed.has(id) &&
			(headLoadErrors.get(id) ?? []).some(
				(message) => message !== base.loadErrors?.[id],
			)
		)
			return {
				id,
				verdict: "INCONCLUSIVE",
				detail: "suite failed to load on both sides with different errors",
			};
		return {
			id,
			verdict: baseFailed.has(id) ? "RED-ON-BASE" : "CAUSED-BY-CHANGE",
		};
	});
	const has = (verdict) => tests.some((test) => test.verdict === verdict);
	let verdict;
	if (has("CAUSED-BY-CHANGE")) verdict = "CAUSED-BY-CHANGE";
	else if (has("INCONCLUSIVE")) verdict = "INCONCLUSIVE";
	else if (tests.length) verdict = "RED-ON-BASE";
	else verdict = base.failed.length ? "INCONCLUSIVE" : "ALL-GREEN";
	return { verdict, tests };
}

/** Ids (`file > full name`) of every failed test in a vitest JSON report. */
export function failedTestIds(report, cwd) {
	const ids = [];
	for (const file of report.testResults ?? []) {
		const rel = relative(cwd, file.name).split(sep).join("/");
		const failed = (file.assertionResults ?? []).filter(
			(assertion) => assertion.status === "failed",
		);
		for (const assertion of failed) ids.push(`${rel} > ${assertion.fullName}`);
		// A suite that failed to load has no assertions; it is still one red.
		if (file.status === "failed" && !failed.length)
			ids.push(`${rel} > (suite failed to run)`);
	}
	return [...new Set(ids)];
}

/** Load-error text per suite-load failure id, tree root replaced so the HEAD
 *  and base worktree paths compare equal. */
export function suiteLoadErrors(report, cwd) {
	const errors = {};
	for (const file of report.testResults ?? []) {
		const failedTests = (file.assertionResults ?? []).some(
			(assertion) => assertion.status === "failed",
		);
		if (file.status !== "failed" || failedTests) continue;
		const rel = relative(cwd, file.name).split(sep).join("/");
		errors[`${rel} > (suite failed to run)`] = (file.message ?? "")
			.split(cwd)
			.join("<root>");
	}
	return errors;
}

function parseArgs(argv) {
	const files = [];
	let base = "origin/master";
	let repeat = 1;
	let testCommand;
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--base") base = argv[++index];
		else if (arg === "--repeat") repeat = Number(argv[++index]);
		else if (arg === "--test-command") testCommand = argv[++index];
		else if (arg.startsWith("--")) throw new UsageError(`unknown flag ${arg}`);
		else files.push(arg);
	}
	if (!files.length) throw new UsageError("no test files given");
	if (!Number.isInteger(repeat) || repeat < 1)
		throw new UsageError("--repeat must be a positive integer");
	return { files, base, repeat, testCommand };
}

function git(args, cwd) {
	return gitExecFileSync(args, { cwd, encoding: "utf8", stdio: "pipe" });
}

function tail(text) {
	return text.slice(-1500).trim();
}

function readReport(file) {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

export async function main(argv = process.argv.slice(2)) {
	const cwd = process.cwd();
	let args;
	let baseSha;
	let headSha;
	try {
		args = parseArgs(argv);
		for (const file of args.files)
			if (!existsSync(resolve(cwd, file)))
				throw new UsageError(`${file} does not exist in this tree`);
		try {
			baseSha = git(["rev-parse", "--verify", args.base], cwd).trim();
		} catch {
			throw new UsageError(`--base ${args.base} is not a commit`);
		}
		headSha = git(["rev-parse", "HEAD"], cwd).trim();
	} catch (error) {
		if (!(error instanceof UsageError)) throw error;
		console.error(`red-on-base: ${error.message}\n${USAGE}`);
		return EXIT.USAGE;
	}
	const { files, base, repeat, testCommand } = args;

	// #3853: the whole red-on-base run (every comparison and repeat run, plus
	// the two builds) takes ONE shared test-suite slot. Several agents may run
	// targeted suites concurrently, but none may overlap a full-suite run. The
	// slot is acquired once here, not per spawn, so there is no recursive
	// acquisition; `PI_LENS_TEST_NO_LOCK=1` (the same bypass with-test-lock
	// honors) skips it when the caller already holds one. The wait comes before
	// anything needs cleaning up and before the runner owns SIGINT, so a signal
	// while the slot is busy ends the tool at once (#5870 T4).
	let lock = null;
	if (process.env.PI_LENS_TEST_NO_LOCK !== "1") {
		try {
			lock = await acquireSharedSlot({
				log: (message) => console.error(`red-on-base: ${message}`),
			});
		} catch (error) {
			console.error(`red-on-base: ${error.message}`);
			return EXIT.INCONCLUSIVE;
		}
	}

	reapStaleRuns(cwd, RUN_PREFIX, "base", "red-on-base");
	const runRoot = realpathSync(claimScratchDir(SCRATCH_DIR_ROOT, RUN_PREFIX));
	const worktree = join(runRoot, "base");
	// Each side gets its own empty tmp and home: a file HEAD leaves in its tmp
	// must not red the base run, or a regression reads as RED-ON-BASE (#5884).
	const tmps = {
		head: join(runRoot, "head-tmp"),
		base: join(runRoot, "base-tmp"),
	};
	const homes = {
		head: join(runRoot, "head-home"),
		base: join(runRoot, "base-home"),
	};
	for (const dir of [...Object.values(tmps), ...Object.values(homes)])
		mkdirSync(dir);
	const envFor = (side) => ({
		...process.env,
		TMPDIR: tmps[side],
		...scratchHomeEnv(homes[side]),
		// The caller's project data stays out of both sides (#5870 T3).
		PILENS_DATA_DIR: join(homes[side], ".pilens-data"),
		PI_LENS_TEST_MAX_WORKERS: "6",
	});

	let added = false;
	const runner = createGroupRunner();
	const run = runner.run;

	// HEAD is the caller's own checkout: its `dist/` is the caller's to build
	// (lane-check does when it is stale). The base tree is this tool's, and cut
	// with no `dist/`, so a test that imports it failed to load there with an
	// error unlike HEAD's real one (#6062).
	const build = (cwdOfTree, side) =>
		run("npm", ["run", "build"], { cwd: cwdOfTree, env: envFor(side) });

	let reportCount = 0;
	async function runTests(cwdOfTree, side, testFiles) {
		reportCount += 1;
		const outputFile = join(runRoot, `report-${reportCount}.json`);
		const vitestArgs = [
			"run",
			"--reporter=json",
			`--outputFile=${outputFile}`,
			...testFiles,
		];
		const options = { cwd: cwdOfTree, env: envFor(side) };
		const result = testCommand?.endsWith(".mjs")
			? await run(process.execPath, [testCommand, ...vitestArgs], options)
			: await run(
					testCommand ?? resolve(cwdOfTree, "node_modules/.bin/vitest"),
					vitestArgs,
					options,
				);
		const report = readReport(outputFile);
		const failed = report ? failedTestIds(report, cwdOfTree) : [];
		const loadErrors = report ? suiteLoadErrors(report, cwdOfTree) : {};
		// A red with no failing test to name (no report, a signal, an unhandled
		// error) cannot be attributed to either side.
		const broken = !report || (result.status !== 0 && !failed.length);
		return {
			failed,
			loadErrors,
			broken,
			status: result.status,
			output: result.output,
		};
	}

	try {
		console.log(`HEAD ${headSha}`);
		console.log(`BASE ${base} ${baseSha}`);

		const headBuild = await build(cwd, "head");
		if (headBuild.status !== 0) {
			console.error(
				`red-on-base: HEAD build failed (status ${headBuild.status}); fix the build first.\n${tail(headBuild.output)}`,
			);
			return EXIT.BUILD;
		}
		added = true;
		if (
			materializeTree({
				cwd,
				worktree,
				sha: baseSha,
				tarFile: join(runRoot, "base.tar"),
				ref: base,
				tool: "red-on-base",
				label: "base tree",
			}) === "archive"
		)
			console.log("BASE-TREE git-archive");
		symlinkSync(
			resolve(cwd, "node_modules"),
			join(worktree, "node_modules"),
			"dir",
		);
		const baseBuild = await buildTree(run, {
			cwd: worktree,
			env: envFor("base"),
		});
		if (baseBuild.status !== 0) {
			console.error(
				`red-on-base: base build failed (status ${baseBuild.status}) at ${baseSha}.\n${tail(baseBuild.output)}`,
			);
			return EXIT.BUILD;
		}

		const headRuns = [];
		for (let attempt = 0; attempt < repeat; attempt += 1)
			headRuns.push(await runTests(cwd, "head", files));
		// A file the change adds does not exist on base: that is "no such test",
		// not a red (vitest would exit 1 on it).
		const baseFiles = files.filter((file) => existsSync(join(worktree, file)));
		const baseRun = baseFiles.length
			? await runTests(worktree, "base", baseFiles)
			: { failed: [], broken: false };

		const broken = [
			...headRuns.map((headRun, index) => [`HEAD run ${index + 1}`, headRun]),
			["base run", baseRun],
		].filter(([, result]) => result.broken);
		if (broken.length) {
			for (const [name, result] of broken)
				console.log(
					`${name}: no per-test report (status ${result.status}); cannot attribute.\n${tail(result.output)}`,
				);
			console.log("VERDICT: INCONCLUSIVE");
			return EXIT.INCONCLUSIVE;
		}

		const result = decideVerdict({ head: headRuns, base: baseRun });
		for (const test of result.tests)
			console.log(
				`${test.verdict}  ${test.id}${test.detail ? ` (${test.detail})` : ""}`,
			);
		if (result.verdict === "INCONCLUSIVE") {
			if (
				result.tests.some((test) =>
					test.detail?.startsWith("suite failed to load"),
				)
			)
				console.log(LOAD_FAILURE_MESSAGE);
			if (
				result.tests.some(
					(test) => !test.detail?.startsWith("suite failed to load"),
				)
			)
				console.log(HEAD_GREEN_MESSAGE);
		}
		if (result.verdict === "ALL-GREEN")
			console.log(
				"Nothing failed on HEAD or base; the red was not reproduced. Not evidence of unrelated.",
			);
		console.log(`VERDICT: ${result.verdict}`);
		return (
			{
				"CAUSED-BY-CHANGE": EXIT.CAUSED,
				INCONCLUSIVE: EXIT.INCONCLUSIVE,
			}[result.verdict] ?? EXIT.OK
		);
	} catch (error) {
		if (error instanceof Interrupted) return 128 + runner.interrupted();
		console.error(`red-on-base: ${error.message}`);
		return EXIT.INCONCLUSIVE;
	} finally {
		runner.dispose();
		if (added) removeWorktree(cwd, worktree, "red-on-base");
		rmSync(runRoot, { recursive: true, force: true });
		if (lock) await lock.release();
	}
}

if (isMainModule(import.meta.url)) process.exitCode = await main();
