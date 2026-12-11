// #5985: a host process for the owned-group ledger cases.
//
// It runs one runner through the built `safeSpawnAsync`, the production seam.
// The runner is a shell that starts one group member and then behaves as
// `mode` says. The member ignores SIGTERM and has its stdio closed, so only a
// group SIGKILL ends it: it stands for an MSBuild node or a build server that
// outlives the tool that started it.
//
// argv: mode, dir, [projectRoot]. The runner writes `leader.pid` and
// `member.pid` into `dir`; the host writes `ready` once the case's state is
// set, then exits or waits as the mode says. Every runner mode registers the
// host first, so its registry row exists for the case to read (#5699 F2).
//
// - `success-exit`: the leader exits 0 at once; the host exits when the
//   result arrives (L2).
// - `timeout-exit`: the leader runs until the 300 ms timeout's SIGTERM ends
//   it; the host exits as soon as the result arrives, inside the 1 s
//   escalation window (L3).
// - `untagged-exit`: registers the host; the member drops the owner tag, and
//   the host exits once the result arrives and its writes settle (F1: a group
//   no member of which carries this host's tag is never signalled).
// - `success-wait`: registers the host, the leader exits 0, the registry
//   writes settle, then the host waits to be SIGKILLed (L4, leader gone
//   before the host dies).
// - `inflight-wait`: registers the host; the leader is still running when the
//   host waits to be SIGKILLed, and exits by itself 1.5 s later (L4, leader
//   gone after the host dies).
// - `lsp-wait`: registers the host and starts a language server through the
//   built `launchLSP` and `createLSPClient`: `stubborn-lsp-server.mjs`, which
//   answers `initialize`, leaves a deaf member in its group and exits. Once
//   the leader's exit is seen and the registry writes settle, the host waits
//   to be SIGKILLed (L4 for an LSP child: the row outlives the leader).
// - `lsp-release`: as `lsp-wait`, and `ready` says whether the server's row
//   is listed. The test then ends the member and writes `go`; the host runs
//   one more command (any spawn retires the held groups that are gone),
//   settles, writes `done` with the row's state again, and exits.
// - `sweep`: the next host's start: run `sweepOrphans` once, then exit.
// - `walk-fails-leader`, `walk-fails-exit`, `walk-fails-sigterm` (#5985 r3):
//   register the host and run the `success-exit` runner while
//   `fs.readdirSync("/proc")` fails with EMFILE, as under descriptor
//   exhaustion: from the start (the runner's exit listener walks), or only
//   once the group is held, before `process.exit(0)` or a SIGTERM to itself
//   (the exit and signal handlers walk). `ready` carries the run's records.
//   The last two then launch a language server through `launchLSP`, a
//   second held group whose leader runs, and write `server.pid`.
//
// Every member exits by itself after 60 s (120 s for the LSP one), so a
// failed case cannot leave it running for longer.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [mode, dir, root] = process.argv.slice(2);
const clients = new URL("../../clients/", import.meta.url);
const { safeSpawnAsync } = await import(new URL("safe-spawn.js", clients).href);
const registry = await import(new URL("instance-registry.js", clients).href);
const { sweepOrphans } = await import(
	new URL("instance-reaper.js", clients).href
);

const member = `(trap '' TERM; exec sleep 60) </dev/null >/dev/null 2>&1 & echo $! > "$1/member.pid"`;
// F1: the member drops the owner tag, as a foreign group on the reused
// number of an emptied held group carries none of this host's.
const untaggedMember = `(trap '' TERM; exec env -u PI_LENS_OWNER sleep 60) </dev/null >/dev/null 2>&1 & echo $! > "$1/member.pid"`;
const LEADERS = {
	"success-exit": "echo ok",
	"untagged-exit": "echo ok",
	"timeout-exit": "exec sleep 60",
	"success-wait": "echo ok",
	"inflight-wait": "sleep 1.5",
};

function ready(extra = {}) {
	fs.writeFileSync(
		path.join(dir, "ready"),
		JSON.stringify({ host: process.pid, ...extra }),
	);
}

if (mode.startsWith("walk-fails-")) {
	await runWithFailingWalk(mode.slice("walk-fails-".length));
} else if (mode === "sweep") {
	// A real host outlives its start-time sweep; the reaper's own timers and
	// probe children are unref'd, so hold the loop open until it is done.
	const hold = setInterval(() => {}, 1000);
	await sweepOrphans();
	clearInterval(hold);
	ready();
	process.exit(0);
} else if (mode === "lsp-wait" || mode === "lsp-release") {
	await runLanguageServer();
} else {
	await runRunner(LEADERS[mode]);
}

async function runLanguageServer() {
	// The client unrefs its child and pipes; a host runs on regardless.
	setInterval(() => {}, 1000);
	const { launchLSP } = await import(new URL("lsp/launch.js", clients).href);
	const { createLSPClient } = await import(
		new URL("lsp/client.js", clients).href
	);
	await registry.registerInstance(root);
	const server = fileURLToPath(
		new URL("./stubborn-lsp-server.mjs", import.meta.url),
	);
	const handle = await launchLSP(
		process.execPath,
		[
			server,
			path.join(dir, "server.pid"),
			"--orphan-member",
			path.join(dir, "member.pid"),
		],
		{ cwd: root },
	);
	fs.writeFileSync(path.join(dir, "leader.pid"), String(handle.pid));
	const exited = new Promise((resolve) => handle.process.once("exit", resolve));
	await createLSPClient({ serverId: "rust", process: handle, root });
	await exited;
	await registry.settleRegistryWritesBeforeExit();
	ready({ rowListed: rowListed(handle.pid) });
	if (mode !== "lsp-release") return;
	await waitForFile(path.join(dir, "go"));
	await safeSpawnAsync("/bin/true", [], {
		resourceLabel: "owned-group-5985",
		cooldown: false,
	});
	await registry.settleRegistryWritesBeforeExit();
	fs.writeFileSync(
		path.join(dir, "done"),
		JSON.stringify({ rowListed: rowListed(handle.pid) }),
	);
	process.exit(0);
}

