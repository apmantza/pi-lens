#!/usr/bin/env node
/**
 * One cell of the install matrix (#6481): install pi-lens the way a user does
 * (`pi install`, with `npmCommand` set to the package manager) and judge the
 * install. Recurrence: 4.7.0 shipped with a 7-9 s first start (#6473) and two
 * commands that crash at launch (#6480) under green CI, which tested layouts no
 * user gets.
 *
 *   install    pi's installer exits 0 and puts pi-lens in the agent dir
 *   host       no host package resolves from the installed tree
 *   selftest   the installed `install-selftest.mjs` passes
 *   start      first start, second start and peak memory within the budget,
 *              with pi's own start printed beside them
 *   commands   every `package.json` `bin` command runs
 *
 * Usage:
 *   node scripts/install-cell.mjs --pm npm|pnpm|bun --pi <pi cli.js>
 *     --source <tarball.tgz|x.y.z> --work <empty dir>
 *     [--expected-tools <json>]
 *   With `--installed <agent dir>` in place of `--source`, judge only the start
 *   and the commands of what is installed there (post-publish-check.mjs).
 * Exit 0 = every check passed; 1 = a check failed; 2 = usage error.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { runInstalledCommands } from "./installed-commands.mjs";
import { HOST_PROVIDED_PACKAGES } from "./lib/host-provided-deps.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { scratchHomeEnv } from "./lib/scratch-home-env.mjs";
import {
	median,
	sampleStarts,
	startBudgetFailures,
} from "./rpc-load-check.mjs";

/**
 * What a start may cost on a runner of each platform: the first and second
 * start in ms and the first start's peak memory in MB. The measured values and
 * the runs they came from are in the #6481 PR body.
 */
export const START_BUDGETS = Object.freeze({
	linux: { ms: 3000, peakMb: 600 },
	darwin: { ms: 4000, peakMb: 600 },
	win32: { ms: 5000, peakMb: 600 },
});

/** Host packages that resolve from `packageDir`, with where they were found. */
export function resolvableHostPackages(packageDir) {
	const found = [];
	const searchRoots = [packageDir, fs.realpathSync(packageDir)];
	for (const name of HOST_PROVIDED_PACKAGES) {
		const dirs = searchRoots.flatMap(
			(from) =>
				createRequire(path.join(from, "package.json")).resolve.paths(name) ??
				[],
		);
		const hit = dirs.find((dir) =>
			fs.existsSync(path.join(dir, name, "package.json")),
		);
		if (hit) found.push(`${name} at ${path.join(hit, name)}`);
	}
	return found;
}

/** The reasons these starts break the budget of `platform`; empty when they hold. */
export function cellBudgetFailures(rounds, platform) {
	const budget = START_BUDGETS[platform];
	if (!budget) return [`no start budget for platform ${platform}`];
	const failures = startBudgetFailures(rounds, budget.ms);
	const peaks = rounds.map((r) => r.peakKb).filter(Boolean);
	// The median of the measured rounds; none at all blocks (one of three was
	// lost on Windows, run 51080043171).
	if (peaks.length === 0) failures.push("peak memory was not measured");
	else if (median(peaks) > budget.peakMb * 1024)
		failures.push(
			`peak memory ${Math.round(median(peaks) / 1024)} MB, budget ${budget.peakMb} MB`,
		);
	return failures;
}

const typical = (rounds, key) =>
	median(rounds.map((r) => r[key]).filter(Boolean));
const summary = (rounds) => ({
	firstMs: typical(rounds, "first"),
	secondMs: typical(rounds, "second"),
	peakMb: Math.round(typical(rounds, "peakKb") / 1024),
});

const describeStart = (m) =>
	m
		? `first ${m.firstMs} ms, second ${m.secondMs} ms, peak ${m.peakMb} MB`
		: "not measured";

/**
 * The starts and the commands of an installed package, shared with
 * `post-publish-check.mjs`. `agentDir` is the pi agent dir the install went
 * into. Returns the failures and prints one `MEASURED` line.
 */
