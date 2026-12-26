// flake-shape: real-process-spawn — createLSPClient records the live child's pid and start in the instance registry, and the spawn marker is read from that real child's launch arguments; a stub process has no start to record and nothing to exit.
import { cimRow } from "../../support/cim-row.js";
import { makeFakeChild } from "../../support/fake-child.js";
import { setPlatform } from "../../support/platform-stub.js";
const acquisition = vi.hoisted(() => ({
	child: undefined as ReturnType<typeof makeFakeChild> | undefined,
	calls: 0,
	selfStart: "",
}));
vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return {
		...actual,
		spawn: (...args: Parameters<typeof actual.spawn>) => {
			if (
				acquisition.child &&
				String(args[0]).toLowerCase().includes("powershell.exe")
			) {
				acquisition.calls++;
				if (acquisition.calls > 1) {
					const self = makeFakeChild();
					queueMicrotask(() => {
						self.stdout.emit(
							"data",
							Buffer.from(
								`${cimRow([process.pid, 1, 0, 0, 0, 0, acquisition.selfStart, "node host"])}\n`,
							),
						);
						self.emit("close", 0, null);
					});
					return self as unknown as ReturnType<typeof actual.spawn>;
				}
				return acquisition.child as unknown as ReturnType<typeof actual.spawn>;
			}
			return actual.spawn(...args);
		},
	};
});
vi.unmock("../../../clients/process-snapshot.js");
import * as fs from "node:fs";
import { once } from "node:events";
import { withDeadline } from "../../../clients/deadline-utils.js";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createLSPClient } from "../../../clients/lsp/client.js";
import { spawnFakeLspServer } from "../../support/fake-lsp-server.js";
import { waitFor } from "../interleaving-kit.js";
import { removeTempDirSync, setupTestEnvironment } from "../test-utils.js";

// #2556: the spawn marker is a path under the temp directory. A sibling
// directory whose name starts with the temp directory's name is not inside it,
// and a prefix test called it inside: the registry row then carried a marker
// that no temp-file spawn owns. Recurrence this prevents: the prefix copy the
// #2556 sweep left in `extractSpawnMarker` after its siblings moved onto
// `relativeInside`.

const previousHome = process.env.PI_LENS_HOME;

beforeEach(() => {
	vi.stubEnv("PI_LENS_TEST_MODE", "0");
});
afterEach(() => {
	if (previousHome === undefined) delete process.env.PI_LENS_HOME;
	else process.env.PI_LENS_HOME = previousHome;
	vi.unstubAllEnvs();
});

interface RegistryChild {
	pid: number;
	marker?: string;
}

/**
 * Spawn the fake server with `configPath` as its `--config` argument, create
 * the real client on it, and read back the registry row the client wrote for
 * that child. The row is read after the registry write settles, and the test
 * asserts the row exists before it reads the marker, so a missing row cannot
 * pass as "no marker".
 */
async function recordedChildFor(
	configPath: string,
	hostCwd?: string,
): Promise<RegistryChild | undefined> {
	const fixture = setupTestEnvironment("pi-lens-spawn-marker-2556-");
	const home = fs.mkdtempSync(
		path.join(os.tmpdir(), "pi-lens-spawn-marker-home-"),
	);
	// Registered before the spawn, so a failed start leaves nothing behind. The
	// `afterEach` above restores the home.
	onTestFinished(() => {
		removeTempDirSync(home);
		fixture.cleanup();
	});
	process.env.PI_LENS_HOME = home;
	const proc = await spawnFakeLspServer({
		cwd: fixture.tmpDir,
		args: ["--config", configPath],
	});
	// The host's cwd is where `path.resolve` anchors a relative value, so a
	// case that needs it under the temp directory moves it for the call only.
	const startCwd = process.cwd();
	if (hostCwd !== undefined) process.chdir(hostCwd);
	let client: Awaited<ReturnType<typeof createLSPClient>>;
	try {
		client = await createLSPClient({
			serverId: "fake-spawn-marker-2556",
			process: proc,
			root: fixture.tmpDir,
		});
	} finally {
		process.chdir(startCwd);
	}
	try {
		// The client records its child fire-and-forget: on Windows the child's
		// start query runs before the registry write is queued. Wait for the row
		// itself, not for the mutation tail, which does not hold that query.
		const registry = path.join(home, "instances.json");
		const readChildRow = (): RegistryChild | undefined => {
			if (!fs.existsSync(registry)) return undefined;
			try {
				const file = JSON.parse(fs.readFileSync(registry, "utf8")) as {
					instances: Array<{ lspChildren: RegistryChild[] }>;
				};
				return file.instances
					.flatMap((instance) => instance.lspChildren)
					.find((child) => child.pid === proc.pid);
			} catch {
				return undefined;
			}
		};
		return await waitFor(readChildRow, (row) => row !== undefined, {
			timeoutMs: 10_000,
		}).catch(() => readChildRow());
	} finally {
		await client.shutdown();
	}
}

it("does not give a marker to a config in a sibling of the temp directory (#2556)", async () => {
	// `${os.tmpdir()}-sibling` shares the temp directory's string prefix and is
	// outside it. The path need not exist: the marker is decided lexically.
	const sibling = path.join(`${os.tmpdir()}-sibling`, "baseline.sgconfig.yml");
	const row = await recordedChildFor(sibling);
	expect(row, "the client wrote no registry row for its child").toBeDefined();
	expect(row?.marker).toBeUndefined();
}, 60_000);

