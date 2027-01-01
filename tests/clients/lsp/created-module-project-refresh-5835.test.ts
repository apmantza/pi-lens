// flake-shape: real-process-spawn — the order of the reload request against the next document send is read off the real stdio wire of the fake server
// flake-shape: ungoverned-wait-for — the refresh row and the server's publication are real child I/O with no client event; vi.waitFor ends on the row
/**
 * #5835: classic typescript-language-server keeps "Cannot find module" for a
 * module created in-session, because it ignores watched-files events and
 * tsserver skips the creation of a file that is already open. Only
 * `reloadProjects` forgets the lookup (measured on the real server; the live
 * twin is `created-module-classic-ts-live.test.ts`).
 *
 * These cases drive the real `createLSPClient` over a real stdio wire to the
 * fake server in that shape (`FAKE_LSP_STALE_MODULE_TSSERVER`). The reload is
 * evidence-gated, so each row states what was reported and what was created:
 *
 *   reported, then created              -> one reload, before the next send
 *   created, then first reported        -> one reload, on the publication
 *   reported, an unrelated file created -> no reload (the module is absent)
 *   a namesake still missing after it   -> no second reload
 *   created, deleted, then reported     -> no reload
 *   created, importer closed, namesake -> no reload (the report died with the document)
 *   created, importer deleted, namesake -> no reload (the report died with the file)
 *   report cleared by a clean answer    -> no reload for a later namesake
 *   a late report for an older version  -> no reload (the importer dropped it)
 *   more names than the cap             -> names past it untracked, one record
 *   server without the tsserver command -> no request
 *   reload refused                      -> `ok: false`, cached answers kept
 *
 * The first-open reload (a never-opened importer that predates a creation) is
 * evidence-gated too, by the importer's mtime against the creation's birth:
 *
 *   importer predates the creation      -> reload before its didOpen (open or silent)
 *   importer edited after the creation  -> none before didOpen (publication reload)
 *   importer not on disk                -> none (no mtime, no evidence)
 *   the created file itself             -> none (not an importer predating itself)
 *   second importer of a spent creation -> none (one reload per creation)
 *   creation announced mid-open         -> reload (live state read after the stat)
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createLSPClient,
	killProcessTree,
} from "../../../clients/lsp/client.js";
import type { launchLSP } from "../../../clients/lsp/launch.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import {
	MISSING_MODULE_NAMES_CHARS_MAX,
	MISSING_MODULE_NAMES_MAX,
} from "../../../clients/lsp/swallowed-creation.js";
import { workspaceFileCreatedAtFor } from "../../../clients/lsp/workspace-diagnostics-session.js";
import {
	flushLatencyLog,
	getLatencyLogPath,
} from "../../../clients/latency-logger.js";
import { spawnFakeLspServer } from "../../support/fake-lsp-server.js";
import { readNdjsonRows } from "../../support/ndjson-rows.js";
import { setupTestEnvironment, useTrackedTempDirs } from "../test-utils.js";

useTrackedTempDirs("pi-lens-5835-");

const MODULE_TEXT = "export const value = 1;\n";
const importing = (specifier: string) => `import "${specifier}"\n`;

describe("a created module the server still reports missing (#5835)", () => {
	let proc: Awaited<ReturnType<typeof launchLSP>> | undefined;
	let client: Awaited<ReturnType<typeof createLSPClient>> | undefined;
	let dir: string;
	let trace: string;

	beforeEach(() => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		dir = setupTestEnvironment("pi-lens-5835-").tmpDir;
		trace = path.join(dir, "server.trace");
		resetDegradationLedger();
	});

	afterEach(async () => {
		try {
			await client?.shutdown();
		} catch {
			/* ignore */
		}
		try {
			if (proc) await killProcessTree(proc.process, proc.pid);
		} catch {
			/* ignore */
		}
		client = undefined;
		proc = undefined;
		vi.unstubAllEnvs();
		resetDegradationLedger();
	});

	const startClient = async (
		env: Record<string, string> = { FAKE_LSP_STALE_MODULE_TSSERVER: "ok" },
		serverId = "fake-5835",
	): Promise<void> => {
		proc = await spawnFakeLspServer({
			cwd: dir,
			env: {
				...process.env,
				FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
				FAKE_LSP_STALE_MODULE_LOOKUP: "1",
				FAKE_LSP_STALE_MODULE_EXT: ".ts",
				FAKE_LSP_TRACE_FILE: trace,
				...env,
			},
		});
		client = await createLSPClient({
			serverId,
			process: proc,
			root: dir,
		});
	};

	/** Created is read off the path's birth time. */
	const requireBirthtime = (ctx: { skip: (note?: string) => never }) => {
		const probe = path.join(dir, "birthtime-probe");
		fs.writeFileSync(probe, "x");
		if (!(fs.statSync(probe).birthtimeMs > 0)) {
			ctx.skip("filesystem reports no birth time");
		}
	};

	/** Send `text` for `file` and answer what the server publishes for it. */
	const check = async (file: string, text: string): Promise<string[]> => {
		const version = client!.diagnosticsVersion;
		await client!.notify.open(file, text, "typescript");
		// A server that answered nothing would read as clean.
		expect(
			await client!.waitForDiagnostics(file, 5_000, { minVersion: version }),
		).toBe("answered");
		return client!.getDiagnostics(file).map((d) => d.message);
	};

	const write = (name: string, text: string): string => {
		const file = path.join(dir, name);
		fs.writeFileSync(file, text);
		return file;
	};

	const announce = (file: string) =>
		client!.notify.announceCreated!([
			{ filePath: file, stat: fs.statSync(file) },
		]);

	const wire = (): string[] => fs.readFileSync(trace, "utf8").split("\n");
	/** The server received `reloadProjects` before it received `name`'s didOpen. */
	const reloadedBeforeOpen = (name: string): boolean => {
		const lines = wire();
		const reload = lines.indexOf("tsserver reloadProjects");
		const open = lines.findIndex(
			(line) =>
				line.startsWith("recv textDocument/didOpen") && line.includes(name),
		);
		return reload !== -1 && open !== -1 && reload < open;
	};
	/** The importer's mtime is moved `ms` after the module's birth. */
	const touchAfterBirth = (importer: string, module: string, ms: number) => {
		const when = new Date(fs.statSync(module).birthtimeMs + ms);
		fs.utimesSync(importer, when, when);
	};
	const reloadsReceived = (): number =>
		wire().filter((line) => line === "tsserver reloadProjects").length;

	const refreshRows = async () => {
		await flushLatencyLog();
		const read = readNdjsonRows<{
			phase?: string;
			filePath?: string;
			metadata?: Record<string, unknown>;
		}>(getLatencyLogPath());
		return read.rows.filter(
			(row) => row.phase === "lsp_project_refresh" && row.filePath === dir,
		);
	};

	/** The client writes the row once the server has answered the reload. */
	const waitForCondition = (checkFn: () => Promise<void> | void) =>
		vi.waitFor(checkFn, { timeout: 3_000 });
	const refreshRecorded = (count = 1) =>
		waitForCondition(async () =>
			expect(await refreshRows()).toHaveLength(count),
		);
	const reloadCountReached = (count: number) =>
		waitForCondition(() => expect(reloadsReceived()).toBe(count));

	/** When a creation of `file` last refused this server's cached answers. */
	const createdAt = (file: string) =>
		workspaceFileCreatedAtFor(
			(serverId) => serverId === "fake-5835",
			(root) => root === dir,
			(creation) => creation.path === file,
		) ?? 0;

	it("reloads before the importer's next send when the module is created", async (ctx) => {
		requireBirthtime(ctx);
		await startClient();
		const importer = write("probe.ts", importing("./new_module"));
		expect(await check(importer, importing("./new_module"))).toHaveLength(1);

		const created = write("new_module.ts", MODULE_TEXT);
		announce(created);
		const after = await check(importer, `${importing("./new_module")}\n`);

		expect(after).toEqual([]);
		await refreshRecorded();
		const lines = wire();
		expect(lines.indexOf("tsserver reloadProjects")).toBeLessThan(
			lines.findIndex((line) => line.startsWith("recv textDocument/didChange")),
		);
		expect((await refreshRows())[0]?.metadata).toEqual({
			serverId: "fake-5835",
			ok: true,
			fileCount: 1,
			files: [created],
		});
	});

	it("reloads on the publication of an importer first diagnosed after the creation", async (ctx) => {
		requireBirthtime(ctx);
		const created = path.join(dir, "early_module.ts");
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "ok",
			FAKE_LSP_STALE_MODULE_FAILED: created,
		});
		fs.writeFileSync(created, MODULE_TEXT);
		await client!.notify.open(created, MODULE_TEXT, "typescript");
		client!.notify.flushWatched!();
		// The importer is announced and flushed before it is opened, so its own
		// open is a Changed and no flush follows its publication: only the
		// publication can send the reload (a Created flush after it would).
		const importer = write("late.ts", importing("./early_module"));
		// Written after the module: its mtime is past the creation's birth (the
		// ticks of two writes in one batch can tie).
		touchAfterBirth(importer, created, 5_000);
		announce(importer);
		client!.notify.flushWatched!();
		const before = createdAt(created);

		expect(await check(importer, importing("./early_module"))).toHaveLength(1);
		await refreshRecorded();

		// The reload answered: cached answers from before it are refused.
		expect(createdAt(created)).toBeGreaterThan(before);
		expect(await check(importer, `\n`)).toEqual([]);
		expect(reloadsReceived()).toBe(1);
	});

	it("reloads before didOpen so a never-opened importer predating the creation gets a clean first answer", async (ctx) => {
		requireBirthtime(ctx);
		const importer = write("preexisting.ts", importing("./new_mod"));
		const created = path.join(dir, "new_mod.ts");
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "ok",
			FAKE_LSP_STALE_MODULE_FAILED: created,
		});
		fs.writeFileSync(created, MODULE_TEXT);
		await client!.notify.open(created, MODULE_TEXT, "typescript");
		client!.notify.flushWatched!();

		expect(await check(importer, importing("./new_mod"))).toEqual([]);
		await refreshRecorded();
		const lines = wire();
		expect(lines.indexOf("tsserver reloadProjects")).toBeLessThan(
			lines.findIndex(
				(line) =>
					line.startsWith("recv textDocument/didOpen") &&
					line.includes("preexisting.ts"),
			),
		);
		expect(reloadsReceived()).toBe(1);
	});

	it("reloads before didOpen on a silent first open of a never-opened importer predating the creation", async (ctx) => {
		requireBirthtime(ctx);
		const importer = write("silent_preexisting.ts", importing("./new_mod"));
		const created = path.join(dir, "new_mod.ts");
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "ok",
			FAKE_LSP_STALE_MODULE_FAILED: created,
		});
		fs.writeFileSync(created, MODULE_TEXT);
		await client!.notify.open(created, MODULE_TEXT, "typescript");
		client!.notify.flushWatched!();

		const version = client!.diagnosticsVersion;
		// Not `preserveDiagnostics` (fourth argument): the fifth is `silent`.
		await client!.notify.open(
			importer,
			importing("./new_mod"),
			"typescript",
			false,
			true,
		);
		expect(
			await client!.waitForDiagnostics(importer, 5_000, {
				minVersion: version,
			}),
		).toBe("answered");
		expect(client!.getDiagnostics(importer)).toEqual([]);
		await refreshRecorded();
		expect(reloadsReceived()).toBe(1);
	});

	it("does not reload before didOpen when a never-opened importer does not import the created module", async (ctx) => {
		requireBirthtime(ctx);
		const importer = write("unrelated_preexisting.ts", importing("./absent"));
		const created = path.join(dir, "other_mod.ts");
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "ok",
			FAKE_LSP_STALE_MODULE_FAILED: created,
		});
		fs.writeFileSync(created, MODULE_TEXT);
		await client!.notify.open(created, MODULE_TEXT, "typescript");
		client!.notify.flushWatched!();

		expect(await check(importer, importing("./absent"))).toHaveLength(1);
		expect(reloadsReceived()).toBe(0);
	});

	it("does not reload before didOpen when the server does not advertise the tsserver command", async (ctx) => {
		requireBirthtime(ctx);
		const importer = write("no_cmd_preexisting.ts", importing("./new_mod"));
		const created = path.join(dir, "new_mod.ts");
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "ok",
			FAKE_LSP_STALE_MODULE_NO_COMMAND: "1",
			FAKE_LSP_STALE_MODULE_FAILED: created,
		});
		fs.writeFileSync(created, MODULE_TEXT);
		await client!.notify.open(created, MODULE_TEXT, "typescript");
		client!.notify.flushWatched!();

		expect(await check(importer, importing("./new_mod"))).toHaveLength(1);
		expect(
			wire().filter((line) => line.startsWith("recv workspace/executeCommand")),
		).toEqual([]);
		expect(reloadsReceived()).toBe(0);
	});

	/**
	 * Importers on disk first, then the module is created and opened by pi-lens
	 * while the server's lookup of it has already failed.
	 */
	const createAfter = async (
		importers: Record<string, string>,
		env: Record<string, string> = {},
	) => {
		const files = Object.entries(importers).map(([name, text]) =>
			write(name, text),
		);
		const created = path.join(dir, "new_mod.ts");
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "ok",
			FAKE_LSP_STALE_MODULE_FAILED: created,
			...env,
		});
		fs.writeFileSync(created, MODULE_TEXT);
		await client!.notify.open(created, MODULE_TEXT, "typescript");
		client!.notify.flushWatched!();
		return { files, created };
	};

	/** A round trip: the server has recorded every request sent before it. */
	const barrier = () =>
		check(write("barrier.ts", "export {};\n"), "export {};\n");

	// Recurrence (#5898 review F1): the first-open reload fired on a stem match
	// alone, so an importer edited to import the module after it was created
	// paid a 6.7 to 13.8 s reload tsserver did not need. 20 ms is an importer
	// written in the same batch as the module, which no tolerance may forgive.
	it.for([20, 5_000])(
		"does not reload before didOpen for an importer edited %i ms after the creation; the publication reload repairs it",
		async (ms, ctx) => {
			requireBirthtime(ctx);
			const { files, created } = await createAfter({
				"edited_after.ts": importing("./new_mod"),
			});
			touchAfterBirth(files[0]!, created, ms);

			expect(await check(files[0]!, importing("./new_mod"))).toHaveLength(1);
			await refreshRecorded();

			expect(reloadedBeforeOpen("edited_after.ts")).toBe(false);
			expect(reloadsReceived()).toBe(1);
		},
	);

	it("does not reload before a silent first open of an importer edited after the creation", async (ctx) => {
		requireBirthtime(ctx);
		const { files, created } = await createAfter({
			"silent_edited_after.ts": importing("./new_mod"),
		});
		touchAfterBirth(files[0]!, created, 5_000);

		const version = client!.diagnosticsVersion;
		await client!.notify.open(
			files[0]!,
			importing("./new_mod"),
			"typescript",
			false,
			true,
		);
		expect(
			await client!.waitForDiagnostics(files[0]!, 5_000, {
				minVersion: version,
			}),
		).toBe("answered");

		expect(client!.getDiagnostics(files[0]!)).toHaveLength(1);
		expect(reloadedBeforeOpen("silent_edited_after.ts")).toBe(false);
	});

	it("does not reload before didOpen for an importer that is not on disk", async (ctx) => {
		requireBirthtime(ctx);
		// An importer with no mtime is no evidence of a lookup tsserver could have
		// cached: the unknown case reads as "no reload", not as "predates".
		await createAfter({});
		const ghost = path.join(dir, "ghost_importer.ts");

		expect(await check(ghost, importing("./new_mod"))).toHaveLength(1);

		expect(reloadedBeforeOpen("ghost_importer.ts")).toBe(false);
	});

	it("does not reload before the first open of the created module itself", async (ctx) => {
		requireBirthtime(ctx);
		// Recurrence: a new `index.ts` that re-exports `./sub/index` names the stem
		// of its own creation; it is not an importer predating itself.
		const created = path.join(dir, "index.ts");
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "ok",
			FAKE_LSP_STALE_MODULE_FAILED: created,
		});
		const text = 'export * from "./sub/index";\n';
		fs.writeFileSync(created, text);
		await client!.notify.open(created, text, "typescript");
		await barrier();

		expect(reloadsReceived()).toBe(0);
	});

	it("spends one reload on a creation across two never-opened importers", async (ctx) => {
		requireBirthtime(ctx);
		// Recurrence: without the spent creation leaving the pending map, each
		// further importer of the same creation sends another reload.
		const { files } = await createAfter({
			"first_importer.ts": importing("./new_mod"),
			"second_importer.ts": importing("./new_mod"),
		});

		expect(await check(files[0]!, importing("./new_mod"))).toEqual([]);
		expect(await check(files[1]!, importing("./new_mod"))).toEqual([]);

		expect(reloadsReceived()).toBe(1);
	});

	it("reloads before didOpen for a creation told by watchedFileChange, born at its announcement", async (ctx) => {
		requireBirthtime(ctx);
		// The caller has no stat, so the creation's birth is the instant it is
		// told; an importer on disk before that predates it.
		const importer = write("told_importer.ts", importing("./new_mod"));
		const created = path.join(dir, "new_mod.ts");
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "ok",
			FAKE_LSP_STALE_MODULE_FAILED: created,
		});
		fs.writeFileSync(created, MODULE_TEXT);
		client!.notify.watchedFileChange(created, 1);

		expect(await check(importer, importing("./new_mod"))).toEqual([]);

		expect(reloadedBeforeOpen("told_importer.ts")).toBe(true);
	});

	it("reads the birth of an announced creation off the file, not off the announcement", async (ctx) => {
		requireBirthtime(ctx);
		// Recurrence: a creation found late (an external one) would read as born
		// at its announcement, and any importer edited in between would reload.
		const importer = write("late_announce.ts", importing("./new_mod"));
		const created = path.join(dir, "new_mod.ts");
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "ok",
			FAKE_LSP_STALE_MODULE_FAILED: created,
		});
		fs.writeFileSync(created, MODULE_TEXT);
		touchAfterBirth(importer, created, 5_000);
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3_600_000 });
		try {
			// Detached, but it queues the creation before its first await.
			announce(created);
		} finally {
			vi.useRealTimers();
		}

		expect(await check(importer, importing("./new_mod"))).toHaveLength(1);

		expect(reloadedBeforeOpen("late_announce.ts")).toBe(false);
	});

	it("reads the birth of a module pi-lens first opens off the file, not off the open", async (ctx) => {
		requireBirthtime(ctx);
		const importer = write("late_open.ts", importing("./new_mod"));
		const created = path.join(dir, "new_mod.ts");
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "ok",
			FAKE_LSP_STALE_MODULE_FAILED: created,
		});
		fs.writeFileSync(created, MODULE_TEXT);
		touchAfterBirth(importer, created, 5_000);
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3_600_000 });
		try {
			await client!.notify.open(created, MODULE_TEXT, "typescript");
		} finally {
			vi.useRealTimers();
		}
		client!.notify.flushWatched!();

		expect(await check(importer, importing("./new_mod"))).toHaveLength(1);

		expect(reloadedBeforeOpen("late_open.ts")).toBe(false);
	});

	it("reloads for a creation announced while the importer's first open awaits its stat", async (ctx) => {
		requireBirthtime(ctx);
		// Recurrence (#5898 review F3/C1, CodeRabbit PRRT_kwDORt8rec6-lo9J): the
		// pending-creation flag was read before the stat, so a creation announced
		// during it left the importer's first answer stale.
		const importer = write("racing_importer.ts", importing("./new_mod"));
		const created = path.join(dir, "new_mod.ts");
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "ok",
			FAKE_LSP_STALE_MODULE_FAILED: created,
		});
		fs.writeFileSync(created, MODULE_TEXT);

		const version = client!.diagnosticsVersion;
		const opening = client!.notify.open(
			importer,
			importing("./new_mod"),
			"typescript",
		);
		for (let tick = 0; tick < 3; tick++) await Promise.resolve();
		announce(created);
		await opening;
		expect(
			await client!.waitForDiagnostics(importer, 5_000, {
				minVersion: version,
			}),
		).toBe("answered");

		expect(client!.getDiagnostics(importer)).toEqual([]);
		expect(reloadedBeforeOpen("racing_importer.ts")).toBe(true);
	});

	it("keeps reporting a module that is absent, whatever else is created", async (ctx) => {
		requireBirthtime(ctx);
		await startClient();
		const importer = write("orphan.ts", importing("./never_exists"));
		expect(await check(importer, importing("./never_exists"))).toHaveLength(1);

		announce(write("unrelated.ts", MODULE_TEXT));
		const after = await check(importer, `${importing("./never_exists")}\n`);

		expect(after).toHaveLength(1);
		expect(reloadsReceived()).toBe(0);
	});

	it("spends one reload on a creation, though a namesake stays missing", async (ctx) => {
		requireBirthtime(ctx);
		await startClient();
		const importer = write("two.ts", importing("./elsewhere/shared"));
		expect(await check(importer, importing("./elsewhere/shared"))).toHaveLength(
			1,
		);

		announce(write("shared.ts", MODULE_TEXT));
		await refreshRecorded();
		await check(importer, `${importing("./elsewhere/shared")}\n`);
		await check(importer, `${importing("./elsewhere/shared")}\n\n`);

		expect(reloadsReceived()).toBe(1);
	});

	it("forgets a creation that was deleted before the server reported it", async (ctx) => {
		requireBirthtime(ctx);
		await startClient();
		const created = write("gone.ts", MODULE_TEXT);
		announce(created);
		fs.rmSync(created);
		client!.notify.watchedFileChange(created, 3);
		const importer = write("after.ts", importing("./gone"));

		expect(await check(importer, importing("./gone"))).toHaveLength(1);
		await check(importer, `${importing("./gone")}\n`);

		expect(reloadsReceived()).toBe(0);
	});

	it("sends no request to a server without the tsserver command", async (ctx) => {
		requireBirthtime(ctx);
		const created = path.join(dir, "plain.ts");
		// The server still reports code 2307, so the evidence gate admits the
		// creation; only the advertised-command gate keeps the request off the wire.
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "ok",
			FAKE_LSP_STALE_MODULE_NO_COMMAND: "1",
			FAKE_LSP_STALE_MODULE_FAILED: created,
		});
		fs.writeFileSync(created, MODULE_TEXT);
		await client!.notify.open(created, MODULE_TEXT, "typescript");
		client!.notify.flushWatched!();
		const importer = write("uses_plain.ts", importing("./plain"));

		expect(await check(importer, importing("./plain"))).toHaveLength(1);
		await check(importer, `\n`);

		expect(
			wire().filter((line) => line.startsWith("recv workspace/executeCommand")),
		).toEqual([]);
		expect(reloadsReceived()).toBe(0);
	});

	it("forgets what a closed importer reported, so a namesake created later costs no reload", async (ctx) => {
		requireBirthtime(ctx);
		await startClient();
		const importer = write("closed_importer.ts", importing("./utils"));
		expect(await check(importer, importing("./utils"))).toHaveLength(1);
		await client!.closeDocument(importer);
		fs.mkdirSync(path.join(dir, "other"));

		announce(write("other/utils.ts", MODULE_TEXT));
		client!.notify.flushWatched!();
		await check(write("barrier.ts", "export {};\n"), "export {};\n");

		expect(reloadsReceived()).toBe(0);
	});

	it("forgets what a deleted importer reported, so a namesake created later costs no reload", async (ctx) => {
		requireBirthtime(ctx);
		await startClient();
		const importer = write("deleted_importer.ts", importing("./utils"));
		expect(await check(importer, importing("./utils"))).toHaveLength(1);
		fs.rmSync(importer);
		client!.notify.watchedFileChange(importer, 3);
		fs.mkdirSync(path.join(dir, "other"));

		announce(write("other/utils.ts", MODULE_TEXT));
		client!.notify.flushWatched!();
		await check(write("barrier.ts", "export {};\n"), "export {};\n");

		expect(reloadsReceived()).toBe(0);
	});

	it("forgets what a clean answer replaced, so a namesake created later costs no reload", async (ctx) => {
		requireBirthtime(ctx);
		await startClient();
		const importer = write("fixed_importer.ts", importing("./utils"));
		expect(await check(importer, importing("./utils"))).toHaveLength(1);
		expect(await check(importer, "export {};\n")).toEqual([]);
		fs.mkdirSync(path.join(dir, "other"));

		announce(write("other/utils.ts", MODULE_TEXT));
		client!.notify.flushWatched!();
		await check(write("barrier.ts", "export {};\n"), "export {};\n");

		expect(reloadsReceived()).toBe(0);
	});

	it("forgets a report for an older version that arrives after a newer answer", async (ctx) => {
		requireBirthtime(ctx);
		// Recurrence: a slow analysis of version 0 published after version 1 had
		// dropped the import restored the name, and a later namesake creation sent
		// a project reload (6.7 to 13.8 s on this repository) for an import that
		// no longer exists.
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "ok",
			FAKE_LSP_STALE_MODULE_HOLD: "1",
		});
		const importer = write("edited_importer.ts", importing("./utils"));
		await client!.notify.open(importer, importing("./utils"), "typescript");
		const version = client!.diagnosticsVersion;
		await client!.notify.open(importer, "export {};\n", "typescript");
		expect(
			await client!.waitForDiagnostics(importer, 5_000, {
				minVersion: version,
			}),
		).toBe("answered");
		expect(client!.getDiagnostics(importer)).toEqual([]);
		// The server releases the held version-0 answer ahead of the next document
		// it opens, so the barrier's own answer follows it on the same stream.
		await check(write("barrier.ts", "export {};\n"), "export {};\n");
		expect(wire()).toContain("module publish v0 n=1");
		expect(client!.getDiagnostics(importer)).toEqual([]);
		fs.mkdirSync(path.join(dir, "other"));

		announce(write("other/utils.ts", MODULE_TEXT));
		client!.notify.flushWatched!();
		await check(write("barrier2.ts", "export {};\n"), "export {};\n");

		expect(reloadsReceived()).toBe(0);
	});

	it("keeps a report that a superseded clean answer does not clear", async (ctx) => {
		requireBirthtime(ctx);
		// Recurrence (#5881 review, CodeRabbit): the superseded guard covers the
		// clear side too. A superseded EMPTY publication, the clean answer an older
		// analysis leaves on the wire, must not delete a live report; if it did, the
		// namesake creation below would lose its reload.
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "ok",
			FAKE_LSP_STALE_MODULE_HOLD: "1",
			FAKE_LSP_EMPTY_ECHO: "1",
		});
		const importer = write("echoed_importer.ts", importing("./utils"));
		await client!.notify.open(importer, importing("./utils"), "typescript");
		// The barrier releases the held version-0 answer, which is current on receipt.
		await check(write("barrier.ts", "export {};\n"), "export {};\n");
		// The change's echo (an empty answer stamped version 0) reaches the client
		// before the document-symbol reply, since the server answers in order. The
		// version-1 answer stays held, so no current answer follows the echo.
		await client!.notify.open(importer, importing("./utils"), "typescript");
		await client!.documentSymbol(importer);
		expect(wire()).toContain("echo v0");

		announce(write("utils.ts", MODULE_TEXT));
		client!.notify.flushWatched!();
		// The reload is written ahead of this same-document request, and no other
		// document is opened, so the version-1 answer stays held.
		await client!.documentSymbol(importer);
		expect(reloadsReceived()).toBe(1);
	});

	it("tracks at most the cap of names per path and records the overflow once", async (ctx) => {
		requireBirthtime(ctx);
		// Recurrence (AGENTS.md shape 9): the map bounded its paths and not the
		// names it kept per path, so one file with thousands of broken imports
		// held them all for the client's life.
		await startClient();
		const names = Array.from(
			{ length: MISSING_MODULE_NAMES_MAX + 2 },
			(_, index) => `mod_${String(index).padStart(3, "0")}`,
		);
		const text = names.map((name) => importing(`./${name}`)).join("");
		const importer = write("many_imports.ts", text);
		expect(await check(importer, text)).toHaveLength(names.length);
		expect(await check(importer, `${text}\n`)).toHaveLength(names.length);

		const capRows = getDegradationSummary().filter(
			(group) => group.kind === "lsp-missing-module-names-capped",
		);
		expect(capRows.map((group) => group.count)).toEqual([1]);
		expect(capRows[0]?.latestReasons[0]?.subject).toBe("fake-5835");

		// A name past the cap is not tracked: its creation costs no reload. One
		// inside the cap still reloads (the module the first import names).
		announce(write(`${names.at(-1)}.ts`, MODULE_TEXT));
		client!.notify.flushWatched!();
		await check(write("barrier.ts", "export {};\n"), "export {};\n");
		expect(reloadsReceived()).toBe(0);
		announce(write(`${names[0]}.ts`, MODULE_TEXT));
		await refreshRecorded();
		expect(reloadsReceived()).toBe(1);
	});

	it("records the overflow when every name is past the cap, so none is kept", async (ctx) => {
		requireBirthtime(ctx);
		// Recurrence (#5881 review, Greptile): the overflow record sat below the
		// early return for a publication with no kept name, so a file whose only
		// broken import is past the character cap recorded nothing.
		await startClient();
		const huge = "a".repeat(MISSING_MODULE_NAMES_CHARS_MAX + 1);
		const importer = write("huge_import.ts", importing(`./${huge}`));
		expect(await check(importer, importing(`./${huge}`))).toHaveLength(1);

		const capRows = getDegradationSummary().filter(
			(group) => group.kind === "lsp-missing-module-names-capped",
		);
		expect(capRows.map((group) => group.count)).toEqual([1]);
		expect(capRows[0]?.latestReasons[0]?.subject).toBe("fake-5835");
	});

	it("records a refused reload and refuses no cached answer for it", async (ctx) => {
		requireBirthtime(ctx);
		const created = path.join(dir, "refused.ts");
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "fail",
			FAKE_LSP_STALE_MODULE_FAILED: created,
		});
		fs.writeFileSync(created, MODULE_TEXT);
		await client!.notify.open(created, MODULE_TEXT, "typescript");
		client!.notify.flushWatched!();
		const importer = write("uses_refused.ts", importing("./refused"));
		const before = createdAt(created);

		await check(importer, importing("./refused"));
		await refreshRecorded(2);

		expect((await refreshRows()).map((row) => row.metadata?.ok)).toEqual([
			false,
			false,
		]);
		expect(before).toBeGreaterThan(0);
		expect(createdAt(created)).toBe(before);
	});

	it("retries after a rejected first-open reload and clears TS2307 (B7-C2)", async (ctx) => {
		requireBirthtime(ctx);
		const created = path.join(dir, "new_mod.ts");
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "reject-first",
			FAKE_LSP_STALE_MODULE_FAILED: created,
		});
		const importer = write("importer.ts", importing("./new_mod"));
		fs.writeFileSync(created, MODULE_TEXT);
		touchAfterBirth(importer, created, -10_000);
		announce(created);
		client!.notify.flushWatched!();

		// First open sends reload #1 (rejects), restores pending(b, 1);
		// publication or follow-up edit sends reload #2 (succeeds) and clears TS2307.
		await check(importer, importing("./new_mod"));
		if ((await refreshRows()).length < 2) {
			await check(importer, `${importing("./new_mod")}\n`);
		}
		await refreshRecorded(2);
		expect(await check(importer, `${importing("./new_mod")}\n\n`)).toEqual([]);
		expect(reloadsReceived()).toBe(2);
		const rows = await refreshRows();
		expect(rows.map((r) => r.metadata?.ok)).toEqual([false, true]);
	});

	it("retries after a success:false first-open reload and clears TS2307 (B7-C2)", async (ctx) => {
		requireBirthtime(ctx);
		const created = path.join(dir, "new_mod.ts");
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "false-first",
			FAKE_LSP_STALE_MODULE_FAILED: created,
		});
		const importer = write("importer.ts", importing("./new_mod"));
		fs.writeFileSync(created, MODULE_TEXT);
		touchAfterBirth(importer, created, -10_000);
		announce(created);
		client!.notify.flushWatched!();

		await check(importer, importing("./new_mod"));
		if ((await refreshRows()).length < 2) {
			await check(importer, `${importing("./new_mod")}\n`);
		}
		await refreshRecorded(2);
		expect(await check(importer, `${importing("./new_mod")}\n\n`)).toEqual([]);
		expect(reloadsReceived()).toBe(2);
		const rows = await refreshRows();
		expect(rows.map((r) => r.metadata?.ok)).toEqual([false, true]);
	});

	it("retries after a rejected publication reload and clears TS2307 (B7-C2)", async (ctx) => {
		requireBirthtime(ctx);
		const created = path.join(dir, "new_mod.ts");
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "reject-first",
			FAKE_LSP_STALE_MODULE_FAILED: created,
		});
		fs.writeFileSync(created, MODULE_TEXT);
		const importer = write("importer.ts", importing("./new_mod"));
		touchAfterBirth(importer, created, 5_000);
		announce(created);
		client!.notify.flushWatched!();

		// Importer is newer than creation, so publication (not first-open) fires reload #1 (rejects).
		expect(await check(importer, importing("./new_mod"))).toHaveLength(1);
		expect(reloadedBeforeOpen("importer.ts")).toBe(false);
		if ((await refreshRows()).length < 2) {
			await check(importer, `${importing("./new_mod")}\n`);
		}
		await refreshRecorded(2);
		expect(await check(importer, `${importing("./new_mod")}\n\n`)).toEqual([]);
		expect(reloadsReceived()).toBe(2);
		const rows = await refreshRows();
		expect(rows.map((r) => r.metadata?.ok)).toEqual([false, true]);
	});

	it("preserves original birth on restore so a newer importer does not trigger first-open reload", async (ctx) => {
		requireBirthtime(ctx);
		const created = path.join(dir, "new_mod.ts");
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "false-first",
			FAKE_LSP_STALE_MODULE_FAILED: created,
			FAKE_LSP_STALE_MODULE_HOLD_RELOAD: "1",
		});
		const importer1 = write("importer1.ts", importing("./new_mod"));
		fs.writeFileSync(created, MODULE_TEXT);
		touchAfterBirth(importer1, created, -10_000);
		announce(created);
		client!.notify.flushWatched!();

		// Open importer1 -> reload #1 is sent and held; wait so Date.now() moves past birth + 10ms.
		await check(importer1, importing("./new_mod"));
		await reloadCountReached(1);
		await waitForCondition(() => {
			if (Date.now() <= fs.statSync(created).birthtimeMs + 10) {
				throw new Error("clock has not advanced past creation birth");
			}
		});
		await client!.executeCommand("fake.releaseHeldReload");
		await refreshRecorded(1);

		// importer2's mtime is 5ms after original birth (newer than birth, older than Date.now()).
		// Because restore keeps the original birth, first-open must NOT fire for importer2.
		const importer2 = write("importer2.ts", importing("./new_mod"));
		touchAfterBirth(importer2, created, 5);
		await check(importer2, importing("./new_mod"));
		await refreshRecorded(2);
		const lines = wire();
		const secondReload = lines.lastIndexOf("tsserver reloadProjects");
		const importer2Open = lines.findIndex(
			(line) =>
				line.startsWith("recv textDocument/didOpen") &&
				line.includes("importer2.ts"),
		);
		expect(secondReload).toBeGreaterThan(importer2Open);
	});

	it("caps retries at two per creation and records budget exhaustion once per file path per session", async (ctx) => {
		requireBirthtime(ctx);
		const created = path.join(dir, "always_fails.ts");
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "fail",
			FAKE_LSP_STALE_MODULE_FAILED: created,
		});
		fs.writeFileSync(created, MODULE_TEXT);
		const importer = write("importer.ts", importing("./always_fails"));
		touchAfterBirth(importer, created, 5_000);
		announce(created);
		client!.notify.flushWatched!();

		// Attempt 1 fails -> restored; attempt 2 fails -> budget spent, one degradation record.
		await check(importer, importing("./always_fails"));
		if ((await refreshRows()).length < 2) {
			await check(importer, `${importing("./always_fails")}\n`);
		}
		await refreshRecorded(2);

		// Attempt 3 must NOT happen (neither publication nor a pre-existing second importer).
		await check(importer, `${importing("./always_fails")}\n\n`);
		const importer2 = write("importer2.ts", importing("./always_fails"));
		touchAfterBirth(importer2, created, -10_000);
		await check(importer2, importing("./always_fails"));
		await check(write("barrier.ts", "export {};\n"), "export {};\n");
		expect(reloadsReceived()).toBe(2);

		const exhausted = getDegradationSummary().filter(
			(group) => group.kind === "lsp-project-refresh-retries-exhausted",
		);
		expect(exhausted.map((group) => group.count)).toEqual([1]);
		expect(exhausted[0]?.latestReasons[0]?.subject).toBe(created);

		// Re-announcing and exhausting retries again still produces ONE record per file path per session.
		client!.notify.watchedFileChange(created, 1);
		client!.notify.flushWatched!();
		await check(importer, `${importing("./always_fails")}\n\n\n`);
		if ((await refreshRows()).length < 4) {
			await check(importer, `${importing("./always_fails")}\n\n\n\n`);
		}
		await refreshRecorded(4);
		const exhaustedAfter = getDegradationSummary().filter(
			(group) => group.kind === "lsp-project-refresh-retries-exhausted",
		);
		expect(exhaustedAfter.map((group) => group.count)).toEqual([1]);
	});

	it("does not overwrite a newer creation announced while an older reload is in flight", async (ctx) => {
		requireBirthtime(ctx);
		const created = path.join(dir, "recreated.ts");
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "fail",
			FAKE_LSP_STALE_MODULE_FAILED: created,
			FAKE_LSP_STALE_MODULE_HOLD_RELOAD: "1",
		});
		const importer1 = write("importer1.ts", importing("./recreated"));
		fs.writeFileSync(created, MODULE_TEXT);
		touchAfterBirth(importer1, created, -10_000);
		announce(created);
		client!.notify.flushWatched!();

		// Reload #1 is in-flight and held.
		await check(importer1, importing("./recreated"));
		await reloadCountReached(1);

		// Re-announce the file with a newer birth while reload #1 is still outstanding.
		await waitForCondition(() => {
			if (Date.now() <= fs.statSync(created).birthtimeMs + 10) {
				throw new Error("clock has not advanced past creation birth");
			}
		});
		client!.notify.watchedFileChange(created, 1);
		// Release reload #1 (fails); it must NOT overwrite the newer pending entry.
		await client!.executeCommand("fake.releaseHeldReload");
		await refreshRecorded(1);

		// importer2's mtime is after original birth but before the re-announcement:
		// first-open fires for the newer entry (reload #2) and its own retry budget allows reload #3.
		const importer2 = write("importer2.ts", importing("./recreated"));
		touchAfterBirth(importer2, created, 5);
		await check(importer2, importing("./recreated"));
		if ((await refreshRows()).length < 3) {
			await check(importer2, `${importing("./recreated")}\n`);
		}
		await refreshRecorded(3);
		const lines = wire();
		const reloadIndices = lines.flatMap((line, i) =>
			line === "tsserver reloadProjects" ? [i] : [],
		);
		const importer2Open = lines.findIndex(
			(line) =>
				line.startsWith("recv textDocument/didOpen") &&
				line.includes("importer2.ts"),
		);
		expect(reloadIndices[1]).toBeLessThan(importer2Open);
		expect(reloadsReceived()).toBe(3);
	});

	it("does not restore or record budget exhaustion when the client dies before reload settles", async (ctx) => {
		requireBirthtime(ctx);
		const created = path.join(dir, "dead_client.ts");
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "fail",
			FAKE_LSP_STALE_MODULE_FAILED: created,
			FAKE_LSP_STALE_MODULE_HOLD_RELOAD: "2",
		});
		fs.writeFileSync(created, MODULE_TEXT);
		const importer = write("importer.ts", importing("./dead_client"));
		touchAfterBirth(importer, created, 5_000);
		announce(created);
		client!.notify.flushWatched!();

		// Attempt 1 fails -> restored.
		await check(importer, importing("./dead_client"));
		await refreshRecorded(1);
		// Attempt 2 is sent and held in-flight.
		await check(importer, `${importing("./dead_client")}\n`);
		await reloadCountReached(2);

		// Shut down client while attempt 2 is in-flight; sendProjectRefresh settles on a dead client.
		await client!.shutdown();
		await refreshRecorded(2);
		const exhausted = getDegradationSummary().filter(
			(group) => group.kind === "lsp-project-refresh-retries-exhausted",
		);
		expect(exhausted).toEqual([]);
	});

	it("does not resurrect a file deleted while its reload is in flight", async (ctx) => {
		requireBirthtime(ctx);
		const created = path.join(dir, "deleted_mid_flight.ts");
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "fail",
			FAKE_LSP_STALE_MODULE_FAILED: created,
			FAKE_LSP_STALE_MODULE_HOLD_RELOAD: "1",
		});
		fs.writeFileSync(created, MODULE_TEXT);
		const importer = write("importer.ts", importing("./deleted_mid_flight"));
		touchAfterBirth(importer, created, 5_000);
		announce(created);
		client!.notify.flushWatched!();

		await check(importer, importing("./deleted_mid_flight"));
		await reloadCountReached(1);

		// Delete the file while reload #1 is outstanding, then release reload #1 (fails).
		client!.notify.watchedFileChange(created, 3);
		client!.notify.flushWatched!();
		await client!.executeCommand("fake.releaseHeldReload");
		await refreshRecorded(1);

		// A later TS2307 publication must NOT retry for the deleted creation.
		await check(importer, `${importing("./deleted_mid_flight")}\n`);
		await check(write("barrier.ts", "export {};\n"), "export {};\n");
		expect(reloadsReceived()).toBe(1);
	});

	it("drops a stale older failure when a newer creation was also taken so the newer retry restores its birth", async (ctx) => {
		requireBirthtime(ctx);
		const created = path.join(dir, "concurrent_recreate.ts");
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "fail",
			FAKE_LSP_STALE_MODULE_FAILED: created,
			FAKE_LSP_STALE_MODULE_HOLD_RELOAD: "1,2",
		});
		const importer1 = write("importer1.ts", importing("./concurrent_recreate"));
		const importer2 = write("importer2.ts", importing("./concurrent_recreate"));
		fs.writeFileSync(created, MODULE_TEXT);
		touchAfterBirth(importer1, created, -10_000);
		touchAfterBirth(importer2, created, -10_000);
		announce(created);
		client!.notify.flushWatched!();

		// R1 takes birth b1 and is held in-flight.
		await check(importer1, importing("./concurrent_recreate"));
		await reloadCountReached(1);

		// Re-announce with a newer birth b2 (at least 20ms after b1) while R1 is in-flight.
		await waitForCondition(() => {
			if (Date.now() <= fs.statSync(created).birthtimeMs + 20) {
				throw new Error("clock has not advanced past creation birth");
			}
		});
		client!.notify.watchedFileChange(created, 1);

		// R2 takes birth b2 and is also held in-flight; pending is now empty.
		await check(importer2, importing("./concurrent_recreate"));
		await reloadCountReached(2);

		// R1 fails first (stale), then R2 fails (latest -> must restore b2, not be blocked by stale b1).
		await client!.executeCommand("fake.releaseHeldReload");
		await refreshRecorded(1);
		await client!.executeCommand("fake.releaseHeldReload");
		await refreshRecorded(2);

		// importer3 has mtime between b1 and b2 (b1 + 5ms): must get a first-open reload BEFORE didOpen.
		const importer3 = write("importer3.ts", importing("./concurrent_recreate"));
		touchAfterBirth(importer3, created, 5);
		await check(importer3, importing("./concurrent_recreate"));
		await refreshRecorded(3);

		const lines = wire();
		const reloadIndices = lines.flatMap((line, i) =>
			line === "tsserver reloadProjects" ? [i] : [],
		);
		const importer3Open = lines.findIndex(
			(line) =>
				line.startsWith("recv textDocument/didOpen") &&
				line.includes("importer3.ts"),
		);
		expect(reloadIndices[2]).toBeLessThan(importer3Open);
		expect(reloadsReceived()).toBe(3);
	});

	it("does not restore a stale older failure after a newer taken creation succeeds (V9-1)", async (ctx) => {
		requireBirthtime(ctx);
		const created = path.join(dir, "concurrent_ok.ts");
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "false-first",
			FAKE_LSP_STALE_MODULE_FAILED: created,
			FAKE_LSP_STALE_MODULE_HOLD_RELOAD: "1,2",
		});
		const importer1 = write("importer1.ts", importing("./concurrent_ok"));
		const importer2 = write("importer2.ts", importing("./concurrent_ok"));
		const importer3 = write("importer3.ts", importing("./concurrent_ok"));
		fs.writeFileSync(created, MODULE_TEXT);
		touchAfterBirth(importer1, created, -10_000);
		touchAfterBirth(importer2, created, -10_000);
		touchAfterBirth(importer3, created, -10_000);
		announce(created);
		client!.notify.flushWatched!();

		// R1 (b1) held; re-announce b2; R2 (b2) taken and held.
		await check(importer1, importing("./concurrent_ok"));
		await reloadCountReached(1);
		await waitForCondition(() => {
			if (Date.now() <= fs.statSync(created).birthtimeMs + 10) {
				throw new Error("clock has not advanced past creation birth");
			}
		});
		client!.notify.watchedFileChange(created, 1);
		await check(importer2, importing("./concurrent_ok"));
		await reloadCountReached(2);

		// R1 fails (stale), R2 succeeds.
		await client!.executeCommand("fake.releaseHeldReload");
		await refreshRecorded(1);
		await client!.executeCommand("fake.releaseHeldReload");
		await refreshRecorded(2);

		// Opening importer3 must NOT trigger a spurious 3rd reload.
		await check(importer3, importing("./concurrent_ok"));
		await check(write("barrier.ts", "export {};\n"), "export {};\n");
		expect(reloadsReceived()).toBe(2);
	});

	it("does not record exhaustion when a superseded attempt-2 reload fails", async (ctx) => {
		requireBirthtime(ctx);
		const created = path.join(dir, "stale_exhaust.ts");
		await startClient({
			FAKE_LSP_STALE_MODULE_TSSERVER: "fail",
			FAKE_LSP_STALE_MODULE_FAILED: created,
			FAKE_LSP_STALE_MODULE_HOLD_RELOAD: "2,3",
		});
		const importer1 = write("importer1.ts", importing("./stale_exhaust"));
		const importer2 = write("importer2.ts", importing("./stale_exhaust"));
		fs.writeFileSync(created, MODULE_TEXT);
		touchAfterBirth(importer1, created, -10_000);
		touchAfterBirth(importer2, created, -10_000);
		announce(created);
		client!.notify.flushWatched!();

		// Attempt 1 of b1 fails immediately -> restored (b1, 1); attempt 2 of b1 is sent and held (#2).
		await check(importer1, importing("./stale_exhaust"));
		if (reloadsReceived() < 2) {
			await check(importer1, `${importing("./stale_exhaust")}\n`);
		}
		await reloadCountReached(2);

		// Re-announce b2 while attempt 2 of b1 is in-flight, and take b2 -> held (#3).
		client!.notify.watchedFileChange(created, 1);
		await check(importer2, importing("./stale_exhaust"));
		await reloadCountReached(3);

		// Release attempt 2 of b1 (fails): it is stale and must NOT record exhaustion.
		await client!.executeCommand("fake.releaseHeldReload");
		await refreshRecorded(2);
		const exhausted = getDegradationSummary().filter(
			(group) => group.kind === "lsp-project-refresh-retries-exhausted",
		);
		expect(exhausted).toEqual([]);

		// Release attempt 1 of b2 so the client shuts down cleanly.
		await client!.executeCommand("fake.releaseHeldReload");
		await refreshRecorded(3);
	});

	// #6865: drop the client's `extendsGaps.note` calls and the server's old answer
	// loses its mark once the preset is installed, so its false errors block.
	it("marks answers under a broken extends and reloads once it loads", async () => {
		write("tsconfig.json", '{"extends":"@acme/cfg/tsconfig.json"}');
		await startClient(undefined, "typescript");
		const importer = write("importer.ts", importing("./absent"));
		// Null says that the answer was judged and nothing was missing.
		const hasMark = (row: { code?: unknown }) =>
			Object.getOwnPropertySymbols(row).some(
				(key) =>
					key.description === "extendsGap" &&
					Object.getOwnPropertyDescriptor(row, key)?.value !== null,
			);
		const marked = () => client!.getDiagnostics(importer).map(hasMark);
		await check(importer, importing("./absent"));
		expect(marked()).toEqual([true]);
		expect(reloadsReceived()).toBe(0);
		// The tsserver sync route hands its rows to the same marker.
		const synced = [{ code: 2322 }];
		client!.noteAnswer?.(importer, synced as never);
		expect(hasMark(synced[0])).toBe(true);
		// A request to the server and the disk cache both carry JSON.
		expect(JSON.stringify(synced)).toBe('[{"code":2322}]');
		fs.mkdirSync(path.join(dir, "node_modules", "@acme", "cfg"), {
			recursive: true,
		});
		write("node_modules/@acme/cfg/tsconfig.json", "{}");
		await check(importer, `${importing("./absent")}\n`);
		await reloadCountReached(1);
		expect(marked()).toEqual([true]);
		await check(importer, `${importing("./absent")}\n\n`);
		expect(marked()).toEqual([false]);
	});
});
