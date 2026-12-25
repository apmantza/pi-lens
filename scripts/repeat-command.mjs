#!/usr/bin/env node
/**
 * Run one command N times and report how many runs passed and failed (#5944,
 * from #5970). `windows-repeat-probe.yml` measures a flake's rate with it: a
 * failing run is a data point, so every one of the N runs happens, the summary
 * names the counts of all of them, and the exit code is 1 when any failed.
 *
 *   node scripts/repeat-command.mjs --repeat=20 --log-dir=<dir> --label=<text> \
 *     [--run-timeout-minutes=15] -- <command> [args...]
 *
 * Each run's output goes to `<log-dir>/run-<i>.log`; the summary goes to
 * `<log-dir>/summary.txt`, to stdout, and to `$GITHUB_STEP_SUMMARY` when set.
 *
 * A run past the per-run limit is a FAIL, has its process tree killed and ends
 * the repeats: a hung run left the job no log at all (#6561).
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isMainModule } from "./lib/is-main-module.mjs";
import { windowsExe } from "./lib/process-scan.mjs";

/**
 * Run `runOnce(i)` for i = 1..repeat. It returns
 * `{ status, error?, timedOut? }`; a run passes only when it exited zero
 * without a spawn error or a timeout. A failing run does not stop the loop: the
 * point is the rate over all `repeat` runs. A timed-out run does.
 */
export async function repeatRuns({ repeat, runOnce, label = "command" }) {
	const lines = [];
	let passed = 0;
	let failed = 0;
	for (let i = 1; i <= repeat; i++) {
		const { status, error, timedOut } = await runOnce(i);
		const failedRun = status !== 0 || Boolean(error) || Boolean(timedOut);
		if (!failedRun) {
			passed++;
			lines.push(`run ${i}/${repeat}: PASS`);
		} else {
			failed++;
			const why = timedOut ? "no end within the limit" : `exit ${status}`;
			lines.push(`run ${i}/${repeat}: FAIL (${why})`);
		}
		if (timedOut) {
			lines.push(`stopped after run ${i}: a hung run ends the repeats`);
			break;
		}
	}
	lines.push(`${label}: passed=${passed} failed=${failed} of ${repeat}`);
	return { passed, failed, lines };
}

/** Kill `child` and everything it started. */
function killTree(child) {
	if (process.platform === "win32") {
		spawnSync(
			windowsExe("taskkill.exe"),
			["/F", "/T", "/PID", `${child.pid}`],
			{
				windowsHide: true,
			},
		);
		return;
	}
	try {
		// The child leads its own group (`detached` below).
		process.kill(-child.pid, "SIGKILL");
	} catch {
		// The group is already gone.
	}
}

/**
 * Run `command` once with its output going straight to `logPath`, and kill its
 * process tree when it has not ended after `timeoutMs` or when this process is
 * told to stop: the child's own group gets no Ctrl-C from the terminal.
 */
export function runCommand({ command, logPath, timeoutMs }) {
	return new Promise((resolve) => {
		let timedOut = false;
		let error;
		const log = fs.openSync(logPath, "a");
		const child = spawn(command[0], command.slice(1), {
			stdio: ["ignore", log, log],
			detached: process.platform !== "win32",
		});
		const timer = setTimeout(() => {
			timedOut = true;
			killTree(child);
			fs.writeSync(
				log,
				`\nrepeat-command: no end after ${timeoutMs} ms, killed\n`,
			);
		}, timeoutMs);
		const stop = () => {
			killTree(child);
			process.exit(130);
		};
		process.once("SIGINT", stop).once("SIGTERM", stop);
		child.on("error", (err) => {
			error = err;
			fs.writeSync(log, `\n${err.message}\n`);
		});
		child.on("close", (status) => {
			clearTimeout(timer);
			process.off("SIGINT", stop).off("SIGTERM", stop);
			fs.closeSync(log);
			resolve({ status, error, timedOut });
		});
	});
}

/** The longest delay a Node timer takes; a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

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
		timeoutMs: Number(flag("run-timeout-minutes") ?? 15) * 60_000,
		command,
	};
}

async function main() {
	const { repeat, logDir, label, command, timeoutMs } = parse(
		process.argv.slice(2),
	);
	if (
		!Number.isInteger(repeat) ||
		repeat < 1 ||
		!logDir ||
		!command.length ||
		!(timeoutMs > 0 && timeoutMs <= MAX_TIMER_MS)
	) {
		console.error(
			"usage: repeat-command.mjs --repeat=<n> --log-dir=<dir> [--label=<text>] [--run-timeout-minutes=<n>] -- <command> [args...]",
		);
		process.exit(2);
	}
	fs.mkdirSync(logDir, { recursive: true });
	const result = await repeatRuns({
		repeat,
		label,
		async runOnce(i) {
			const run = await runCommand({
				command,
				logPath: path.join(logDir, `run-${i}.log`),
				timeoutMs,
			});
			// Live progress: a long probe must not be silent until the end.
			const failed = run.status !== 0 || Boolean(run.error) || run.timedOut;
			console.log(`run ${i}/${repeat}: ${failed ? "FAIL" : "PASS"}`);
			return run;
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

if (isMainModule(import.meta.url)) await main();
