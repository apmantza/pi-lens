/**
 * #6358 slices 3+4: concurrent child registrations share one identity
 * acquisition; a child spawned after an acquisition began gets the next one;
 * malformed and over-bound tables are unavailable, never clean absence.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { recordOwnedChild } from "../../clients/held-children.js";
import { getLatencyLogPath } from "../../clients/latency-logger.js";
import { flushAllNdjsonWriters } from "../../clients/ndjson-logger.js";
import { waitFor } from "./interleaving-kit.js";
import { cimRow } from "../support/cim-row.js";
import { readNdjsonRows } from "../support/ndjson-rows.js";
import { setPlatform } from "../support/platform-stub.js";
import { removeTempDirSync } from "./test-utils.js";

type SpawnHandler = (command: string, args: string[]) => FakeChild;
interface FakeChild {
	stdout: {
		on: (event: string, cb: (chunk: Buffer) => void) => void;
		unref: () => void;
	};
	once: (event: string, cb: (...a: unknown[]) => void) => void;
	unref: () => void;
	pid: number;
	close?: () => void;
}
const h = vi.hoisted(() => ({
	spawns: [] as Array<{ command: string; args: string[] }>,
	handler: (() => null) as unknown as SpawnHandler | null,
}));

function makeChild(stdout: string, hold = false): FakeChild {
	const dataCbs: Array<(chunk: Buffer) => void> = [];
	const handlers = new Map<string, (...a: unknown[]) => void>();
	const child: FakeChild = {
		stdout: {
			on: (event, cb) => {
				if (event === "data") dataCbs.push(cb);
			},
			unref: () => {},
		},
		once: (event, cb) => {
			handlers.set(event, cb);
		},
		unref: () => {},
		pid: process.pid,
	};
	const close = () => {
		if (stdout) for (const cb of dataCbs) cb(Buffer.from(stdout));
		handlers.get("close")?.(0, null);
	};
	if (!hold) queueMicrotask(close);
	else child.close = close;
	return child;
}

vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	spawn: (command: string, args: string[]) => {
		h.spawns.push({ command, args });
		return h.handler ? h.handler(command, args) : makeChild("");
	},
}));
vi.unmock("../../clients/process-snapshot.js");

const { queryProcessTable, __resetProcessSnapshotForTests } =
	await import("../../clients/process-snapshot.js");
const {
	registerInstance,
	deregisterInstance,
	recordLspChild,
	removeLspChild,
	readInstanceRegistry,
	_settleRegistryMutationsForTests,
} = await import("../../clients/instance-registry.js");

const realPlatform = process.platform;
let dir = "";
let previousHome: string | undefined;

const row = (pid: number, start = "2026-08-30T00:00:00Z", ppid = 1) =>
	cimRow([pid, ppid, 0, 4096, 0, 0, start, "node child"]);

beforeEach(async () => {
	resetDegradationLedger();
	__resetProcessSnapshotForTests();
	h.spawns.length = 0;
	h.handler = null;
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6358-child-"));
	previousHome = process.env.PI_LENS_HOME;
	process.env.PI_LENS_HOME = dir;
	setPlatform("win32");
	h.handler = () => makeChild(row(process.pid, "self-start"));
	await registerInstance("/proj");
	h.spawns.length = 0;
});
afterEach(() => {
	vi.unstubAllEnvs();
	__resetProcessSnapshotForTests();
	setPlatform(realPlatform);
	if (previousHome === undefined) delete process.env.PI_LENS_HOME;
	else process.env.PI_LENS_HOME = previousHome;
	removeTempDirSync(dir);
});

describe("#6358 child identity acquisition", () => {
	it("shares one acquisition across concurrent child starts", async () => {
		const pids = [501, 502, 503];
		h.handler = () =>
			makeChild(pids.map((pid) => row(pid, `start-${pid}`)).join("\r\n"));

		await Promise.all(
			pids.map((pid) =>
				recordLspChild({ pid, serverId: "s", command: "node" }),
			),
		);
		await _settleRegistryMutationsForTests();

		expect(h.spawns).toHaveLength(1);
		const entries = await readInstanceRegistry();
		const children =
			entries.find((e) => e.pid === process.pid)?.lspChildren ?? [];
		expect(children.map((c) => c.processStart)).toEqual(
			pids.map((pid) => `start-${pid}`),
		);
	});

	it("passes a resolved unknown child start on without a fallback read", async () => {
		h.handler = () => makeChild("");
		await recordLspChild({ pid: 777, serverId: "s", command: "node" });
		await _settleRegistryMutationsForTests();

		expect(h.spawns).toHaveLength(1);
		const children =
			(await readInstanceRegistry()).find((e) => e.pid === process.pid)
				?.lspChildren ?? [];
		expect(children.find((c) => c.pid === 777)?.processStart).toBeUndefined();
	});

	it("never serves a child from an acquisition that began before it spawned", async () => {
		let releaseFirst: (() => void) | undefined;
		let firstSpawnedResolve: (() => void) | undefined;
		const firstSpawned = new Promise<void>((resolve) => {
			firstSpawnedResolve = resolve;
		});
		let spawnCount = 0;
		h.handler = () => {
			spawnCount += 1;
			if (spawnCount === 1) {
				const first = makeChild(row(601, "start-601"), true);
				releaseFirst = first.close;
				firstSpawnedResolve?.();
				return first;
			}
			return makeChild(row(602, "start-602"), false);
		};

		const first = recordLspChild({
			pid: 601,
			serverId: "s",
			command: "node",
			spawnedAtMs: Date.now() - 10,
		});
		await firstSpawned;
		const second = recordLspChild({
			pid: 602,
			serverId: "s",
			command: "node",
			spawnedAtMs: Date.now() + 1,
		});
		await Promise.resolve();
		releaseFirst?.();
		await Promise.all([first, second]);
		await _settleRegistryMutationsForTests();

		expect(h.spawns).toHaveLength(2);
	});

	it("treats a malformed table as unavailable, never a clean absence", async () => {
		__resetProcessSnapshotForTests();
		h.handler = () => makeChild(`${row(701)}\r\nthis is not a table row\r\n`);
		const result = await queryProcessTable(
			{ fields: ["pid", "command"] },
			{ timeoutMs: 2_000, purpose: "discovery" },
		);
		expect(result.status).toBe("unavailable");
		expect(result.complete).toBe(false);
	});

	it("answers unavailable when the row bound overflows", async () => {
		__resetProcessSnapshotForTests();
		const rows = Array.from({ length: 4_097 }, (_, i) => row(i + 1)).join(
			"\r\n",
		);
		h.handler = () => makeChild(rows);
		const result = await queryProcessTable(
			{ fields: ["pid", "command"] },
			{ timeoutMs: 2_000, purpose: "discovery" },
		);
		expect(result.status).toBe("unavailable");
		expect(result.rows).toEqual([]);
	});
});

// B2: observation waits outside the serialized durable mutation owner.
it("does not hold unrelated registry writes behind a child identity query", async () => {
	let release: (() => void) | undefined;
	h.handler = () => {
		const child = makeChild(row(777, "child"), true);
		release = child.close;
		return child;
	};
	const write = recordLspChild({ pid: 777, serverId: "s", command: "node" });
	const { queueRegistryMutation } =
		await import("../../clients/instance-registry-tail.js");
	const marker = path.join(dir, "tail-progress");
	const unrelated = queueRegistryMutation(async () => {
		fs.writeFileSync(marker, "landed");
	});
	await new Promise<void>((resolve) => setImmediate(resolve));
	const progressed = fs.existsSync(marker);
	release?.();
	await Promise.all([write, unrelated]);
	expect(progressed).toBe(true);
});

it("keeps child removal after its unresolved identity intake", async () => {
	let release: (() => void) | undefined;
	h.handler = () => {
		const child = makeChild(row(777, "child"), true);
		release = child.close;
		return child;
	};
	const write = recordLspChild({ pid: 777, serverId: "s", command: "node" });
	// The LSP and owned-command callers chain removal to their matching write.
	const remove = write.then(() => removeLspChild(777));
	await new Promise<void>((resolve) => setImmediate(resolve));
	release?.();
	await Promise.all([write, remove]);
	expect(
		(await readInstanceRegistry()).find((row) => row.pid === process.pid)
			?.lspChildren ?? [],
	).toEqual([]);
});

// B15: identity intake belongs to the session that called it, even when
// acquisition completes after the replacement's row has already landed.
describe.each([
	["LSP", recordLspChild],
	["owned command", recordOwnedChild],
] as const)("%s publication generation", (_kind, writeChild) => {
	it.each(["ended", "replacement", "newer same-pid child"])(
		"drops an old child after %s while identity acquisition waits",
		async (state) => {
			vi.stubEnv("PI_LENS_TEST_MODE", "0");
			await flushAllNdjsonWriters();
			const logPath = getLatencyLogPath();
			const fromByte = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
			let release: (() => void) | undefined;
			let started!: () => void;
			const acquiring = new Promise<void>((resolve) => {
				started = resolve;
			});
			h.handler = () => {
				const child = makeChild(row(777, "old-start"), true);
				release = child.close;
				started();
				return child;
			};
			const oldWrite = writeChild({
				pid: 777,
				serverId: "old-session",
				command: "old-command",
			});
			await acquiring;
			try {
				deregisterInstance();
				// #6413: a drop-mode row acquires INSIDE its serialized op, so a held
				// acquisition pins the tail until it resolves. Release it before
				// queueing the replacement behind it (the synthesize arm's op only
				// queues after its own pre-tail acquisition resolves either way).
				release?.();
				if (state !== "ended") await registerInstance("/replacement");
				if (state === "newer same-pid child") {
					await writeChild({
						pid: 777,
						serverId: "new-session",
						command: "new-command",
						processStart: "new-start",
					});
				}
			} finally {
				await oldWrite;
			}
			const own = (await readInstanceRegistry()).find(
				(entry) => entry.pid === process.pid,
			);
			if (state === "ended") expect(own).toBeUndefined();
			else {
				expect(own?.projectRoot).toBe("/replacement");
				if (state === "newer same-pid child") {
					expect(own?.lspChildren).toEqual([
						expect.objectContaining({
							pid: 777,
							serverId: "new-session",
							command: "new-command",
							processStart: "new-start",
						}),
					]);
				} else expect(own?.lspChildren).toEqual([]);
			}
			// Both intakes have no right to publish after their generation ends.
			expect(
				getDegradationSummary().find(
					(group) => group.kind === "instance-registry-registration-superseded",
				)?.count,
			).toBe(1);
			await flushAllNdjsonWriters();
			const sink = readNdjsonRows(logPath, fromByte);
			expect(sink.skipped).toBe(0);
			expect(sink.rows).toContainEqual(
				expect.objectContaining({
					phase: "degradation_ledger",
					metadata: expect.objectContaining({
						kind: "instance-registry-registration-superseded",
						count: 1,
					}),
				}),
			);
		},
	);

	it("publishes a current child and replaces its same-pid row", async () => {
		await writeChild({
			pid: 777,
			serverId: "current",
			command: "first",
			processStart: "current-start",
		});
		await writeChild({
			pid: 777,
			serverId: "current",
			command: "second",
			processStart: "current-start",
		});
		const own = (await readInstanceRegistry()).find(
			(entry) => entry.pid === process.pid,
		);
		expect(own?.lspChildren).toEqual([
			expect.objectContaining({
				pid: 777,
				command: "second",
				processStart: "current-start",
			}),
		]);
		expect(
			getDegradationSummary().find(
				(group) => group.kind === "instance-registry-registration-superseded",
			),
		).toBeUndefined();
	});
});

// #6412: session registration writes asynchronously after its own identity
// query. A child row queued while that write is still in flight must wait its
// turn on the mutation tail, not be dropped because the file is not on disk
// yet (macOS, where the identity read spawns `ps`).
describe("#6412 macOS in-flight registration", () => {
	it("records an owned child queued before the host entry lands on disk", async () => {
		const freshDir = path.join(dir, "in-flight");
		fs.mkdirSync(freshDir, { recursive: true });
		process.env.PI_LENS_HOME = freshDir;
		__resetProcessSnapshotForTests();
		h.spawns.length = 0;
		setPlatform("darwin");
		const corpus = fs
			.readFileSync(
				new URL(
					"../fixtures/process-snapshot/macos-ps/darwin-ps-raw.txt",
					import.meta.url,
				),
				"utf8",
			)
			.split(/\r?\n/)
			.filter((line) => line.trim())
			.slice(0, 2)
			.map((line) => {
				const match =
					/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+(.*)$/.exec(
						line,
					);
				if (!match) throw new Error(`unparsed fixture line: ${line}`);
				return { lstart: match[5] ?? "", command: match[6] ?? "" };
			});
		const selfRow = corpus[0]!;
		const childRow = corpus[1]!;
		let releaseSelf: (() => void) | undefined;
		h.handler = (_command, args) => {
			const pid = Number(args[1]);
			if (args[0] === "-p" && pid === process.pid) {
				const child = makeChild(
					`  ${process.pid} ${selfRow.lstart} ${selfRow.command}\n`,
					true,
				);
				releaseSelf = child.close;
				return child;
			}
			if (args[0] === "-p" && pid === 4242) {
				return makeChild(`  4242 ${childRow.lstart} ${childRow.command}\n`);
			}
			return makeChild("");
		};
		const registration = registerInstance("/proj");
		await waitFor(
			() => releaseSelf,
			(value): value is () => void => value !== undefined,
			{ yieldControl: () => new Promise<void>((r) => setImmediate(r)) },
		);
		// The host entry is not on disk yet: the registration write is still
		// waiting on its own `ps` identity query.
		expect(fs.existsSync(path.join(freshDir, "instances.json"))).toBe(false);
		const write = recordOwnedChild({
			pid: 4242,
			serverId: "safe-spawn:real-harness-runner-5703",
			command: "node",
			spawnedAtMs: Date.now(),
		});
		releaseSelf?.();
		await registration;
		await write;
		await _settleRegistryMutationsForTests();
		const children =
			(await readInstanceRegistry()).find((e) => e.pid === process.pid)
				?.lspChildren ?? [];
		expect(
			children.some(
				(c) =>
					c.pid === 4242 &&
					c.serverId === "safe-spawn:real-harness-runner-5703",
			),
		).toBe(true);
	});
});

// #6413 state table (review r1 F3): a drop-mode owned-child row decides inside
// the serialized mutation tail, and acquires the child identity only AFTER the
// in-tail host check passes. One test per row, each through the production
// `queueChildRow` path (`recordOwnedChild` for drop mode, `recordLspChild`
// for synthesize), forced to darwin where the acquisition differs (there the
// identity read spawns `ps`; a row that must not acquire answers with zero
// spawns). Row 2 (a registration queued ahead in the tail) is the #6412 test
// above.
describe("#6413 state table: owned-child row queueing", () => {
	const START = "2026-12-20T08:35:19.000Z";

	// The darwin `ps -p <pid> -o pid=,lstart=,args=` answer for any pid: the
	// C-locale lstart token, which the scanner normalizes to `START`.
	const answerDarwinPid = () => {
		h.handler = (_command, args) => {
			const pid = Number(args[1]);
			if (args[0] !== "-p" || !Number.isFinite(pid)) return makeChild("");
			return makeChild(`  ${pid} Sun Dec 20 08:35:19 2026 node child-${pid}\n`);
		};
	};

	// Row 1: the host entry is on disk, so the row is kept; acquisition (the
	// child `ps` read) runs inside the serialized op and the row lands with
	// the start it read.
	it("writes a drop-mode row with its acquired start when the host entry is on disk", async () => {
		setPlatform("darwin");
		answerDarwinPid();
		h.spawns.length = 0;
		await recordOwnedChild({
			pid: 4242,
			serverId: "safe-spawn:runner",
			command: "node",
			spawnedAtMs: Date.now(),
		});
		await _settleRegistryMutationsForTests();
		const children =
			(await readInstanceRegistry()).find((e) => e.pid === process.pid)
				?.lspChildren ?? [];
		expect(children.find((c) => c.pid === 4242)?.processStart).toBe(START);
	});

	// Row 3: no host entry and nothing queued ahead (an MCP/CLI host that never
	// registered): the row drops with one bounded record for the session, and
	// neither the identity read nor the registry write path may run — no `ps`
	// spawn, no registry row or lock directory. Test mode suppresses the
	// latency log; in production logging mode that bounded record still writes
	// through it, which recreates PI_LENS_HOME (unchanged from master).
	it("drops without acquiring when no host entry exists and nothing is queued ahead", async () => {
		const missingHome = path.join(dir, "row3-home");
		process.env.PI_LENS_HOME = missingHome;
		setPlatform("darwin");
		answerDarwinPid();
		h.spawns.length = 0;
		await recordOwnedChild({
			pid: 4242,
			serverId: "safe-spawn:mcp-cli-host",
			command: "node",
			spawnedAtMs: Date.now(),
		});
		await recordOwnedChild({
			pid: 4243,
			serverId: "safe-spawn:mcp-cli-host",
			command: "node",
			spawnedAtMs: Date.now(),
		});
		await _settleRegistryMutationsForTests();
		expect(h.spawns).toHaveLength(0);
		expect(fs.existsSync(missingHome)).toBe(false);
		expect(
			getDegradationSummary().find(
				(group) => group.kind === "instance-registry-registration-missing",
			)?.count,
		).toBe(1);
		expect(await readInstanceRegistry()).toEqual([]);
	});

	// Row 4 (#5745 r6): the home is removed after registration. The drop
	// branch performs no identity acquisition (`ps`) and writes no registry
	// row or lock directory. The bounded degradation record still goes through
	// the latency log in production logging mode, which recreates PI_LENS_HOME;
	// Vitest test mode suppresses that write, so the home stays absent here
	// (unchanged from master).
	it("drops without acquiring identity or writing a row when the home was removed after registration", async () => {
		fs.rmSync(dir, { recursive: true, force: true });
		setPlatform("darwin");
		answerDarwinPid();
		h.spawns.length = 0;
		await recordOwnedChild({
			pid: 4242,
			serverId: "safe-spawn:after-removal",
			command: "node",
			spawnedAtMs: Date.now(),
		});
		await _settleRegistryMutationsForTests();
		expect(h.spawns).toHaveLength(0);
		expect(fs.existsSync(dir)).toBe(false);
	});

	// Row 5: an LSP child synthesizes a missing host entry (#3071), so its
	// acquisition is shared and unchanged: it runs (the `ps` read), the entry
	// is synthesized, and the row lands with the start it read.
	it("acquires and synthesizes for an LSP child with no host entry", async () => {
		const synthesizedHome = path.join(dir, "row5-home");
		process.env.PI_LENS_HOME = synthesizedHome;
		setPlatform("darwin");
		answerDarwinPid();
		h.spawns.length = 0;
		await recordLspChild({ pid: 4242, serverId: "s", command: "node" });
		await _settleRegistryMutationsForTests();
		expect(h.spawns.length).toBeGreaterThan(0);
		expect(fs.existsSync(path.join(synthesizedHome, "instances.json"))).toBe(
			true,
		);
		const own = (await readInstanceRegistry()).find(
			(entry) => entry.pid === process.pid,
		);
		expect(own?.lspChildren.find((c) => c.pid === 4242)?.processStart).toBe(
			START,
		);
	});
});
