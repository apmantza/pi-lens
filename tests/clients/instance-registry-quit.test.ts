// flake-shape: elapsed-time-assertion — #6081 compares natural process exit against the prior referenced 2s timer; an in-process fake clock cannot measure child liveness.
// flake-shape: real-process-spawn — only a separate Node process can prove that quit leaves no referenced timer and that its real exit listener removes the durable row.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { readNdjsonRows } from "../support/ndjson-rows.js";
import { removeTempDirSync } from "./test-utils.js";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) removeTempDirSync(dir);
});

// #6081: exercise the built registry and physical exit, including a cold
// non-Linux process identity cache. Every spawn after quit is forbidden.
function runQuit(
	cache: "warm" | "cold",
	mode:
		| "ordinary"
		| "listener"
		| "expired"
		| "stalled"
		| "queued"
		| "none"
		| "queued-heartbeat"
		| "peer"
		| "child-identity"
		| "foreign-identity"
		| "already-removed"
		| "own-hold"
		| "write-fails",
) {
	const home = fs.mkdtempSync(
		path.join(os.tmpdir(), "pi-lens-registry-quit-6081-"),
	);
	dirs.push(home);
	const registryUrl = pathToFileURL(
		path.resolve("clients/instance-registry.js"),
	).href;
	const tailUrl = pathToFileURL(
		path.resolve("clients/instance-registry-tail.js"),
	).href;
	const child = spawnSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`
		import fs from 'node:fs';
		import path from 'node:path';
		import cp from 'node:child_process';
		import { syncBuiltinESMExports } from 'node:module';
		import * as registry from ${JSON.stringify(registryUrl)};
		import { queueRegistryMutation } from ${JSON.stringify(tailUrl)};
		// r4 F7: production's own spelling, so the fault hooks below match the
		// path the registry passes on every platform.
		const file = path.join(process.env.PI_LENS_HOME, 'instances.json');
		if (${JSON.stringify(cache)} === 'cold') Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
		if (${JSON.stringify(mode)} !== 'none' && ${JSON.stringify(mode)} !== 'queued') await registry.registerInstance(process.cwd());
		if (${JSON.stringify(cache)} === 'cold') {
			// A legacy/unknown-identity row is owned by PID; a stamped foreign
			// row remains protected by isOwnEntry's existing identity rule.
			if (fs.existsSync(file)) { const data=JSON.parse(fs.readFileSync(file)); delete data.instances[0].processStart; fs.writeFileSync(file, JSON.stringify(data)); }
			Object.defineProperty(process, 'platform', { value: 'darwin' });
		}
		if (${JSON.stringify(mode)} === 'foreign-identity') {
			const data=JSON.parse(fs.readFileSync(file));
			data.instances[0].processStart='different-process-start';
			fs.writeFileSync(file,JSON.stringify(data));
		}
		if (${JSON.stringify(mode)} === 'already-removed') registry.deregisterInstance();
		let identityCorrect=true;
		if (${JSON.stringify(mode)} === 'child-identity') {
			const { readProcessStart } = await import(${JSON.stringify(pathToFileURL(path.resolve("clients/process-snapshot.js")).href)});
			const kid=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
			await new Promise(resolve=>kid.once('spawn',resolve));
			try {
				const expected=await readProcessStart(kid.pid,{timeoutMs:1000});
				await registry.recordLspChild({pid:kid.pid, serverId:'real-child', command:process.execPath});
				const row=JSON.parse(fs.readFileSync(file)).instances.find(row=>row.pid===process.pid);
				identityCorrect=expected!==undefined && row.lspChildren.find(child=>child.pid===kid.pid)?.processStart===expected;
			} finally {
				const ended=new Promise(resolve=>kid.once('exit',resolve));
				kid.kill('SIGKILL');
				await ended;
			}
		}
		let spawns=0;
		for (const key of ['spawn','spawnSync','execFile','execFileSync','exec','execSync','fork']) cp[key]=()=>{ spawns++; throw Error('quit spawned '+key); };
		if (${JSON.stringify(mode)} === 'write-fails') {
			// #6081 r3: the rename that publishes the removal is refused, as a
			// Windows sharing violation refuses MoveFileEx.
			const rename=fs.renameSync;
			fs.renameSync=(from,to)=>{ if (to===file) throw Object.assign(Error('EPERM: rename refused'),{code:'EPERM'}); return rename(from,to); };
		}
		syncBuiltinESMExports();
		if (${JSON.stringify(mode)} === 'peer') fs.writeFileSync(file+'.lock', process.ppid+' '+Date.now()+'\\n');
		const started=Date.now();
		let rowBeforeExit;
		process.on('exit', () => console.log(JSON.stringify({ ms:Date.now()-started, spawns, identityCorrect, rowBeforeExit })));
		let release;
		if (${JSON.stringify(mode)} === 'queued' || ${JSON.stringify(mode)} === 'queued-heartbeat') {
			void queueRegistryMutation(()=>new Promise(resolve=>{release=resolve}));
			if (${JSON.stringify(mode)} === 'queued') void registry.registerInstance(process.cwd());
			else void registry.updateHeartbeat();
			await Promise.resolve();
		}
		if (${JSON.stringify(mode)} === 'stalled') void queueRegistryMutation(()=>new Promise(()=>{}));
		if (${JSON.stringify(mode)} === 'own-hold') {
			// #6081 r3: the heartbeat's read of the registry never returns, so
			// this process's own async op holds the registry lock at exit.
			const readFile=fs.promises.readFile;
			let entered;
			const holding=new Promise(resolve=>{entered=resolve});
			fs.promises.readFile=(...args)=>{ if (args[0]===file) { entered(); return new Promise(()=>{}); } return readFile.apply(fs.promises,args); };
			void registry.updateHeartbeat();
			await holding;
			// The quit join's timer is unref'd and the held read is no handle:
			// keep the loop alive until the join gives up, as pi's own handles do.
			setTimeout(()=>{}, 80);
		}
		const deadline=Date.now()+(${JSON.stringify(mode)} === 'expired' ? -1 : ${JSON.stringify(mode)} === 'stalled' || ${JSON.stringify(mode)} === 'peer' || ${JSON.stringify(mode)} === 'own-hold' ? 50 : 500);
		registry.deregisterInstance({processExiting:true, deadlineAt:deadline});
		if (release) release();
		if (${JSON.stringify(mode)} === 'stalled') {
			// Real I/O cadence keeps the outer wait alive briefly. Once this
			// timer ends, an inner 2s exit timer must not hold natural exit.
			setTimeout(()=>{}, 80);
			void registry.settleRegistryWritesBeforeExit();
		} else if (${JSON.stringify(mode)} === 'listener') {
			// #6132 F2: skip the settle join's final-slot removal, so the
			// physical exit listener is the only path that can remove the row.
			rowBeforeExit=JSON.parse(fs.readFileSync(file,'utf8')).instances.some((r)=>r.pid===process.pid);
			process.exit(0);
		} else {
			await registry.settleRegistryWritesBeforeExit();
			// #6132 CodeRabbit DgPcL: read the row after the settle join and
			// before exit, so the ordinary case proves the join removed it.
			rowBeforeExit=fs.existsSync(file) && JSON.parse(fs.readFileSync(file,'utf8')).instances.some((r)=>r.pid===process.pid);
			process.exit(0);
		}
	`,
		],
		{
			env: {
				...process.env,
				HOME: home,
				PI_LENS_HOME: home,
				PILENS_DATA_DIR: home,
				PI_LENS_TEST_MODE: "0",
			},
			encoding: "utf8",
			timeout: 5_000,
		},
	);
	expect(child.error).toBeUndefined();
	expect(child.status, child.stderr).toBe(0);
	const output = JSON.parse(child.stdout.trim());
	expect(output.spawns).toBe(0);
	expect(output.identityCorrect).toBe(true);
	const file = path.join(home, "instances.json");
	const rows = fs.existsSync(file)
		? JSON.parse(fs.readFileSync(file, "utf8")).instances
		: [];
	return {
		home,
		rows,
		ms: output.ms as number,
		rowBeforeExit: output.rowBeforeExit as boolean | undefined,
	};
}