it("keeps the marker for a config inside the temp directory (#2556)", async () => {
	// The true case: the shipped baseline lives under the temp directory, so the
	// fix must not drop the marker that the registry and reaper rely on.
	const inside = path.join(
		os.tmpdir(),
		"pi-lens-ast-grep",
		"baseline-4242-abc.sgconfig.yml",
	);
	const row = await recordedChildFor(inside);
	expect(row, "the client wrote no registry row for its child").toBeDefined();
	expect(row?.marker).toBe(inside);
}, 60_000);

// #2556 r2: the marker feeds the Windows reaper, which kills a process whose
// command line contains it (clients/instance-reaper.ts), so a generic text
// must never become one. `relativeInside` anchors a relative value at the
// host's cwd, so with the cwd under the temp directory `config.yml` and `""`
// read as inside it and the row carried them as a marker. Recurrence this
// prevents: the guard `relativeInside` replaced `startsWith` with, which
// admitted every value that resolves under the temp directory.
it.each([
	["a relative value", "config.yml"],
	["an empty value", ""],
	["a value in another path dialect", "C:\\Users\\jane\\x\\config.yml"],
	["the temp directory itself", os.tmpdir()],
	["the temp directory with a trailing separator", os.tmpdir() + path.sep],
])(
	"gives no marker to %s, with the host cwd under the temp dir (#2556)",
	async (_name, value) => {
		const row = await recordedChildFor(value, os.tmpdir());
		expect(row, "the client wrote no registry row for its child").toBeDefined();
		expect(row?.marker).toBeUndefined();
	},
	60_000,
);

// B2: LSP exit removal must retain its per-child write dependency once the
// identity observation no longer occupies the registry's global tail.
it("removes a server that exits before its child identity acquisition settles", async () => {
	const fixture = setupTestEnvironment("pi-lens-lsp-intake-order-");
	const priorPlatform = process.platform;
	const {
		registerInstance,
		readInstanceRegistry,
		_settleRegistryMutationsForTests,
	} = await import("../../../clients/instance-registry.js");
	const { __resetProcessSnapshotForTests } =
		await import("../../../clients/process-snapshot.js");
	process.env.PI_LENS_HOME = fixture.tmpDir;
	__resetProcessSnapshotForTests();
	await registerInstance(fixture.tmpDir);
	acquisition.selfStart =
		(await readInstanceRegistry()).find((row) => row.pid === process.pid)
			?.processStart ?? "";
	expect(acquisition.selfStart).not.toBe("");
	const proc = await spawnFakeLspServer({ cwd: fixture.tmpDir });
	const scanner = makeFakeChild();
	acquisition.child = scanner;
	acquisition.calls = 0;
	setPlatform("win32");
	let sawRecord = false;
	let removalObserved: (() => void) | undefined;
	const removal = new Promise<true>((resolve) => {
		removalObserved = () => resolve(true);
	});
	const actualRename = fs.promises.rename;
	const rename = vi
		.spyOn(fs.promises, "rename")
		.mockImplementation(async (from, to) => {
			await actualRename(from, to);
			if (String(to) === path.join(fixture.tmpDir, "instances.json")) {
				const file = JSON.parse(fs.readFileSync(to, "utf8")) as {
					instances: Array<{ lspChildren: Array<{ pid: number }> }>;
				};
				const present = file.instances.some((row) =>
					row.lspChildren.some((child) => child.pid === proc.pid),
				);
				if (present) sawRecord = true;
				else if (sawRecord) removalObserved?.();
			}
		});
	let client: Awaited<ReturnType<typeof createLSPClient>> | undefined;
	try {
		client = await createLSPClient({
			serverId: "fake-intake-order",
			process: proc,
			root: fixture.tmpDir,
		});
		expect(acquisition.calls).toBe(1);
		const exited =
			proc.process.exitCode === null && proc.process.signalCode === null
				? once(proc.process, "exit")
				: Promise.resolve();
		await client.shutdown();
		await exited;
		await _settleRegistryMutationsForTests();
		scanner.stdout.emit(
			"data",
			Buffer.from(
				`${cimRow([proc.pid, 1, 0, 0, 0, 0, "child-start", "node server"])}\n`,
			),
		);
		scanner.emit("close", 0, null);
		// The host boundary has delivered the table; let its promise continuations
		// enqueue their real writes before joining the real durable mutation tail.
		expect(
			await withDeadline(removal, { ms: 1000, onTimeout: "undefined" }),
		).toBe(true);
		expect(sawRecord).toBe(true);
		await _settleRegistryMutationsForTests();
		const host = (await readInstanceRegistry()).find(
			(row) => row.pid === process.pid,
		);
		expect(host).toBeDefined();
		expect(host?.lspChildren?.some((row) => row.pid === proc.pid)).toBe(false);
	} finally {
		scanner.emit("close", 0, null);
		setPlatform(priorPlatform);
		acquisition.child = undefined;
		rename.mockRestore();
		if (client) await client.shutdown();
		await _settleRegistryMutationsForTests();
		fixture.cleanup();
	}
}, 60000);
