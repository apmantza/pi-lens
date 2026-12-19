import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { appendFileSync, existsSync } from "node:fs";

const out = process.env.SPAWN_TRACE;
const epoch = Date.now();

function log(row) {
	appendFileSync(
		out,
		`${JSON.stringify({
			time: new Date().toISOString(),
			ms: Date.now() - epoch,
			host: process.pid,
			...row,
		})}\n`,
	);
}

log({ kind: "preload", version: process.version });

const restrictProcessTable = process.env.SPAWN_TRACE_RESTRICT_PROCESS_TABLE === "1";
const emptyProcess = existsSync("/bin/true")
	? "/bin/true"
	: existsSync("/usr/bin/true")
		? "/usr/bin/true"
		: undefined;

const originalSpawn = cp.ChildProcess.prototype.spawn;
cp.ChildProcess.prototype.spawn = function (options) {
	log({
		kind: "spawn",
		file: options.file,
		args: options.args,
		stack: new Error().stack,
	});
	// The witness keeps the 30 s backstop in its 32 s budget, but the real
	// Linux process table belongs to the host. A fixture preload boundary
	// answers the scanner's ps query with an empty table so the sweep still
	// starts (and is counted) without any destructive candidate; no pid is
	// invented.
	const file = options?.file ?? "";
	const isProcessScan =
		restrictProcessTable &&
		(/^(?:.*[\\/])?ps(?:\.exe)?$/i.test(String(file)) ||
			/^(?:.*[\\/])?(?:cmd(?:\.exe)?|powershell\.exe)$/i.test(String(file)));
	const spawnOptions =
		isProcessScan && emptyProcess
			? { ...options, file: emptyProcess, args: [emptyProcess] }
			: options;
	const result = originalSpawn.call(this, spawnOptions);
	log({ kind: "child", pid: this.pid, file: options.file });
	this.once("exit", (code, signal) =>
		log({ kind: "exit", pid: this.pid, code, signal }),
	);
	return result;
};

for (const key of ["spawnSync", "execFileSync", "execSync"]) {
	const original = cp[key];
	cp[key] = function (...args) {
		log({ kind: key, args: args.slice(0, 2), stack: new Error().stack });
		return original.apply(this, args);
	};
}

syncBuiltinESMExports();
