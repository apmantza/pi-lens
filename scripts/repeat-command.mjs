#!/usr/bin/env node
/**
 * Run one command N times and report how many runs passed and failed (#5944,
 * from #5970). `windows-repeat-probe.yml` measures a flake's rate with it: a
 * failing run is a data point, so every one of the N runs happens, the summary
 * names the counts of all of them, and the exit code is 1 when any failed.
 *
 *   node scripts/repeat-command.mjs --repeat=20 --log-dir=<dir> --label=<text> \
 *     -- <command> [args...]
 *
 * Each run's output goes to `<log-dir>/run-<i>.log`; the summary goes to
 * `<log-dir>/summary.txt`, to stdout, and to `$GITHUB_STEP_SUMMARY` when set.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isMainModule } from "./lib/is-main-module.mjs";

/**
 * Run `runOnce(i)` for i = 1..repeat. It returns `{ status, output, error? }`; a
 * run passes only when it exited zero without a spawn error. Never stops early:
 * the whole point is the rate over all `repeat` runs.
 */
export function repeatRuns({ repeat, runOnce, label = "command" }) {
	const lines = [];
	const logs = [];
	let passed = 0;
	let failed = 0;
	for (let i = 1; i <= repeat; i++) {
		const { status, output, error } = runOnce(i);
		const failedRun = status !== 0 || Boolean(error);
		logs.push(output);
		if (!failedRun) {
			passed++;
			lines.push(`run ${i}/${repeat}: PASS`);
		} else {
			failed++;
			lines.push(`run ${i}/${repeat}: FAIL (exit ${status})`);
		}
	}
	lines.push(`${label}: passed=${passed} failed=${failed} of ${repeat}`);
	return { passed, failed, lines, logs };
}

function parse(argv) {
	const split = argv.indexOf("--");
	const flags = split < 0 ? argv : argv.slice(0, split);
	const command = split < 0 ? [] : argv.slice(split + 1);
	const flag = (name) =>
		flags.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
	return {
		repeat: Number(flag("repeat")),
		logDir: flag("log-dir"),
		label: flag("label") ?? command.join(" "),
		command,
	};
}

function main() {
	const { repeat, logDir, label, command } = parse(process.argv.slice(2));
	if (!Number.isInteger(repeat) || repeat < 1 || !logDir || !command.length) {
		console.error(
			"usage: repeat-command.mjs --repeat=<n> --log-dir=<dir> [--label=<text>] -- <command> [args...]",
		);
		process.exit(2);
	}
	fs.mkdirSync(logDir, { recursive: true });
	const result = repeatRuns({
		repeat,
		label,
		runOnce(i) {
			const run = spawnSync(command[0], command.slice(1), {
				encoding: "utf8",
				maxBuffer: 64 * 1024 * 1024,
			});
			const output = `${run.stdout ?? ""}${run.stderr ?? ""}${run.error ? `\n${run.error.message}\n` : ""}`;
			fs.writeFileSync(path.join(logDir, `run-${i}.log`), output);
			// Live progress: a long probe must not be silent until the end.
			const failed = run.status !== 0 || Boolean(run.error);
			console.log(`run ${i}/${repeat}: ${failed ? "FAIL" : "PASS"}`);
			return { status: run.status, output, error: run.error };
		},
	});
	const summary = `${result.lines.join("\n")}\n`;
	fs.writeFileSync(path.join(logDir, "summary.txt"), summary);
	console.log(summary);
	if (process.env.GITHUB_STEP_SUMMARY)
		fs.appendFileSync(
			process.env.GITHUB_STEP_SUMMARY,
			`### Windows repeat probe\n\n\`\`\`\n${summary}\`\`\`\n`,
		);
	process.exit(result.failed > 0 ? 1 : 0);
}

if (isMainModule(import.meta.url)) main();