export async function judgeInstalled({
	label,
	packageDir,
	agentDir,
	pi,
	work,
	expectedTools,
}) {
	const failures = [];
	let alone;
	let withLens;
	const ambient = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		alone = summary(await sampleStarts(pi, { bare: true }));
		const rounds = await sampleStarts(pi, {});
		withLens = summary(rounds);
		failures.push(...cellBudgetFailures(rounds, process.platform));
	} catch (error) {
		failures.push(`start: ${String(error?.message ?? error).slice(0, 600)}`);
	} finally {
		if (ambient === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = ambient;
	}
	const line = `${process.platform} ${label}: pi-lens ${describeStart(withLens)}; pi alone ${describeStart(alone)}`;
	console.log(`MEASURED ${line}`);
	if (process.env.GITHUB_STEP_SUMMARY)
		fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n\n`);
	const home = path.join(work, "command-home");
	fs.mkdirSync(home, { recursive: true });
	failures.push(
		...(await runInstalledCommands(packageDir, work, {
			env: {
				...process.env,
				...scratchHomeEnv(home, path.join(home, ".pi-lens")),
				PI_LENS_DISABLE_LSP_INSTALL: "1",
			},
			expectedTools,
		})),
	);
	return failures;
}

export async function runCell({ pm, pi, source, work, expectedTools }) {
	const root = path.resolve(work);
	const home = path.join(root, "home");
	const agentDir = path.join(home, ".pi", "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentDir, "settings.json"),
		JSON.stringify({ npmCommand: [pm] }),
	);
	// The tarball this run packed, or a published version.
	const spec = source.endsWith(".tgz")
		? `npm:pi-lens@file:${path.resolve(source).replaceAll("\\", "/")}`
		: `npm:pi-lens@${source}`;
	console.log(`pi install ${spec} (npmCommand ${pm})`);
	const installed = spawnSync(process.execPath, [pi, "install", spec], {
		cwd: root,
		env: {
			...process.env,
			...scratchHomeEnv(home),
			PI_CODING_AGENT_DIR: agentDir,
		},
		stdio: ["ignore", "inherit", "inherit"],
		timeout: 8 * 60 * 1000,
	});
	const packageDir = path.join(agentDir, "npm", "node_modules", "pi-lens");
	if (installed.status !== 0 || !fs.existsSync(packageDir))
		return [`pi install failed: exit ${installed.status}`];
	const failures = resolvableHostPackages(packageDir).map(
		(hit) => `host package resolves from the install: ${hit}`,
	);
	const selftest = spawnSync(
		process.execPath,
		[path.join(packageDir, "scripts", "install-selftest.mjs"), "--allow-soft"],
		{ cwd: root, encoding: "utf8", timeout: 2 * 60 * 1000 },
	);
	console.log(`${selftest.stdout ?? ""}${selftest.stderr ?? ""}`);
	if (selftest.status !== 0)
		failures.push(`install-selftest failed: exit ${selftest.status}`);
	failures.push(
		...(await judgeInstalled({
			label: pm,
			packageDir,
			agentDir,
			pi,
			work: root,
			expectedTools,
		})),
	);
	return failures;
}

/**
 * The pi script the cell runs under node. A bare name is looked up on PATH, as
 * a shell would; anything else is a path. An npm `.bin` link resolves to the
 * script behind it.
 */
export function resolvePi(pi, env = process.env) {
	if (/[\\/]/.test(pi)) return fs.realpathSync(pi);
	for (const dir of (env.PATH ?? "").split(path.delimiter)) {
		const file = path.join(dir, pi);
		if (dir && fs.existsSync(file) && fs.statSync(file).isFile())
			return fs.realpathSync(file);
	}
	throw new Error(`${pi} is not on PATH`);
}

export async function main(argv) {
	const args = {};
	for (let i = 0; i < argv.length; i += 2)
		args[argv[i].replace(/^--/, "")] = argv[i + 1];
	if (
		!["npm", "pnpm", "bun"].includes(args.pm) ||
		!args.pi ||
		!(args.source || args.installed) ||
		!args.work
	) {
		console.error(
			"usage: install-cell.mjs --pm npm|pnpm|bun --pi <pi cli.js> --source <tgz|x.y.z> --work <dir> [--expected-tools <json>]",
		);
		return 2;
	}
	const pi = resolvePi(args.pi);
	const work = path.resolve(args.work);
	const expectedTools = args["expected-tools"]
		? JSON.parse(fs.readFileSync(args["expected-tools"], "utf8"))
		: undefined;
	const failures = args.installed
		? await judgeInstalled({
				label: args.pm,
				packageDir: path.join(args.installed, "npm", "node_modules", "pi-lens"),
				agentDir: args.installed,
				pi,
				work,
				expectedTools,
			})
		: await runCell({
				pm: args.pm,
				pi,
				source: args.source,
				work,
				expectedTools,
			});
	for (const f of failures) console.log(`FAIL: ${f}`);
	console.log(failures.length ? "install cell FAILED" : "install cell PASSED");
	if (failures.length && process.env.GITHUB_STEP_SUMMARY)
		fs.appendFileSync(
			process.env.GITHUB_STEP_SUMMARY,
			`${failures.map((f) => `- FAIL: ${f}`).join("\n")}\n`,
		);
	return failures.length ? 1 : 0;
}

if (isMainModule(import.meta.url)) {
	main(process.argv.slice(2)).then(
		(code) => process.exit(code),
		(error) => {
			console.log(`ERROR: ${error?.stack ?? error}`);
			process.exit(1);
		},
	);
}