it.each(["warm", "cold"] as const)(
	"removes a %s row in the quit join without spawning (#6081)",
	(cache) => {
		const result = runQuit(cache, "ordinary");
		// The settle join, not the exit listener, removed the row.
		expect(result.rowBeforeExit).toBe(false);
		expect(result.rows).toEqual([]);
		// #6081 r3: a removal that landed records no failed write.
		const sink = readNdjsonRows(path.join(result.home, "latency.log"));
		expect(sink.skipped).toBe(0);
		expect(sink.rows).not.toContainEqual(
			expect.objectContaining({
				metadata: expect.objectContaining({
					kind: "instance-registry-quit-removal-deferred",
				}),
			}),
		);
	},
);

it("removes the row only through the physical exit listener when the settle join is skipped (#6081)", () => {
	// #6132 F2: the ordinary case's settle join removes the row before
	// process.exit, so its assertion cannot prove the exit listener. This
	// child skips the join's removal and reports the row it saw immediately
	// before exit: the parent can then attribute the removal to the listener.
	const result = runQuit("warm", "listener");
	expect(result.rowBeforeExit).toBe(true);
	expect(result.rows).toEqual([]);
});

it.each(["queued", "none"] as const)(
	"leaves %s registration absent at quit (#6081)",
	(mode) => {
		expect(runQuit("cold", mode).rows).toEqual([]);
	},
);

