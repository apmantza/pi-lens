// flake-shape: real-process-spawn — the order of the reload request against the next document send is read off the real stdio wire of the fake server
// flake-shape: ungoverned-wait-for — the refresh row and the server's publication are real child I/O with no client event; vi.waitFor ends on the row, under the serialized lane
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
			serverId: "fake-5835",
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
	const refreshRecorded = () =>
		vi.waitFor(async () => expect(await refreshRows()).toHaveLength(1), {
			timeout: 5_000,
		});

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
		await client!.notify.open(
			importer,
			importing("./new_mod"),
			"typescript",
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
		await client!.notify.change(importer, importing("./utils"));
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
		await refreshRecorded();

		expect((await refreshRows())[0]?.metadata).toMatchObject({ ok: false });
		expect(before).toBeGreaterThan(0);
		expect(createdAt(created)).toBe(before);
	});
});
