/**
 * #6358 slices 3+4: concurrent child registrations share one identity
 * acquisition; a child spawned after an acquisition began gets the next one;
 * malformed and over-bound tables are unavailable, never clean absence.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
	recordLspChild,
	readInstanceRegistry,
	_settleRegistryMutationsForTests,
} = await import("../../clients/instance-registry.js");

const realPlatform = process.platform;
let dir = "";
let previousHome: string | undefined;

const row = (pid: number, start = "2026-08-30T00:00:00Z", ppid = 1) =>
	`${pid}\t${ppid}\t0\t4096\t0\t0\t${start}\tnode child`;

beforeEach(async () => {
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
		h.handler = (() => {
			const first = makeChild(row(601, "start-601"), true);
			releaseFirst = first.close;
			h.handler = () => makeChild(row(602, "start-602"), false);
			queueMicrotask(() => {
				// second call happens after the first query was launched
				setTimeout(() => {}, 0);
			});
			return first;
		}) as SpawnHandler;

		const first = recordLspChild({
			pid: 601,
			serverId: "s",
			command: "node",
			spawnedAtMs: Date.now() - 10,
		});
		// wait for the microtask batch to launch the first acquisition
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		const second = recordLspChild({
			pid: 602,
			serverId: "s",
			command: "node",
			spawnedAtMs: Date.now() + 1,
		});
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		expect(releaseFirst).toBeDefined();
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
