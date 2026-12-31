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
import { HANG_SOURCE } from "../support/hang-child.mjs";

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
		| "other-target"
		| "aged-takeover"
		| "aged-legacy"
		| "not-top"
		| "aged-free"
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
		if (${JSON.stringify(mode)} !== 'none' && ${JSON.stringify(mode)} !== 'queued') {
			// A bare child has no handle of its own, and the identity probe that a
			// Windows or macOS registration awaits runs in an unref'd child (it must
			// never hold pi open). Hold the loop until the registration settles, as
			// pi's own handles do; without it Windows exits 13 on an unsettled
			// top-level await before the row is written (#6122).
			const keepAlive = setInterval(() => {}, 100);
			await registry.registerInstance(process.cwd());
			clearInterval(keepAlive);
		}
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
			const kid=cp.spawn(process.execPath,['-e','${HANG_SOURCE}'],{stdio:'ignore'});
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
		process.on('exit', () => console.log(JSON.stringify({ ms:Date.now()-started, pid:process.pid, spawns, identityCorrect, rowBeforeExit })));
		let release;
		if (${JSON.stringify(mode)} === 'queued' || ${JSON.stringify(mode)} === 'queued-heartbeat') {
			void queueRegistryMutation(()=>new Promise(resolve=>{release=resolve}));
			if (${JSON.stringify(mode)} === 'queued') void registry.registerInstance(process.cwd());
			else void registry.updateHeartbeat();
			await Promise.resolve();
		}
		if (${JSON.stringify(mode)} === 'stalled') void queueRegistryMutation(()=>new Promise(()=>{}));
		const mode=${JSON.stringify(mode)};
		// #6081 r5: a peer process holds or took over the exit's target.
		const peered=['other-target','aged-takeover','aged-legacy','not-top'].includes(mode);
		const held=peered || mode === 'own-hold' || mode === 'aged-free';
		let heldFile=file;
		if (mode === 'other-target') {
			// The environment moves: the heartbeat holds the new path, while the
			// exit listener keeps the path it armed with (CodeRabbit, c792ca98e).
			process.env.PI_LENS_HOME=path.join(process.env.PI_LENS_HOME,'moved');
			heldFile=path.join(process.env.PI_LENS_HOME,'instances.json');
		}
		if (held) {
			// #6081 r3: the heartbeat's read of the registry never returns, so
			// this process's own async op holds the registry lock at exit.
			const readFile=fs.promises.readFile;
			let entered;
			const holding=new Promise(resolve=>{entered=resolve});
			fs.promises.readFile=(...args)=>{ if (args[0]===heldFile) { entered(); return new Promise(()=>{}); } return readFile.apply(fs.promises,args); };
			void registry.updateHeartbeat();
			await holding;
			// The quit join's timer is unref'd and the held read is no handle:
			// keep the loop alive until the join gives up, as pi's own handles do.
			setTimeout(()=>{}, 80);
		}
		if (held && mode !== 'own-hold') {
			// Aged: the clock moves 6 s past our hold, beyond the 5 s lease. A
			// peer's files carry the moved clock, so they stay fresh.
			const realNow=Date.now;
			const skew=mode === 'aged-takeover' || mode === 'aged-legacy' || mode === 'aged-free' ? 6000 : 0;
			const at=(realNow()+skew)/1000;
			const stamp=(lock)=>{ fs.writeFileSync(lock, process.ppid+' '+(realNow()+skew)+'\\n'); fs.utimesSync(lock, at, at); };
			if (mode === 'aged-takeover' || mode === 'not-top') {
				// A current-version peer took over: a generation above ours.
				const dir=file+'.locks';
				const top=Math.max(...fs.readdirSync(dir).map(name=>Number(/^lock\\.(\\d+)$/.exec(name)?.[1] ?? 0)));
				stamp(path.join(dir,'lock.'+(top+1)));
			}
			// Every peer holds the pre-#3476 lock file too.
			if (peered) stamp(file+'.lock');
			if (skew) Date.now=()=>realNow()+skew;
		}
		if (peered) {
			// The peer commits its row while it holds the lock. An exit write
			// without the lock reads before that commit and writes after it.
			const readSync=fs.readFileSync, writeSync=fs.writeFileSync;
			let committed=false;
			const commit=()=>{ if (committed) return; committed=true; const data=JSON.parse(readSync(file,'utf8')); data.instances.push({...data.instances[0], pid:process.ppid, processStart:undefined}); writeSync(file, JSON.stringify(data)); };
			process.prependListener('exit', ()=>{ fs.readFileSync=(...args)=>{ const out=readSync.apply(fs,args); if (args[0]===file) commit(); return out; }; syncBuiltinESMExports(); });
			process.on('exit', commit);
		}
		const deadline=Date.now()+(mode === 'expired' ? -1 : mode === 'stalled' || mode === 'peer' || held ? 50 : 500);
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
		pid: output.pid as number,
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
// its own record: a row that survives then still names its cause. r5: the
// bypass holds only for a fresh hold on this exact path, as here.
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

function ledgerKinds(home: string): unknown[] {
	const sink = readNdjsonRows(path.join(home, "latency.log"));
	expect(sink.skipped).toBe(0);
	return sink.rows
		.filter((row) => row.phase === "degradation_ledger")
		.map((row) => (row.metadata as { kind?: unknown } | undefined)?.kind);
}

// #6081 r5 (CodeRabbit on c792ca98e): the exit bypass took any own async
// hold as authority to write without the lock. A peer holding the exit's
// target then lost the row it committed in between: the exit read before
// that commit and replaced the file after it. Master refused that write.
// Each case: the row stays, the lock timeout says why, the peer's row stays.
it.each([
	// The heartbeat holds the path the environment moved to; the exit
	// removes from the path it armed with, which a peer holds.
	"other-target",
	// Our hold aged past the 5 s lease; a peer took both locks over.
	"aged-takeover",
	// Same, by a writer from before #3476, which takes only the lock file.
	"aged-legacy",
	// A generation above ours: a peer whose clock reads our hold as aged.
	"not-top",
] as const)("keeps the row and the peer's at exit under %s (#6081)", (mode) => {
	const result = runQuit("warm", mode);
	expect(result.rowBeforeExit).toBe(true);
	expect(result.rows.map((row: { pid: number }) => row.pid).sort()).toEqual(
		[result.pid, process.pid].sort(),
	);
	const kinds = ledgerKinds(result.home);
	expect(kinds).toContain("instance-registry-lock-timeout");
	expect(kinds).not.toContain("instance-registry-lock-own-hold");
});

// #6081 r5: an aged own hold with no peer is a stale lock like any other.
// The exit takes it over and removes the row, rather than bypass it.
it("removes the row at exit by taking over its own hold aged past the lease (#6081)", () => {
	const result = runQuit("warm", "aged-free");
	expect(result.rowBeforeExit).toBe(true);
	expect(result.rows).toEqual([]);
	const kinds = ledgerKinds(result.home);
	expect(kinds).toContain("instance-registry-lock-stale-takeover");
	expect(kinds).not.toContain("instance-registry-lock-own-hold");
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