async function runWithFailingWalk(at) {
	const listProc = fs.readdirSync;
	const failWalk = () => {
		fs.readdirSync = (target, ...rest) => {
			if (target !== "/proc") return listProc.call(fs, target, ...rest);
			const error = new Error("EMFILE: too many open files, scandir '/proc'");
			error.code = "EMFILE";
			throw error;
		};
	};
	await registry.registerInstance(root);
	if (at === "leader") failWalk();
	const result = await safeSpawnAsync(
		"/bin/sh",
		["-c", `echo $$ > "$1/leader.pid"; ${member}; echo ok`, "sh", dir],
		{ timeout: 30_000, resourceLabel: "owned-group-5985", cooldown: false },
	);
	await registry.settleRegistryWritesBeforeExit();
	const { getDegradationSummary } = await import(
		new URL("degradation-ledger.js", clients).href
	);
	ready({
		status: result.status,
		records: Object.fromEntries(
			getDegradationSummary()
				.filter((row) =>
					["held-group-outlived-leader", "process-group-walk-failed"].includes(
						row.kind,
					),
				)
				.map((row) => [row.kind, row.count]),
		),
	});
	if (at === "leader") process.exit(0);
	// A second held group, whose leader runs: the handlers judge it by its
	// own /proc entry, after the runner's group, with no walk.
	const { launchLSP } = await import(new URL("lsp/launch.js", clients).href);
	const server = await launchLSP("/bin/sh", ["-c", "exec sleep 60"], {
		cwd: root,
	});
	fs.writeFileSync(path.join(dir, "server.pid"), String(server.pid));
	failWalk();
	if (at === "sigterm") {
		process.kill(process.pid, "SIGTERM");
		setInterval(() => {}, 1000);
		return;
	}
	process.exit(0);
}

function rowListed(pid) {
	const file = path.join(process.env.PI_LENS_HOME, "instances.json");
	const { instances } = JSON.parse(fs.readFileSync(file, "utf8"));
	return instances.some((e) => e.lspChildren.some((c) => c.pid === pid));
}

async function runRunner(leader) {
	if (leader === undefined) throw new Error(`unknown mode ${mode}`);
	const untagged = mode === "untagged-exit";
	// Every runner mode registers the host: the registration arms the exit
	// removal and writes the row the L2/L3 pins read (#5699 F2). A host runs on
	// regardless. On macOS nothing here kept the loop alive while the
	// registration was pending, so the process exited with its top-level await
	// unsettled, before any runner started (#5699, the macOS leg of
	// `Install test`; the LSP path holds the loop the same way).
	setInterval(() => {}, 1000);
	await registry.registerInstance(root);
	const script = `echo $$ > "$1/leader.pid"; ${untagged ? untaggedMember : member}; ${leader}`;
	const run = safeSpawnAsync("/bin/sh", ["-c", script, "sh", dir], {
		timeout: mode === "timeout-exit" ? 300 : 30_000,
		resourceLabel: "owned-group-5985",
		cooldown: false,
	});
	if (mode === "inflight-wait") {
		// The row lands while the leader runs; the host dies before it exits.
		const leaderPid = await waitForFile(path.join(dir, "leader.pid"));
		await waitForRow(Number(leaderPid));
		ready();
		setInterval(() => {}, 1000);
		return;
	}
	const result = await run;
	if (mode === "success-wait") {
		await registry.settleRegistryWritesBeforeExit();
		ready({ status: result.status });
		setInterval(() => {}, 1000);
	} else {
		await registry.settleRegistryWritesBeforeExit();
		ready({ status: result.status, failure: result.failure ?? null });
		process.exit(0);
	}
}

/**
 * Poll `read` until it returns a value, against a real-clock deadline widened
 * by the lane's `PI_LENS_TEST_TIMEOUT_SCALE` (tests/support/test-timeout-scale.ts,
 * restated: a fixture cannot import TypeScript). A read that throws has not
 * landed yet.
 */
async function pollUntil(read, what) {
	const scale = Number(process.env.PI_LENS_TEST_TIMEOUT_SCALE ?? "1");
	const deadline =
		Date.now() + 15_000 * (Number.isFinite(scale) && scale > 0 ? scale : 1);
	while (Date.now() < deadline) {
		try {
			const value = read();
			if (value) return value;
		} catch {
			// not written yet
		}
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`${what} never landed`);
}

function waitForFile(file) {
	return pollUntil(() => fs.readFileSync(file, "utf8").trim(), file);
}

function waitForRow(pid) {
	const file = path.join(process.env.PI_LENS_HOME, "instances.json");
	return pollUntil(
		() => rowListed(pid) || undefined,
		`the row for ${pid} in ${file}`,
	);
}