// #6081 r3: an expired quit deadline is a transition with the same state
// update as success. Before, the exit listener kept the row and pi read as a
// crash to the next session (the Windows red, run 49832077960).
it("removes the row at an expired quit deadline when the lock is free (#6081)", () => {
	const result = runQuit("warm", "expired");
	expect(result.rows).toEqual([]);
});

it("allows natural exit after a stalled quit join and removes the row at exit (#6081)", () => {
	const startedAt = Date.now();
	const result = runQuit("cold", "stalled");
	expect(result.rows).toEqual([]);
	const elapsedMs = Date.now() - startedAt;
	expect(elapsedMs).toBeLessThan(1_000);
	const sink = readNdjsonRows(path.join(result.home, "latency.log"));
	expect(sink.skipped).toBe(0);
	expect(sink.rows).toContainEqual(
		expect.objectContaining({
			phase: "degradation_ledger",
			metadata: expect.objectContaining({
				kind: "instance-registry-exit-settle-timeout",
			}),
		}),
	);
});

// #6081 r3: the exit listener runs after the last turn of the event loop, so
// an async op of this process that holds the registry lock takes no further
// JS step. Before, the listener refused that hold and kept the row. r4 F2: a
// rename that op already queued in the thread pool can still land after the
// removal and bring the row back (an accepted residual), so the bypass leaves
// its own record: a row that survives then still names its cause.
it("removes the row at exit while its own heartbeat holds the registry lock (#6081)", () => {
	const result = runQuit("warm", "own-hold");
	expect(result.rowBeforeExit).toBe(true);
	expect(result.rows).toEqual([]);
	const sink = readNdjsonRows(path.join(result.home, "latency.log"));
	expect(sink.skipped).toBe(0);
	expect(sink.rows).toContainEqual(
		expect.objectContaining({
			phase: "degradation_ledger",
			metadata: expect.objectContaining({
				kind: "instance-registry-lock-own-hold",
			}),
		}),
	);
});

// #6081 r3: a refused removal write was swallowed, so a kept row had no
// record of why (the issue's acceptance: a quit that cannot remove its row
// says why).
it("records why the row stays when the removal write is refused (#6081)", () => {
	const result = runQuit("warm", "write-fails");
	expect(result.rows).toHaveLength(1);
	const sink = readNdjsonRows(path.join(result.home, "latency.log"));
	expect(sink.skipped).toBe(0);
	expect(sink.rows).toContainEqual(
		expect.objectContaining({
			phase: "degradation_ledger",
			metadata: expect.objectContaining({
				kind: "instance-registry-quit-removal-deferred",
				cause: "write",
			}),
		}),
	);
});

it("never probes a cold identity when a heartbeat was queued before quit (#6081)", () => {
	expect(runQuit("cold", "queued-heartbeat").rows).toEqual([]);
});

it("does not start a fresh lock budget after the quit join (#6081)", () => {
	const result = runQuit("warm", "peer");
	expect(result.rows).toHaveLength(1);
	expect(result.ms).toBeLessThan(400);
	const sink = readNdjsonRows(path.join(result.home, "latency.log"));
	expect(sink.skipped).toBe(0);
	expect(sink.rows).toContainEqual(
		expect.objectContaining({
			phase: "degradation_ledger",
			metadata: expect.objectContaining({
				kind: "instance-registry-lock-timeout",
			}),
		}),
	);
});

it("records the child's own identity before quit (#6081)", () => {
	expect(runQuit("warm", "child-identity").rows).toEqual([]);
});

it("explains why an unproven stamped row stays after quit (#6081)", () => {
	const result = runQuit("cold", "foreign-identity");
	expect(result.rows).toHaveLength(1);
	const sink = readNdjsonRows(path.join(result.home, "latency.log"));
	expect(sink.skipped).toBe(0);
	expect(sink.rows).toContainEqual(
		expect.objectContaining({
			phase: "degradation_ledger",
			metadata: expect.objectContaining({
				kind: "instance-registry-quit-removal-deferred",
				cause: "identity",
			}),
		}),
	);
});

it("does not report identity refusal for an already removed row (#6081)", () => {
	const result = runQuit("warm", "already-removed");
	expect(result.rows).toEqual([]);
	const sink = readNdjsonRows(path.join(result.home, "latency.log"));
	expect(sink.skipped).toBe(0);
	expect(sink.rows).not.toContainEqual(
		expect.objectContaining({
			phase: "degradation_ledger",
			metadata: expect.objectContaining({
				kind: "instance-registry-quit-removal-deferred",
				cause: "identity",
			}),
		}),
	);
});
