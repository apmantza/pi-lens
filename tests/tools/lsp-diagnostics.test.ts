import { getEventListeners } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "../clients/interleaving-kit.js";
import { gatedPromise } from "../support/fault-injection.js";
import {
	removeTempDirSync,
	setupTestEnvironment,
} from "../clients/test-utils.js";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";

const mocked = vi.hoisted(() => ({
	service: null as unknown,
	warmAttached: false,
	attachedDiagnostics: vi.fn(),
	// #533: classifyCascadeWaitTier is mocked at the module boundary so each
	// test controls the "tier3-silent vs waits" verdict directly, without
	// wiring the full getServersForFileWithConfig/capability-snapshot chain
	// cascade-tier.test.ts already exercises for the classifier itself.
	cascadeTier: "waits" as "waits" | "tier3-silent",
}));

vi.mock("../../clients/warm-attach.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/warm-attach.js")>()),
	isWarmAttached: () => mocked.warmAttached,
	tryWarmAttachedDiagnostics: (...args: unknown[]) =>
		mocked.attachedDiagnostics(...args),
}));

// #631: `groupFilesByPrimaryServer`/`runPerServerGroups` are the REAL
// per-server-group scheduling primitives (`tools/lsp-diagnostics.ts` now
// imports them from this module instead of using a flat, server-oblivious
// pool) — only the service the singleton hands out is a double, installed
// through the lifecycle seam. Keeping the real grouping/scheduling
// implementations is what lets the "#631 per-server scheduling" describe
// block below actually exercise the property under test (never >1 in-flight
// touch per server group), rather than a mock that would trivially satisfy it
// either way.
vi.mock("../../clients/lsp/wait-policy/index.js", () => ({
	classifyCascadeWaitTier: () => mocked.cascadeTier,
}));

const reconcileScanDiagnosticsMock = vi.fn().mockReturnValue(true);

vi.mock("../../clients/widget-state.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/widget-state.js")>()),
	reconcileScanDiagnostics: (...args: unknown[]) =>
		reconcileScanDiagnosticsMock(...args),
	retireWidgetCitedRows: () => 0,
}));

import {
	checkFile,
	createLspDiagnosticsTool,
} from "../../tools/lsp-diagnostics.js";
import type { ToolData } from "../../tools/tool-data.js";
import {
	normalizeMapKey,
	toDisplayPath,
	toPosix,
} from "../../clients/path-utils.js";
import { withPlatform } from "../support/platform-stub.js";
import { _setServersForFileForTests } from "../../clients/lsp/config.js";
import { type LSPServerInfo } from "../../clients/lsp/server.js";
import {
	type DiskChange,
	subscribeDiskChange,
} from "../../clients/disk-changes.js";
import { lookForOutOfBandChanges } from "../../clients/out-of-band-changes.js";
import { resetProjectLensConfigCache } from "../../clients/project-lens-config.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { RUNTIME_CONFIG } from "../../clients/runtime-config.js";
import { installLspService } from "../support/lsp-service-seam.js";
import { useConfigPath } from "../support/global-config.js";
const setConfigPath = useConfigPath();

/**
 * The mocked LSP service every case reads through `mocked.service`. #4397: it
 * used to be installed only by the first describe's `beforeEach`, so the
 * carve-out describe below ran on whatever service an earlier case left
 * behind, and on `null` when a shuffle put it first.
 */
function resetServiceDouble() {
	mocked.cascadeTier = "waits";
	mocked.warmAttached = false;
	mocked.attachedDiagnostics.mockReset();
	reconcileScanDiagnosticsMock.mockReset().mockReturnValue(true);
	mocked.service = installLspService(
		makeLspServiceDouble({
			getDiagnostics: vi.fn().mockImplementation(async (filePath: string) => {
				if (filePath.endsWith("bad.ts")) {
					return [
						{
							severity: 1,
							message: "Type 'string' is not assignable to type 'number'.",
							range: {
								start: { line: 0, character: 16 },
								end: { line: 0, character: 24 },
							},
							source: "ts",
						},
					];
				}
				return [];
			}),
			getDiagnosticsHealth: vi.fn().mockReturnValue(undefined),
			// A live TypeScript client has a capability snapshot; the tier it
			// classifies to is `mocked.cascadeTier`.
			getCapabilitySnapshots: vi
				.fn()
				.mockResolvedValue([{ serverId: "typescript" }]),
			runWorkspaceDiagnostics: vi.fn(),
			// #2598: `collectDiagnosticsForFile` now touches unconditionally —
			// the real `LSPService` defines `touchFile` on every shape, so the
			// probe that used to route this suite down an `openFile` arm is
			// gone. `undefined` is what the real `touchFile` resolves to when
			// it resolves NO client for the file (clients/lsp/index.ts, the
			// `no_clients` return), and it is the state these cases want: the
			// tool falls through to `getDiagnostics`, where their fixtures
			// live. Cases that want the touch itself to answer install their
			// own `touchFile` on the double, or call `answerTouches`.
			touchFile: vi.fn(async () => undefined),
		}),
	);
}

/**
 * #5258: a collecting touch that resolved a file's clients answers with a
 * confirmation kind (clients/lsp/index.ts); the default double's `undefined`
 * touch is a read no client answered, which never reads clean. A case that
 * models an answered read routes the touch through the double's own
 * `getDiagnostics` fixtures; `answered` names the files a client serves.
 */
function answerTouches(answered: (file: string) => boolean = () => true) {
	const service = mocked.service as any;
	service.touchFile = vi.fn(async (file: string) =>
		answered(file)
			? { diags: await service.getDiagnostics(file), confirmation: "confirmed" }
			: undefined,
	);
}

describe("lsp_diagnostics tool", () => {
	beforeEach(resetServiceDouble);

	// Recurrence prevented: #5287 (alignment routine, family 4). The same
	// no-server state had three wordings: write time said "no language server
	// handles this file", this tool said "no LSP server configured", and
	// `lsp_navigation` told the reader to install a server that cannot help.
	it("says no language server handles the file, in the write-time wording (#5287)", async () => {
		(mocked.service as any).getDiagnosticsHealth = vi.fn().mockReturnValue({
			health: "no_clients",
			serverCountAttempted: 0,
			serverCountReady: 0,
			mergedCount: 0,
		});
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-diag-unserved-"),
		);
		const file = path.join(tmpDir, "notes.unserved");
		fs.writeFileSync(file, "plain text\n");

		try {
			await withPlatform("win32", async () => {
				const result = (await createLspDiagnosticsTool().execute(
					"diag-unserved",
					{ path: file },
					new AbortController().signal,
					null,
					{ cwd: tmpDir },
				)) as any;
				const text = String(result.content[0]?.text);

				expect(text).toContain(
					`LSP unavailable for ${toDisplayPath(file)}: no language server handles this file; ready=0/0.`,
				);
				expect(text).not.toContain("no LSP server configured");
			});
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("renders the missing-path message under its native display path on win32", async () => {
		const env = setupTestEnvironment("pi-lens-lsp-diag-missing-win32-");
		try {
			const missing = path.join(env.tmpDir, "missing.ts");
			await withPlatform("win32", async () => {
				const result = (await createLspDiagnosticsTool().execute(
					"diag-missing-win32",
					{ path: missing, severity: "all" },
					new AbortController().signal,
					null,
					{ cwd: env.tmpDir },
				)) as any;
				const text = String(result.content[0]?.text);

				expect(text).toBe(
					`Path not found: ${toDisplayPath(normalizeMapKey(missing))}`,
				);
			});
		} finally {
			env.cleanup();
		}
	});

	it("renders the clean directory header under its native display path on win32", async () => {
		answerTouches();
		const env = setupTestEnvironment("pi-lens-lsp-diag-dir-win32-clean-");
		try {
			const cleanDir = path.join(env.tmpDir, "clean");
			fs.mkdirSync(cleanDir, { recursive: true });
			fs.writeFileSync(path.join(cleanDir, "clean.ts"), "const value = 1;\n");
			await withPlatform("win32", async () => {
				const clean = (await createLspDiagnosticsTool().execute(
					"diag-dir-win32-clean",
					{ path: cleanDir, severity: "all", concurrency: 2 },
					new AbortController().signal,
					null,
					{ cwd: env.tmpDir },
				)) as any;
				const cleanText = String(clean.content[0]?.text);
				expect(clean.details?.totalDiagnostics).toBe(0);
				expect(cleanText).toContain(
					`Directory: ${toDisplayPath(normalizeMapKey(cleanDir))}`,
				);
			});
		} finally {
			env.cleanup();
		}
	});

	it("renders the findings directory header and finding path natively on win32", async () => {
		answerTouches();
		const env = setupTestEnvironment("pi-lens-lsp-diag-dir-win32-findings-");
		try {
			const mixedDir = path.join(env.tmpDir, "mixed");
			fs.mkdirSync(path.join(mixedDir, "sub"), { recursive: true });
			fs.writeFileSync(
				path.join(mixedDir, "sub", "bad.ts"),
				"const value: number = 'oops';\n",
			);
			await withPlatform("win32", async () => {
				const mixed = (await createLspDiagnosticsTool().execute(
					"diag-dir-win32-mixed",
					{ path: mixedDir, severity: "all", concurrency: 2 },
					new AbortController().signal,
					null,
					{ cwd: env.tmpDir },
				)) as any;
				const mixedText = String(mixed.content[0]?.text);
				expect(mixed.details?.totalDiagnostics).toBeGreaterThan(0);
				expect(mixedText).toContain(
					`Directory: ${toDisplayPath(normalizeMapKey(mixedDir))}`,
				);
				expect(mixedText).toContain(`${toDisplayPath("sub/bad.ts")}:1:`);
				expect(mixedText).not.toContain("sub/bad.ts:");
			});
		} finally {
			env.cleanup();
		}
	});

	it("renders batch finding locations under their native display path on win32", async () => {
		answerTouches();
		const env = setupTestEnvironment("pi-lens-lsp-diag-batch-win32-");
		try {
			const file = path.join(env.tmpDir, "sub", "bad.ts");
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, "const value: number = 'oops';\n");
			await withPlatform("win32", async () => {
				const result = (await createLspDiagnosticsTool().execute(
					"diag-batch-win32",
					{ paths: [file], severity: "all", auxiliary: "full" },
					new AbortController().signal,
					null,
					{ cwd: env.tmpDir },
				)) as any;
				const text = String(result.content[0]?.text);

				expect(text).toContain(`${toDisplayPath(normalizeMapKey(file))}:1:`);
				expect(text).not.toContain(`${normalizeMapKey(file)}:1:`);
				// Internal outcome keys stay POSIX.
				expect(result.details?.outcomes?.[0]?.file).toBe(
					toPosix(normalizeMapKey(file)),
				);
			});
		} finally {
			env.cleanup();
		}
	});

	it("uses attached diagnostics for a batch without local warm-up or touches", async () => {
		const touchFile = vi.fn();
		const ensureWarmForSweep = vi.fn();
		(mocked.service as any).touchFile = touchFile;
		(mocked.service as any).ensureWarmForSweep = ensureWarmForSweep;
		mocked.warmAttached = true;
		mocked.attachedDiagnostics.mockResolvedValue({
			available: true,
			response: {
				binding: { boundToCurrentDisk: true },
				diagnostics: [
					{
						severity: 1,
						message: "from incumbent",
						range: {
							start: { line: 0, character: 0 },
							end: { line: 0, character: 1 },
						},
						source: "ts",
					},
				],
			},
		});
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-diag-attached-"),
		);
		const file = path.join(tmpDir, "attached.ts");
		fs.writeFileSync(file, "const value = 1;\n");

		try {
			const result = (await createLspDiagnosticsTool().execute(
				"diag-attached",
				{ paths: [file], severity: "all", waitMs: 321, serverScope: "all" },
				new AbortController().signal,
				null,
				{ cwd: "." },
			)) as any;

			expect(result.details?.totalDiagnostics).toBe(1);
			expect(String(result.content[0]?.text)).toContain("from incumbent");
			expect(mocked.attachedDiagnostics).toHaveBeenCalledWith(
				toPosix(file),
				"const value = 1;\n",
				321,
				"sweep",
				["opengrep", "ast-grep", "zizmor", "typos"],
				undefined,
				// #6433: the standalone query's local touch is a saved touch, so
				// its warm request carries the same declaration.
				true,
			);
			expect(ensureWarmForSweep).not.toHaveBeenCalled();
			expect(touchFile).not.toHaveBeenCalled();
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	// Recurrence (#4944 review F2): the exclusion reached only the local touch, so
	// a warm incumbent started without the flag still delivered its ast-grep rows
	// to a batch that had switched ast-grep off.
	it("drops a switched-off auxiliary's attached rows from a batch and keeps the others (#4944)", async () => {
		mocked.warmAttached = true;
		const row = (message: string, serverId: string) => ({
			severity: 1,
			message,
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 1 },
			},
			source: serverId,
			serverId,
		});
		mocked.attachedDiagnostics.mockResolvedValue({
			available: true,
			response: {
				binding: { boundToCurrentDisk: true },
				diagnostics: [
					row("from incumbent ts", "typescript"),
					row("from incumbent ast-grep", "ast-grep"),
				],
			},
		});
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-diag-attached-off-"),
		);
		const file = path.join(tmpDir, "attached.ts");
		fs.writeFileSync(file, "const value = 1;\n");
		try {
			const run = async (getFlag?: (name: string) => boolean) =>
				String(
					(
						(await createLspDiagnosticsTool(
							undefined,
							undefined,
							undefined,
							getFlag,
						).execute(
							"diag-attached-off",
							{
								paths: [file],
								severity: "all",
								waitMs: 321,
								serverScope: "all",
							},
							new AbortController().signal,
							null,
							{ cwd: "." },
						)) as any
					).content[0]?.text,
				);

			// The control: with the switch unset the fixture does deliver the row.
			expect(await run()).toContain("from incumbent ast-grep");
			const controlAux = mocked.attachedDiagnostics.mock.calls.at(-1)?.[4] as
				| string[]
				| undefined;
			expect(controlAux).toContain("ast-grep");
			const off = await run((name) => name === "no-ast-grep");
			expect(off).toContain("from incumbent ts");
			expect(off).not.toContain("from incumbent ast-grep");
			const offAux = mocked.attachedDiagnostics.mock.calls.at(-1)?.[4] as
				| string[]
				| undefined;
			expect(offAux).not.toContain("ast-grep");
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	// Recurrence (#4947 r2 verify N1): the receipt dropped a switched-off
	// server's rows but kept its id, so the check rendered ast-grep as a scanner
	// that "did not answer" beside "Switched off, not run: ast-grep."
	it("drops a switched-off auxiliary from the incumbent's coverage gap and keeps the others (#4944)", async () => {
		mocked.warmAttached = true;
		mocked.attachedDiagnostics.mockResolvedValue({
			available: true,
			response: {
				binding: { boundToCurrentDisk: true },
				diagnostics: [],
				confirmation: "partial",
				unconfirmedServerIds: ["ast-grep", "typos"],
			},
		});
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-diag-attached-off-gap-"),
		);
		const file = path.join(tmpDir, "attached.ts");
		fs.writeFileSync(file, "const value = 1;\n");
		try {
			const gap = async (getFlag?: (name: string) => boolean) =>
				(
					(await createLspDiagnosticsTool(
						undefined,
						undefined,
						undefined,
						getFlag,
					).execute(
						"diag-attached-off-gap",
						{ path: file, severity: "all", waitMs: 321, serverScope: "all" },
						new AbortController().signal,
						null,
						{ cwd: "." },
					)) as any
				).details?.unconfirmedServerIds;

			// The control: with the switch unset the incumbent's gap is reported.
			expect(await gap()).toEqual(["ast-grep", "typos"]);
			expect(await gap((name) => name === "no-ast-grep")).toEqual(["typos"]);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	// Recurrence (#6528 review F2): the query's touch named no session, so the
	// late answer was told to that conversation a second time.
	it("names the conversation in a one-file query's touch, not in a sweep's", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lsp-who-"));
		const file = path.join(tmpDir, "good.ts");
		fs.writeFileSync(file, "const value = 1;\n");
		const touchFile = (
			mocked.service as { touchFile: ReturnType<typeof vi.fn> }
		).touchFile;
		const run = (params: Record<string, unknown>) =>
			createLspDiagnosticsTool().execute(
				"diag-who",
				{ severity: "all", auxiliary: "full", ...params },
				new AbortController().signal,
				null,
				{ cwd: ".", sessionManager: { getSessionId: () => "session-a" } },
			);
		try {
			await run({ path: file });
			expect(touchFile.mock.calls.at(-1)?.[2]).toMatchObject({
				explicitQuery: true,
				sessionId: "session-a",
			});
			touchFile.mockClear();
			await run({ paths: [file, file] });
			expect(touchFile).toHaveBeenCalled();
			expect(touchFile.mock.calls.at(-1)?.[2]).not.toHaveProperty("sessionId");
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	// #3405: the explicit query reads the file from disk, so the bytes it pushes
	// ARE the file's saved state — it declares the touch a save. Recurrence it
	// prevents: for a save-triggered server (Expert publishes only after a
	// project recompile, which only didSave schedules) this path returned zero
	// diagnostics for every file and the tool reported them CLEAN.
	it("declares the explicit query's touch a save", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lsp-saved-"));
		const file = path.join(tmpDir, "good.ts");
		fs.writeFileSync(file, "const value = 1;\n");
		try {
			await createLspDiagnosticsTool().execute(
				"diag-saved",
				{ path: file, severity: "all" },
				new AbortController().signal,
				null,
				{ cwd: "." },
			);
			expect(
				(mocked.service as { touchFile: ReturnType<typeof vi.fn> }).touchFile,
			).toHaveBeenCalledWith(
				toPosix(file),
				"const value = 1;\n",
				expect.objectContaining({ source: "lsp_diagnostics", saved: true }),
			);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("returns a bounded result instead of syncing an oversized file", async () => {
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-too-large-"),
		);
		const file = path.join(tmpDir, "huge.ts");
		const content = `${"x".repeat(RUNTIME_CONFIG.pipeline.lspMaxFileBytes + 1)}\n`;
		fs.writeFileSync(file, content);
		resetDegradationLedger();
		try {
			const tool = createLspDiagnosticsTool();
			const single = (await tool.execute(
				"diag-too-large",
				{ path: file, severity: "all" },
				new AbortController().signal,
				null,
				{ cwd: tmpDir },
			)) as any;
			expect(single.content[0].text).toBe(
				`file too large for LSP diagnostics (${Buffer.byteLength(content)} bytes > ${RUNTIME_CONFIG.pipeline.lspMaxFileBytes} limit)`,
			);
			expect(
				(mocked.service as { touchFile: ReturnType<typeof vi.fn> }).touchFile,
			).not.toHaveBeenCalled();

			const batch = (await tool.execute(
				"diag-too-large-batch",
				{ paths: [file], severity: "all" },
				new AbortController().signal,
				null,
				{ cwd: tmpDir },
			)) as any;
			expect(batch.content[0].text).toContain(
				"Outcomes: clean=0, findings=0, unsupported=0, unavailable=0, failed=0, too_large=1, inconclusive=0",
			);
			expect(batch.content[0].text).toContain(
				`file too large for LSP diagnostics (${Buffer.byteLength(content)} bytes > ${RUNTIME_CONFIG.pipeline.lspMaxFileBytes} limit)`,
			);
			expect(batch.details.cleanFiles).toBe(0);
			expect(
				getDegradationSummary().find(
					(group) => group.kind === "lsp-diagnostics-file-too-large",
				)?.count,
			).toBe(1);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("checks explicit filePaths as a batch", async () => {
		const tool = createLspDiagnosticsTool();
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lsp-diag-"));
		const good = path.join(tmpDir, "good.ts");
		const bad = path.join(tmpDir, "bad.ts");
		fs.writeFileSync(good, "const value = 1;\n");
		fs.writeFileSync(bad, "const value: number = 'oops';\n");

		try {
			const result = (await tool.execute(
				"diag-batch",
				{ paths: [good, bad], severity: "all", concurrency: 2 },
				new AbortController().signal,
				null,
				{ cwd: "." },
			)) as any;

			expect(result.isError).toBeUndefined();
			expect(result.details?.mode).toBe("batch");
			expect(result.details?.filesChecked).toBe(2);
			expect(result.details?.totalDiagnostics).toBe(1);
			expect(String(result.content[0]?.text)).toContain("Files checked: 2");
			expect(String(result.content[0]?.text)).toContain("not assignable");
			expect(
				(mocked.service as { touchFile: ReturnType<typeof vi.fn> }).touchFile,
			).toHaveBeenCalledTimes(2);
			expect(
				(
					mocked.service as {
						runWorkspaceDiagnostics: ReturnType<typeof vi.fn>;
					}
				).runWorkspaceDiagnostics,
			).not.toHaveBeenCalled();
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("reports normalized explicit paths in input order and rejects over-cap batches (#837)", async () => {
		const tool = createLspDiagnosticsTool();
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-diag-contract-"),
		);
		const file = path.join(tmpDir, "one.ts");
		fs.writeFileSync(file, "const value = 1;\n");
		try {
			const normalized = (await tool.execute(
				"diag-normalized",
				{ paths: [path.join(tmpDir, ".", "one.ts")] },
				new AbortController().signal,
				null,
				{ cwd: tmpDir },
			)) as any;
			expect(normalized.details?.outcomes?.[0]?.file).toBe(
				toPosix(path.normalize(file)),
			);

			const overCap = (await tool.execute(
				"diag-over-cap",
				{ paths: Array.from({ length: 101 }, (_, i) => `f${i}.ts`) },
				new AbortController().signal,
				null,
				{ cwd: tmpDir },
			)) as any;
			expect(overCap.isError).toBe(true);
			expect(String(overCap.content[0]?.text)).toContain("at most 100");
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("returns honest mixed per-file outcomes and aggregate counts (#837)", async () => {
		answerTouches(
			(file) => file.endsWith("clean.ts") || file.endsWith("bad.ts"),
		);
		const tool = createLspDiagnosticsTool();
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-diag-outcomes-"),
		);
		const files = [
			"clean.ts",
			"bad.ts",
			"unsupported.txt",
			"unavailable.ts",
		].map((name) => path.join(tmpDir, name));
		for (const file of files) fs.writeFileSync(file, "const value = 1;\n");
		(mocked.service as any).getDiagnosticsHealth = vi.fn((file: string) =>
			file.endsWith("unavailable.ts")
				? { health: "no_clients", serverCountAttempted: 1, serverCountReady: 0 }
				: undefined,
		);
		try {
			const result = (await tool.execute(
				"diag-outcomes",
				{ paths: files, concurrency: 2 },
				new AbortController().signal,
				null,
				{ cwd: tmpDir },
			)) as any;
			expect(result.details?.outcomeCounts).toMatchObject({
				clean: 1,
				findings: 1,
				unsupported: 1,
				unavailable: 1,
			});
			// Unsupported and unavailable files were never checked, so they are not clean.
			expect(result.details?.cleanFiles).toBe(
				result.details?.outcomeCounts.clean,
			);
			expect(result.details?.outcomes.map((entry: any) => entry.file)).toEqual(
				files.map(toPosix),
			);
			expect(String(result.content[0]?.text)).toContain("Outcomes:");
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	// Shape 4 (an abort listener is a watcher: released on every settle path).
	// `collectBatchDiagnostics` raced each file against the call's signal with a
	// private listener nothing removed, so a 100-file batch left 100 dead
	// listeners on the tool call's signal.
	it("a finished batch leaves no abort listener per file on the call's signal", async () => {
		const tool = createLspDiagnosticsTool();
		const call = new AbortController();
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-diag-abort-listeners-"),
		);
		const files = ["a.ts", "b.ts", "c.ts"].map((name) =>
			path.join(tmpDir, name),
		);
		for (const file of files) fs.writeFileSync(file, "const value = 1;\n");
		try {
			const result = (await tool.execute(
				"diag-abort-listeners",
				{ paths: files, concurrency: 1 },
				call.signal,
				null,
				{ cwd: tmpDir },
			)) as any;
			expect(result.details?.filesChecked).toBe(3);
			expect(getEventListeners(call.signal, "abort")).toHaveLength(0);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	// Recurrence: AGENTS.md shape 83. `batchFileDeadlineMs` spelled the
	// positive-finite guard by hand beside `toPositiveFinite`. A knob value that
	// is not a positive number reads as the 15 s default, so the deadline fires
	// at 15 s and words the reason `File check exceeded 15000ms.`; a deadline
	// taken from the value (zero or less) fires at once with that number.
	it.each(["0", "-1", "abc", ""])(
		"reads PI_LENS_LSP_BATCH_FILE_MS=%j as the default per-file deadline",
		async (value) => {
			vi.stubEnv("PI_LENS_LSP_BATCH_FILE_MS", value);
			const tool = createLspDiagnosticsTool();
			const controller = new AbortController();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-deadline-knob-"),
			);
			const file = path.join(tmpDir, "a.ts");
			fs.writeFileSync(file, "const value = 1;\n");
			const touchFile = vi.fn(
				() =>
					new Promise((resolve) => {
						controller.signal.addEventListener("abort", () =>
							resolve(undefined),
						);
					}),
			);
			(mocked.service as any).touchFile = touchFile;
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				const pending = tool.execute(
					"diag-deadline-knob",
					{ paths: [file], concurrency: 1, waitMs: 1 },
					controller.signal,
					null,
					{ cwd: process.cwd() },
				);
				// #4909: the check can take over the default 1 s to start on a loaded host.
				await vi.waitFor(() => expect(touchFile).toHaveBeenCalled(), {
					timeout: 5_000,
				});
				await vi.advanceTimersByTimeAsync(15_000);
				const result = (await pending) as any;
				expect(result.details?.outcomes?.[0]?.reason).toBe(
					"File check exceeded 15000ms.",
				);
			} finally {
				controller.abort();
				vi.useRealTimers();
				vi.unstubAllEnvs();
				removeTempDirSync(tmpDir);
			}
		},
	);

	// #4907: Node arms a timer delay above 2^31-1 ms (24.8 days) as 1 ms, so a
	// 30-day PI_LENS_LSP_BATCH_FILE_MS gave every file a deadline that expired at
	// once and worded `File check exceeded 2592000000ms.` The delay the deadline
	// arms is the case; the abort releases the in-flight file at once.
	it("arms a thirty-day per-file deadline at the timer ceiling, not 1 ms", async () => {
		vi.stubEnv("PI_LENS_LSP_BATCH_FILE_MS", "2592000000");
		const tool = createLspDiagnosticsTool();
		const controller = new AbortController();
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-diag-deadline-ceiling-"),
		);
		const file = path.join(tmpDir, "a.ts");
		fs.writeFileSync(file, "const value = 1;\n");
		const gate = gatedPromise<unknown>();
		(mocked.service as any).touchFile = vi.fn(() => {
			queueMicrotask(() => controller.abort());
			return gate.promise;
		});
		const real = globalThis.setTimeout;
		const delays: number[] = [];
		const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			handler: () => void,
			ms?: number,
		) => {
			delays.push(Number(ms));
			return real(handler, ms);
		}) as unknown as typeof setTimeout);
		try {
			await tool.execute(
				"diag-deadline-ceiling",
				{ paths: [file], concurrency: 1, waitMs: 1 },
				controller.signal,
				null,
				{ cwd: process.cwd() },
			);
			expect(delays).toContain(2_147_483_647);
			expect(Math.max(...delays)).toBeLessThanOrEqual(2_147_483_647);
		} finally {
			spy.mockRestore();
			gate.resolve(undefined);
			vi.unstubAllEnvs();
			removeTempDirSync(tmpDir);
		}
	});

	it("bounds an in-flight file and the whole batch on abort (#837)", async () => {
		const previous = process.env.PI_LENS_LSP_BATCH_FILE_MS;
		// #5645: far past the test's own 5 s budget, so only the abort can release
		// the in-flight file. The bound is read from the outcome's reason below,
		// not from elapsed time: a wall-clock `< 500` margin read 512 on a loaded
		// shard because the abort was released correctly but late.
		process.env.PI_LENS_LSP_BATCH_FILE_MS = "30000";
		const tool = createLspDiagnosticsTool();
		const controller = new AbortController();
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-diag-abort-contract-"),
		);
		const files = ["a.ts", "b.ts"].map((name) => path.join(tmpDir, name));
		for (const file of files) fs.writeFileSync(file, "const value = 1;\n");
		// #5005 F3: the abort lands while a file is in flight, constructed from the
		// file's own touch instead of a 20 ms wall-clock timer. The answer route
		// looks for out-of-band changes before the batch (#4532 gap 5), and that
		// look legitimately precedes the first file, so a short timer can fire
		// inside the look and leave the batch with no file in flight.
		(mocked.service as any).touchFile = vi.fn(() => {
			setTimeout(() => controller.abort(), 0);
			return new Promise(() => {});
		});
		const pending = tool.execute(
			"diag-abort-contract",
			{ paths: files, concurrency: 1, waitMs: 1 },
			controller.signal,
			null,
			{ cwd: process.cwd() },
		);
		try {
			const result = (await pending) as any;
			// The abort, not the per-file deadline, released the in-flight file: the
			// deadline path words its reason `File check exceeded <n>ms.`.
			expect(result.details?.outcomes?.[0]?.reason).toBe(
				"Batch aborted before this file completed.",
			);
			expect(result.details?.outcomeCounts?.inconclusive).toBe(1);
			expect(result.details?.incompleteFiles).toBe(1);
			expect(String(result.content[0]?.text)).toContain(
				"Batch incomplete: 1 file was never started",
			);
		} finally {
			removeTempDirSync(tmpDir);
			if (previous === undefined) delete process.env.PI_LENS_LSP_BATCH_FILE_MS;
			else process.env.PI_LENS_LSP_BATCH_FILE_MS = previous;
		}
	});

	// Recurrence prevented: #6758 (B2). The folder form had a second renderer
	// that ignored the never-started files: an interrupted `path=<folder>` scan
	// counted them as scanned and named them nowhere.
	it.each(["path", "paths"] as const)(
		"names the files an interrupted folder scan never started (%s)",
		async (form) => {
			answerTouches();
			const env = setupTestEnvironment("pi-lens-lsp-diag-folder-abort-");
			const controller = new AbortController();
			try {
				const dir = path.join(env.tmpDir, "scan");
				fs.mkdirSync(dir);
				for (const name of ["a.ts", "b.ts", "c.ts"])
					fs.writeFileSync(path.join(dir, name), "const v = 1;\n");
				const result = (await createLspDiagnosticsTool().execute(
					"diag-folder-abort",
					form === "path"
						? { path: dir, concurrency: 1 }
						: { paths: [dir], concurrency: 1 },
					controller.signal,
					// Aborts after the first file completes: two never start.
					() => controller.abort(),
					{ cwd: env.tmpDir },
				)) as any;
				const text = String(result.content[0]?.text);

				expect(text).toContain(
					form === "path" ? "Files scanned: 1" : "Files checked: 1",
				);
				expect(text).toContain(
					"Batch incomplete: 2 files were never started because the batch was aborted.",
				);
				expect(text).not.toContain("No diagnostics found");
				expect(result.details?.incompleteFiles).toBe(2);
			} finally {
				env.cleanup();
			}
		},
	);

	// Recurrence prevented: #6758. File errors of a folder scan sat only in
	// `details`, which MCP drops.
	it("prints a folder scan's file errors in the text", async () => {
		answerTouches();
		const service = mocked.service as any;
		const answered = service.touchFile;
		const env = setupTestEnvironment("pi-lens-lsp-diag-folder-error-");
		try {
			const gone = path.join(env.tmpDir, "b.ts");
			for (const name of ["a.ts", "b.ts"])
				fs.writeFileSync(path.join(env.tmpDir, name), "const v = 1;\n");
			// The walk lists b.ts; it is gone when its turn comes.
			service.touchFile = vi.fn(async (file: string, ...rest: unknown[]) => {
				fs.rmSync(gone, { force: true });
				return answered(file, ...rest);
			});
			const result = (await createLspDiagnosticsTool().execute(
				"diag-folder-error",
				{ path: env.tmpDir, concurrency: 1 },
				new AbortController().signal,
				null,
				{ cwd: env.tmpDir },
			)) as any;
			const text = String(result.content[0]?.text);

			expect(text).toContain("File errors:");
			expect(text).toContain("b.ts: path not found");
		} finally {
			env.cleanup();
		}
	});

	it("short-circuits the batch fan-out when the signal is already aborted (#343)", async () => {
		// #2499 / PR #2957: the shared results overload must preserve the retired
		// local pool's contract: unstarted files are absent, not undefined entries.
		const tool = createLspDiagnosticsTool();
		const controller = new AbortController();
		controller.abort();

		const result = (await tool.execute(
			"diag-batch-aborted",
			{
				paths: ["/proj/a.ts", "/proj/b.ts", "/proj/c.ts"],
				severity: "all",
				concurrency: 2,
			},
			controller.signal,
			null,
			{ cwd: "." },
		)) as any;

		// No file was opened in the language server — the worker loop saw the
		// aborted signal and returned before scheduling any file.
		expect(
			(mocked.service as { touchFile: ReturnType<typeof vi.fn> }).touchFile,
		).not.toHaveBeenCalled();
		// Still returns a (partial) batch result, not a throw.
		expect(result.isError).toBeUndefined();
		expect(result.details?.mode).toBe("batch");
		expect(result.details?.filesChecked).toBe(0);
		expect(result.details?.totalDiagnostics).toBe(0);
	});

	it("spends no declaration walk on an already-aborted call (#5005 F3)", async () => {
		// Recurrence: the answer route's pre-answer look (#4532 gap 5) ran its
		// whole forced walk for a call whose signal was already aborted, so an
		// abandoned call paid a walk and published a declaration for an answer
		// nobody reads.
		const touchFile = vi.fn(async () => undefined);
		(mocked.service as any).touchFile = touchFile;
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-diag-abort-look-"),
		);
		const file = path.join(tmpDir, "a.ts");
		fs.writeFileSync(file, "const value = 1;\n");
		const published: DiskChange[] = [];
		const unsubscribe = subscribeDiskChange(
			"probe-5005-f3",
			(change) => {
				published.push(change);
			},
			["out-of-band"],
		);
		const run = (signal: AbortSignal) =>
			createLspDiagnosticsTool().execute(
				"diag-abort-look",
				{ paths: [file], severity: "all", concurrency: 1 },
				signal,
				null,
				{ cwd: tmpDir },
			) as Promise<any>;
		try {
			// The baseline look records the root's empty declaration population.
			await run(new AbortController().signal);
			expect(touchFile).toHaveBeenCalledTimes(1);
			// A declaration the call's own forced walk would publish...
			const ambient = path.join(tmpDir, "types", "ambient.d.ts");
			fs.mkdirSync(path.dirname(ambient), { recursive: true });
			fs.writeFileSync(ambient, "declare const A: number;\n");
			published.length = 0;
			touchFile.mockClear();
			const aborted = new AbortController();
			aborted.abort();
			const abandoned = await run(aborted.signal);
			// No file is started for an answer the caller already abandoned.
			expect(touchFile).not.toHaveBeenCalled();
			expect(abandoned.details?.filesChecked).toBe(0);
			// A look of this root now joins whatever pass the aborted call may have
			// started, so a background publish is observed here rather than racing
			// the assertions. The interval is pinned wide, so this look itself
			// cannot walk; only the aborted call's own `"always"` demand could.
			const priorInterval = process.env.PI_LENS_DECLARATION_LOOK_MS;
			process.env.PI_LENS_DECLARATION_LOOK_MS = "600000";
			try {
				await lookForOutOfBandChanges(tmpDir, "tool_call");
			} finally {
				if (priorInterval === undefined)
					delete process.env.PI_LENS_DECLARATION_LOOK_MS;
				else process.env.PI_LENS_DECLARATION_LOOK_MS = priorInterval;
			}
			// ...is not published for an answer the caller already abandoned.
			expect(published).toEqual([]);
			// Control: a live call publishes it, so the aborted call left the walk
			// record untouched rather than the declaration unreadable.
			await run(new AbortController().signal);
			expect(
				published.some((change) =>
					(change.pathChanges ?? []).some(
						(entry) => entry.filePath === ambient && entry.type === "created",
					),
				),
			).toBe(true);
		} finally {
			unsubscribe();
			removeTempDirSync(tmpDir);
		}
	});

	it("short-circuits the directory fan-out when the signal is already aborted (#343)", async () => {
		const tool = createLspDiagnosticsTool();
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lsp-diag-"));
		fs.writeFileSync(path.join(tmpDir, "a.ts"), "const value = 1;\n");
		fs.writeFileSync(path.join(tmpDir, "b.ts"), "const value = 2;\n");
		const controller = new AbortController();
		controller.abort();

		try {
			const result = (await tool.execute(
				"diag-dir-aborted",
				{ path: tmpDir, severity: "all", concurrency: 2 },
				controller.signal,
				null,
				{ cwd: "." },
			)) as any;

			// Files were collected by the walk (filesScanned reflects that), but the
			// abort-aware fan-out opened NONE of them in the language server — the
			// #343 invariant: no in-flight files after the turn is abandoned.
			expect(
				(mocked.service as { touchFile: ReturnType<typeof vi.fn> }).touchFile,
			).not.toHaveBeenCalled();
			expect(result.isError).toBeUndefined();
			expect(result.details?.mode).toBe("directory");
			expect(result.details?.totalDiagnostics).toBe(0);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("skips canonical excluded dirs during directory scans", async () => {
		const tool = createLspDiagnosticsTool();
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lsp-diag-"));
		const write = (rel: string, body = "const value = 1;\n") => {
			const full = path.join(tmpDir, rel);
			fs.mkdirSync(path.dirname(full), { recursive: true });
			fs.writeFileSync(full, body);
		};

		write("src/good.ts");
		for (const dir of [
			".claude/worktrees/session",
			".codex",
			".pi/agent",
			".agents",
			".worktrees/branch",
			".pi-lens/cache",
			"vendor/lib",
			"third_party/lib",
			"third-party/lib",
		]) {
			write(`${dir}/bad.ts`, "const value: number = 'oops';\n");
		}

		try {
			const result = (await tool.execute(
				"diag-dir",
				{ path: tmpDir, severity: "all", concurrency: 2 },
				new AbortController().signal,
				null,
				{ cwd: "." },
			)) as any;

			expect(result.isError).toBeUndefined();
			expect(result.details?.mode).toBe("directory");
			expect(result.details?.filesScanned).toBe(1);
			expect(result.details?.totalDiagnostics).toBe(0);
			expect(String(result.content[0]?.text)).toContain("Files scanned: 1");

			const touchFile = (
				mocked.service as {
					touchFile: ReturnType<typeof vi.fn>;
				}
			).touchFile;
			const opened = touchFile.mock.calls.map(([filePath]) =>
				path.relative(tmpDir, String(filePath)).replace(/\\/g, "/"),
			);
			expect(opened).toEqual(["src/good.ts"]);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("scans a mixed .ts + .py directory as typescript, unchanged by the #2434 registry fold", async () => {
		const tool = createLspDiagnosticsTool();
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-diag-mixed-"),
		);
		fs.writeFileSync(path.join(tmpDir, "a.ts"), "const value = 1;\n");
		fs.writeFileSync(path.join(tmpDir, "b.py"), "value = 1\n");

		try {
			const result = (await tool.execute(
				"diag-dir-mixed",
				{ path: tmpDir, severity: "all", concurrency: 2 },
				new AbortController().signal,
				null,
				{ cwd: "." },
			)) as any;

			expect(result.isError).toBeUndefined();
			expect(result.details?.mode).toBe("directory");
			// typescript sits before python in SCAN_LANGUAGE_PRIORITY (same
			// relative order LANG_EXTENSIONS's ".ts" key had before ".py"), so the
			// directory scans as typescript and the python file is not opened.
			expect(result.details?.filesScanned).toBe(1);
			const touchFile = (
				mocked.service as { touchFile: ReturnType<typeof vi.fn> }
			).touchFile;
			const opened = touchFile.mock.calls.map(([filePath]) =>
				path.relative(tmpDir, String(filePath)).replace(/\\/g, "/"),
			);
			expect(opened).toEqual(["a.ts"]);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("scans a .ru-only directory as ruby (#2434 Changed: widened from the old LANG_EXTENSIONS table, which never named .ru)", async () => {
		const tool = createLspDiagnosticsTool();
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-diag-ru-"),
		);
		fs.writeFileSync(path.join(tmpDir, "config.ru"), "run MyApp\n");

		try {
			const result = (await tool.execute(
				"diag-dir-ru",
				{ path: tmpDir, severity: "all", concurrency: 2 },
				new AbortController().signal,
				null,
				{ cwd: "." },
			)) as any;

			expect(result.isError).toBeUndefined();
			expect(result.details?.mode).toBe("directory");
			expect(result.details?.filesScanned).toBe(1);
			const touchFile = (
				mocked.service as { touchFile: ReturnType<typeof vi.fn> }
			).touchFile;
			const opened = touchFile.mock.calls.map(([filePath]) =>
				path.relative(tmpDir, String(filePath)).replace(/\\/g, "/"),
			);
			expect(opened).toEqual(["config.ru"]);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("honors .pi-lens.json ignore patterns during directory scans (#243)", async () => {
		const tool = createLspDiagnosticsTool();
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-diag-ignore-"),
		);
		// Anchor the ignore matcher's git root at tmpDir + isolate from any global
		// ~/.pi-lens/config.json on the host so the scan is hermetic.
		fs.mkdirSync(path.join(tmpDir, ".git"));
		setConfigPath(path.join(tmpDir, "no-global.json"));
		resetProjectLensConfigCache();
		const write = (rel: string, body = "const value = 1;\n") => {
			const full = path.join(tmpDir, rel);
			fs.mkdirSync(path.dirname(full), { recursive: true });
			fs.writeFileSync(full, body);
		};
		fs.writeFileSync(
			path.join(tmpDir, ".pi-lens.json"),
			JSON.stringify({ ignore: ["generated/**", "**/*.gen.ts"] }),
		);
		write("src/good.ts");
		write("generated/big.ts", "const value: number = 'oops';\n");
		write("src/widget.gen.ts", "const value: number = 'oops';\n");

		try {
			const result = (await tool.execute(
				"diag-dir-ignore",
				{ path: tmpDir, severity: "all", concurrency: 2 },
				new AbortController().signal,
				null,
				{ cwd: "." },
			)) as any;

			// Only the non-ignored file is scanned — the dir glob and the file glob
			// from `.pi-lens.json` both suppress, not just the canonical dir list.
			expect(result.isError).toBeUndefined();
			expect(result.details?.filesScanned).toBe(1);
			const touchFile = (
				mocked.service as { touchFile: ReturnType<typeof vi.fn> }
			).touchFile;
			const opened = touchFile.mock.calls.map(([filePath]) =>
				path.relative(tmpDir, String(filePath)).replace(/\\/g, "/"),
			);
			expect(opened).toEqual(["src/good.ts"]);
		} finally {
			resetProjectLensConfigCache();
			removeTempDirSync(tmpDir);
		}
	});

	it("requires either path or paths", async () => {
		const tool = createLspDiagnosticsTool();
		const result = (await tool.execute(
			"diag-missing",
			{},
			new AbortController().signal,
			null,
			{ cwd: "." },
		)) as any;

		expect(result.isError).toBe(true);
		expect(String(result.content[0]?.text)).toContain(
			"path or paths is required",
		);
	});

	// #533: a push-only, silent-on-clean server's empty result is unconfirmed,
	// not clean — the batch aggregate must preserve that per-file discrimination
	// rather than collapsing an unconfirmed-majority result to "0 diagnostics".
	describe("#533 honest emptiness", () => {
		it("single file: renders unconfirmed instead of a bare clean when the server is tier3-silent", async () => {
			mocked.cascadeTier = "tier3-silent";
			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-unconf-"),
			);
			const clean = path.join(tmpDir, "clean.ts");
			fs.writeFileSync(clean, "const value = 1;\n");

			try {
				const result = (await tool.execute(
					"diag-unconfirmed-file",
					{ path: clean, severity: "all" },
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect(result.isError).toBeUndefined();
				expect(result.details?.totalDiagnostics).toBe(0);
				expect(result.details?.unconfirmed).toBe(true);
				expect(String(result.content[0]?.text)).toContain("unconfirmed");
				expect(String(result.content[0]?.text)).not.toBe(
					"No diagnostics found.",
				);
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("single file: still renders a plain clean result when the server is NOT tier3-silent", async () => {
			answerTouches();
			mocked.cascadeTier = "waits";
			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-confirmed-"),
			);
			const clean = path.join(tmpDir, "clean.ts");
			fs.writeFileSync(clean, "const value = 1;\n");

			try {
				const result = (await tool.execute(
					"diag-confirmed-file",
					{ path: clean, severity: "all" },
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect(result.isError).toBeUndefined();
				expect(result.details?.unconfirmed).toBe(false);
				expect(String(result.content[0]?.text)).toBe(
					"Primary LSP (typescript): confirmed clean.\n\nNo auxiliary findings.",
				);
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("batch: mixed found/clean/unconfirmed never collapses to a bare '0 diagnostics'", async () => {
			mocked.cascadeTier = "tier3-silent";
			// Every touch answers, and the real service tags each row with the
			// server that published it, so bad.ts's error is the primary's
			// answer. The silent primary's empty files are unconfirmed (an
			// unanswered read with findings would be counted too).
			const service = mocked.service as any;
			service.touchFile = vi.fn(async (file: string) => ({
				diags: (await service.getDiagnostics(file)).map(
					(row: Record<string, unknown>) => ({
						...row,
						serverId: "typescript",
					}),
				),
				confirmation: "confirmed",
			}));
			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-batch-mixed-"),
			);
			const bad = path.join(tmpDir, "bad.ts");
			const clean1 = path.join(tmpDir, "clean1.ts");
			const clean2 = path.join(tmpDir, "clean2.ts");
			fs.writeFileSync(bad, "const value: number = 'oops';\n");
			fs.writeFileSync(clean1, "const value = 1;\n");
			fs.writeFileSync(clean2, "const value = 2;\n");

			try {
				const result = (await tool.execute(
					"diag-batch-mixed",
					{ paths: [bad, clean1, clean2], severity: "all", concurrency: 2 },
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect(result.isError).toBeUndefined();
				expect(result.details?.totalDiagnostics).toBe(1);
				// bad.ts found a diagnostic (not counted as clean/unconfirmed); the two
				// clean-looking files are both unconfirmed since the server is
				// tier3-silent in this test.
				expect(result.details?.cleanFiles).toBe(0);
				expect(result.details?.unconfirmedFiles).toBe(2);
				expect(String(result.content[0]?.text)).toContain("unconfirmed");
				expect(String(result.content[0]?.text)).not.toContain(
					"No diagnostics found.",
				);
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("directory: an all-unconfirmed clean scan never renders as a bare 'No diagnostics found.'", async () => {
			mocked.cascadeTier = "tier3-silent";
			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-dir-unconf-"),
			);
			fs.writeFileSync(path.join(tmpDir, "a.ts"), "const value = 1;\n");
			fs.writeFileSync(path.join(tmpDir, "b.ts"), "const value = 2;\n");

			try {
				const result = (await tool.execute(
					"diag-dir-unconfirmed",
					{ path: tmpDir, severity: "all", concurrency: 2, auxiliary: "full" },
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect(result.isError).toBeUndefined();
				expect(result.details?.mode).toBe("directory");
				expect(result.details?.totalDiagnostics).toBe(0);
				expect(result.details?.cleanFiles).toBe(0);
				expect(result.details?.unconfirmedFiles).toBe(2);
				expect(String(result.content[0]?.text)).toContain("unconfirmed");
				expect(String(result.content[0]?.text)).not.toContain(
					"No diagnostics found.",
				);
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("directory: preserves the bounded outcome for an oversized file (#3408)", async () => {
			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-dir-too-large-"),
			);
			const file = path.join(tmpDir, "huge.ts");
			const content = `${"x".repeat(RUNTIME_CONFIG.pipeline.lspMaxFileBytes + 1)}\n`;
			fs.writeFileSync(file, content);

			try {
				const result = (await tool.execute(
					"diag-dir-too-large",
					{ path: tmpDir, severity: "all" },
					new AbortController().signal,
					null,
					{ cwd: tmpDir },
				)) as any;

				expect(result.details?.outcomeCounts?.too_large).toBe(1);
				expect(result.details?.cleanFiles).toBe(0);
				expect(String(result.content[0]?.text)).toContain(
					"Files too large for LSP diagnostics:",
				);
				expect(String(result.content[0]?.text)).toContain(
					`file too large for LSP diagnostics (${Buffer.byteLength(content)} bytes > ${RUNTIME_CONFIG.pipeline.lspMaxFileBytes} limit)`,
				);
				expect(String(result.content[0]?.text)).not.toContain(
					"No diagnostics found.",
				);
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		// #2860 round 3 N5/F10: `createLspDiagnosticsTool` no longer returns a
		// `renderResult` — the fold's only production caller
		// (`tools/lens-diagnostics.ts`) routes rendering through its OWN
		// `details.source === "lsp"` branch (never through this probe's
		// renderer, which was unreachable dead code since round 1 per #533).
		// The same invariant this test pinned — a batch/directory result with
		// unconfirmed files must never compact-render as a bare N-diagnostic
		// count — is covered on the surviving renderer by
		// tests/tools/lens-diagnostics.test.ts's "lens_diagnostics source=lsp
		// compact render" describe block ("preserves unconfirmed and
		// timed-out files").
	});

	// #611: for a tier3-silent server (classic typescript-language-server), an
	// empty push-based result attempts the `typescript.tsserverRequest` sync
	// escape hatch (`semanticDiagnosticsSync`/`syntacticDiagnosticsSync`) before
	// falling back to #533's "unconfirmed" — a real request/response tsserver
	// command, not push-timing-dependent, so an empty body IS a confirmed clean
	// answer and a non-empty body is real diagnostics that must be surfaced.
	describe("#611 tsserver sync escape hatch", () => {
		function mockExecuteCommand(
			bodies: Partial<
				Record<
					| "semanticDiagnosticsSync"
					| "syntacticDiagnosticsSync"
					| "suggestionDiagnosticsSync",
					unknown[]
				>
			>,
		) {
			return vi
				.fn()
				.mockImplementation(
					async (_file: string, _command: string, args: unknown[]) => {
						const sub = args[0] as
							| "semanticDiagnosticsSync"
							| "syntacticDiagnosticsSync"
							| "suggestionDiagnosticsSync";
						return {
							executed: true,
							result: {
								success: true,
								body: bodies[sub] ?? [],
							},
						};
					},
				);
		}

		it("confirmed-clean via sync path: both sync commands return an empty body", async () => {
			answerTouches();
			mocked.cascadeTier = "tier3-silent";
			(mocked.service as any).getAdvertisedCommands = vi
				.fn()
				.mockResolvedValue(["typescript.tsserverRequest"]);
			(mocked.service as any).executeCommand = mockExecuteCommand({});

			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-611-clean-"),
			);
			const clean = path.join(tmpDir, "clean.ts");
			fs.writeFileSync(clean, "const value = 1;\n");

			try {
				const result = (await tool.execute(
					"diag-611-clean",
					{ path: clean, severity: "all" },
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect(result.isError).toBeUndefined();
				expect(result.details?.totalDiagnostics).toBe(0);
				expect(result.details?.unconfirmed).toBe(false);
				expect(String(result.content[0]?.text)).toBe(
					"Primary LSP (typescript): confirmed clean.\n\nNo auxiliary findings.",
				);
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("real diagnostics surfaced via sync path: semanticDiagnosticsSync returns a finding tsserver never published", async () => {
			answerTouches();
			mocked.cascadeTier = "tier3-silent";
			(mocked.service as any).getAdvertisedCommands = vi
				.fn()
				.mockResolvedValue(["typescript.tsserverRequest"]);
			(mocked.service as any).executeCommand = mockExecuteCommand({
				semanticDiagnosticsSync: [
					{
						message: "Type 'number' is not assignable to type 'string'.",
						category: "error",
						code: 2322,
						startLocation: { line: 2, offset: 9 },
						endLocation: { line: 2, offset: 10 },
					},
				],
			});

			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-611-found-"),
			);
			const clean = path.join(tmpDir, "clean.ts");
			fs.writeFileSync(clean, "const value = 1;\n");

			try {
				const result = (await tool.execute(
					"diag-611-found",
					{ path: clean, severity: "all" },
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect(result.isError).toBeUndefined();
				expect(result.details?.totalDiagnostics).toBe(1);
				expect(result.details?.unconfirmed).toBe(false);
				expect(String(result.content[0]?.text)).toContain(
					"not assignable to type 'string'",
				);
				// tsserver's 1-based startLocation.line=2/offset=9 converts to
				// 0-based line=1/character=8.
				expect(result.details?.diagnostics?.[0]).toMatchObject({
					line: 1,
					character: 8,
				});
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		// #6043 (V3 of #6026 verify round 4): `resolveEmptyResult`'s fallback hands
		// the seam the service, whose per-file settings carry the codes the
		// operator excluded through lsp.serverOverrides. The push leaves them out;
		// the fallback listed them. A suggestion the push would carry (TS6387) is
		// listed with the rest.
		it("the sync fallback lists the suggestions and leaves out the codes the file's client excluded (#6043)", async () => {
			answerTouches();
			mocked.cascadeTier = "tier3-silent";
			(mocked.service as any).getAdvertisedCommands = vi
				.fn()
				.mockResolvedValue(["typescript.tsserverRequest"]);
			(mocked.service as any).getSentSettings = vi
				.fn()
				.mockResolvedValue({ diagnostics: { ignoredCodes: [2322] } });
			(mocked.service as any).executeCommand = mockExecuteCommand({
				semanticDiagnosticsSync: [
					{
						message: "Type 'number' is not assignable to type 'string'.",
						category: "error",
						code: 2322,
						startLocation: { line: 1, offset: 7 },
						endLocation: { line: 1, offset: 12 },
					},
				],
				suggestionDiagnosticsSync: [
					{
						message: "The signature '(): number' of 'old' is deprecated.",
						category: "suggestion",
						code: 6387,
						startLocation: { line: 3, offset: 26 },
						endLocation: { line: 3, offset: 29 },
					},
				],
			});

			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-6043-"),
			);
			const file = path.join(tmpDir, "clean.ts");
			fs.writeFileSync(file, "const value = 1;\n");

			try {
				const result = (await tool.execute(
					"diag-6043",
					{ path: file, severity: "all" },
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect((mocked.service as any).getSentSettings).toHaveBeenCalledWith(
					toPosix(file),
				);
				expect(result.details?.totalDiagnostics).toBe(1);
				const text = String(result.content[0]?.text);
				expect(text).toContain("is deprecated");
				expect(text).not.toContain("not assignable");
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("all-scope touch confirmation still surfaces TypeScript sync diagnostics", async () => {
			mocked.cascadeTier = "tier3-silent";
			(mocked.service as any).getAdvertisedCommands = vi
				.fn()
				.mockResolvedValue(["typescript.tsserverRequest"]);
			const executeCommand = mockExecuteCommand({
				semanticDiagnosticsSync: [
					{
						message: "Type 'number' is not assignable to type 'string'.",
						category: "error",
						code: 2322,
						startLocation: { line: 1, offset: 7 },
						endLocation: { line: 1, offset: 12 },
					},
				],
			});
			(mocked.service as any).executeCommand = executeCommand;
			(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
				diags: [],
				confirmation: "confirmed",
			});
			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-611-all-confirmed-"),
			);
			const file = path.join(tmpDir, "clean.ts");
			fs.writeFileSync(file, "const value = 1;\n");

			try {
				const result = (await tool.execute(
					"diag-611-all-confirmed",
					{
						paths: [file],
						severity: "all",
						serverScope: "all",
						waitMs: 500,
					},
					new AbortController().signal,
					null,
					{ cwd: tmpDir },
				)) as any;

				expect(executeCommand).toHaveBeenCalled();
				expect(result.details?.totalDiagnostics).toBe(1);
				expect(result.details?.outcomeCounts).toMatchObject({
					findings: 1,
					clean: 0,
					inconclusive: 0,
				});
				expect(String(result.content[0]?.text)).toContain(
					"not assignable to type 'string'",
				);
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("falls back to unconfirmed when executeCommand throws (e.g. tsserver 'No Project.')", async () => {
			mocked.cascadeTier = "tier3-silent";
			(mocked.service as any).getAdvertisedCommands = vi
				.fn()
				.mockResolvedValue(["typescript.tsserverRequest"]);
			(mocked.service as any).executeCommand = vi
				.fn()
				.mockRejectedValue(new Error("No Project."));

			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-611-error-"),
			);
			const clean = path.join(tmpDir, "clean.ts");
			fs.writeFileSync(clean, "const value = 1;\n");

			try {
				const result = (await tool.execute(
					"diag-611-error",
					{ path: clean, severity: "all" },
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect(result.isError).toBeUndefined();
				expect(result.details?.unconfirmed).toBe(true);
				expect(String(result.content[0]?.text)).toContain("unconfirmed");
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("falls back to unconfirmed when the command isn't advertised", async () => {
			mocked.cascadeTier = "tier3-silent";
			(mocked.service as any).getAdvertisedCommands = vi
				.fn()
				.mockResolvedValue([]);
			const executeCommand = vi.fn();
			(mocked.service as any).executeCommand = executeCommand;

			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-611-unadvertised-"),
			);
			const clean = path.join(tmpDir, "clean.ts");
			fs.writeFileSync(clean, "const value = 1;\n");

			try {
				const result = (await tool.execute(
					"diag-611-unadvertised",
					{ path: clean, severity: "all" },
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect(result.isError).toBeUndefined();
				expect(result.details?.unconfirmed).toBe(true);
				expect(executeCommand).not.toHaveBeenCalled();
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("falls back to unconfirmed when the sync command IS advertised but the service exposes no executeCommand (older mock/service shape)", async () => {
			mocked.cascadeTier = "tier3-silent";
			// #2592: this case used to lean on `getAdvertisedCommands` ALSO being
			// missing, which made it bail at clients/lsp/tsserver-sync.ts:424 —
			// the same observable as the "isn't advertised" sibling above, so
			// nothing here could tell the two apart. `executeCommand` is outside
			// `makeLspServiceDouble`'s surface and therefore still genuinely
			// absent, so advertise the command and let the bail happen at
			// tsserver-sync.ts:380 instead: a branch no other case in this file
			// reaches, and one that reds the moment `executeCommand` is stubbed.
			(mocked.service as any).getAdvertisedCommands = vi
				.fn()
				.mockResolvedValue(["typescript.tsserverRequest"]);
			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-611-nomethod-"),
			);
			const clean = path.join(tmpDir, "clean.ts");
			fs.writeFileSync(clean, "const value = 1;\n");

			try {
				const result = (await tool.execute(
					"diag-611-nomethod",
					{ path: clean, severity: "all" },
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect(result.isError).toBeUndefined();
				expect(result.details?.unconfirmed).toBe(true);
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("native-ts7 (classifyCascadeWaitTier='waits') never attempts the sync path", async () => {
			answerTouches();
			mocked.cascadeTier = "waits";
			const getAdvertisedCommands = vi
				.fn()
				.mockResolvedValue(["typescript.tsserverRequest"]);
			const executeCommand = mockExecuteCommand({});
			(mocked.service as any).getAdvertisedCommands = getAdvertisedCommands;
			(mocked.service as any).executeCommand = executeCommand;

			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-611-native-ts7-"),
			);
			const clean = path.join(tmpDir, "clean.ts");
			fs.writeFileSync(clean, "const value = 1;\n");

			try {
				const result = (await tool.execute(
					"diag-611-native-ts7",
					{ path: clean, severity: "all" },
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect(result.isError).toBeUndefined();
				expect(result.details?.unconfirmed).toBe(false);
				expect(String(result.content[0]?.text)).toBe(
					"Primary LSP (typescript): confirmed clean.\n\nNo auxiliary findings.",
				);
				expect(getAdvertisedCommands).not.toHaveBeenCalled();
				expect(executeCommand).not.toHaveBeenCalled();
			} finally {
				removeTempDirSync(tmpDir);
			}
		});
	});

	// #570: a timed-out priming touchFile() must never present as a confirmed
	// clean result — it's a distinct "unconfirmed" reason from #533's
	// silent-on-clean-server tier, and the tool's own touchFile call is the
	// only path that can observe it (only exercised when waitMs is passed).
	describe("#570 timed-out check is not confirmed-clean", () => {
		it("single file: renders 'timed out' instead of a bare clean when touchFile is inconclusive", async () => {
			const touchFile = vi.fn().mockImplementation(async () => {
				return { diags: [], inconclusive: true };
			});
			(mocked.service as any).touchFile = touchFile;
			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-timeout-"),
			);
			const clean = path.join(tmpDir, "clean.ts");
			fs.writeFileSync(clean, "const value = 1;\n");

			try {
				const result = (await tool.execute(
					"diag-timeout-file",
					{ path: clean, severity: "all", waitMs: 500 },
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect(result.isError).toBeUndefined();
				expect(touchFile).toHaveBeenCalled();
				expect(result.details?.totalDiagnostics).toBe(0);
				expect(result.details?.unconfirmed).toBe(true);
				expect(result.details?.timedOut).toBe(true);
				expect(String(result.content[0]?.text)).toContain("timed out");
				expect(String(result.content[0]?.text)).not.toBe(
					"No diagnostics found.",
				);
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("single file: a confirmed (non-inconclusive) touchFile result still renders plain clean", async () => {
			// #5258: a collecting touch that completed its policy says so.
			const touchFile = vi
				.fn()
				.mockResolvedValue({ diags: [], confirmation: "confirmed" });
			(mocked.service as any).touchFile = touchFile;
			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-confirmed-touch-"),
			);
			const clean = path.join(tmpDir, "clean.ts");
			fs.writeFileSync(clean, "const value = 1;\n");

			try {
				const result = (await tool.execute(
					"diag-confirmed-touch",
					{ path: clean, severity: "all", waitMs: 500 },
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect(result.isError).toBeUndefined();
				expect(result.details?.unconfirmed).toBe(false);
				expect(result.details?.timedOut).toBeUndefined();
				expect(String(result.content[0]?.text)).toBe(
					"Primary LSP (typescript): confirmed clean.\n\nNo auxiliary findings.",
				);
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("batch: tallies timedOutFiles separately from silent-on-clean unconfirmed files", async () => {
			let call = 0;
			const touchFile = vi.fn().mockImplementation(async () => {
				call += 1;
				// First file's touch times out; second file's touch is confirmed but
				// its server is a #533 silent-on-clean tier (mocked.cascadeTier below).
				// #1179: `inconclusive` is an explicit enumerable wrapper field now.
				return call === 1 ? { diags: [], inconclusive: true } : { diags: [] };
			});
			(mocked.service as any).touchFile = touchFile;
			mocked.cascadeTier = "tier3-silent";
			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-batch-timeout-"),
			);
			const a = path.join(tmpDir, "a.ts");
			const b = path.join(tmpDir, "b.ts");
			fs.writeFileSync(a, "const value = 1;\n");
			fs.writeFileSync(b, "const value = 2;\n");

			try {
				const result = (await tool.execute(
					"diag-batch-timeout",
					{ paths: [a, b], severity: "all", concurrency: 1, waitMs: 500 },
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect(result.isError).toBeUndefined();
				expect(result.details?.unconfirmedFiles).toBe(2);
				expect(result.details?.timedOutFiles).toBe(1);
				expect(String(result.content[0]?.text)).toContain("timed out");
			} finally {
				removeTempDirSync(tmpDir);
			}
		});
	});

	describe("silent-clean confirmation provenance", () => {
		async function runMarkdown(args: Record<string, unknown>, files: string[]) {
			const tool = createLspDiagnosticsTool();
			return (await tool.execute(
				"diag-marksman-confirmation",
				args,
				new AbortController().signal,
				null,
				{ cwd: path.dirname(files[0]!) },
			)) as any;
		}

		it.each(["primary", "all"] as const)(
			"single clean Markdown file preserves touch confirmation for %s scope",
			async (serverScope) => {
				mocked.cascadeTier = "tier3-silent";
				const getAdvertisedCommands = vi.fn().mockResolvedValue([]);
				const executeCommand = vi.fn();
				(mocked.service as any).getAdvertisedCommands = getAdvertisedCommands;
				(mocked.service as any).executeCommand = executeCommand;
				(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
					diags: [],
					confirmation: "confirmed",
				});
				const tmpDir = fs.mkdtempSync(
					path.join(os.tmpdir(), "pi-lens-marksman-confirmed-"),
				);
				const file = path.join(tmpDir, "README.md");
				fs.writeFileSync(file, "# Example\n");

				try {
					const result = await runMarkdown(
						{ path: file, severity: "all", serverScope, waitMs: 500 },
						[file],
					);
					expect(result.details?.unconfirmed).toBe(false);
					expect(String(result.content[0]?.text)).toContain(
						"Primary LSP (marksman): confirmed clean.",
					);
					expect(getAdvertisedCommands).not.toHaveBeenCalled();
					expect(executeCommand).not.toHaveBeenCalled();
				} finally {
					removeTempDirSync(tmpDir);
				}
			},
		);

		it("batch clean Markdown files count as clean, not inconclusive", async () => {
			mocked.cascadeTier = "tier3-silent";
			(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
				diags: [],
				confirmation: "confirmed",
			});
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-marksman-batch-"),
			);
			const files = ["a.md", "b.md", "c.md", "d.md"].map((name) =>
				path.join(tmpDir, name),
			);
			for (const file of files)
				fs.writeFileSync(file, `# ${path.basename(file)}\n`);

			try {
				const result = await runMarkdown(
					{
						paths: files,
						severity: "all",
						serverScope: "primary",
						waitMs: 500,
					},
					files,
				);
				expect(result.details?.cleanFiles).toBe(4);
				expect(result.details?.unconfirmedFiles).toBe(0);
				expect(result.details?.outcomeCounts).toMatchObject({
					clean: 4,
					inconclusive: 0,
				});
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("default all-scope Markdown batch preserves touch confirmation", async () => {
			mocked.cascadeTier = "tier3-silent";
			const touchFile = vi.fn().mockResolvedValue({
				diags: [],
				confirmation: "confirmed",
			});
			(mocked.service as any).touchFile = touchFile;
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-marksman-default-batch-"),
			);
			const file = path.join(tmpDir, "README.md");
			fs.writeFileSync(file, "# Example\n");

			try {
				const result = await runMarkdown({ paths: [file], severity: "all" }, [
					file,
				]);
				expect(touchFile).toHaveBeenCalledWith(
					toPosix(file),
					"# Example\n",
					expect.objectContaining({ clientScope: "all" }),
				);
				expect(result.details?.cleanFiles).toBe(1);
				expect(result.details?.unconfirmedFiles).toBe(0);
				expect(result.details?.outcomeCounts).toMatchObject({
					clean: 1,
					inconclusive: 0,
				});
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("a cut-off auxiliary demotes the file verdict but keeps the primary line honest (#1470)", async () => {
			// The narrowing, end to end on the tool that IS the security lane's read
			// surface. The primary confirmed clean; opengrep was cut off. Pre-fix
			// this rendered "Primary LSP: confirmed clean." + "No auxiliary
			// findings." with `unconfirmed: false` — a clean bill of health for a
			// scan that never ran. It must now say which coverage is missing WITHOUT
			// claiming the primary failed to confirm (that would be the same
			// overclaim pointing the other way).
			mocked.cascadeTier = "tier3-silent";
			(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
				diags: [],
				confirmation: "partial",
				unconfirmedServerIds: ["opengrep"],
			});
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-marksman-cutoff-"),
			);
			const file = path.join(tmpDir, "README.md");
			fs.writeFileSync(file, "# Example\n");

			try {
				const result = await runMarkdown(
					{ path: file, severity: "all", serverScope: "all", waitMs: 500 },
					[file],
				);
				const text = result.content?.[0]?.text ?? "";
				expect(result.details?.unconfirmed).toBe(true);
				expect(result.details?.unconfirmedServerIds).toEqual(["opengrep"]);
				expect(text).toContain("Auxiliary coverage INCOMPLETE");
				expect(text).toContain("opengrep");
				// The primary's own verdict is untouched — no silent-on-clean text.
				expect(text).not.toContain("push-only, silent-on-clean");
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		// Recurrence: beside a primary finding, a batch dropped the scanner that
		// did not answer, so a script read the file as fully checked (#6776).
		it("names an unanswered auxiliary in the data of a batch whose primary found something", async () => {
			(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
				diags: [
					{
						severity: 1,
						message: "primary finding",
						source: "marksman",
						range: {
							start: { line: 0, character: 0 },
							end: { line: 0, character: 1 },
						},
					},
				],
				confirmation: "partial",
				unconfirmedServerIds: ["opengrep"],
			});
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-marksman-beside-"),
			);
			const files = ["a.md", "b.md"].map((name) => path.join(tmpDir, name));
			for (const file of files) fs.writeFileSync(file, "# Example\n");

			try {
				const result = (await runMarkdown(
					{ paths: files, severity: "all", serverScope: "all", waitMs: 500 },
					files,
				)) as { structuredContent?: ToolData };
				const data = result.structuredContent;
				expect(data?.items.map((item) => item.message)).toEqual([
					"primary finding",
					"primary finding",
				]);
				expect(data?.notChecked).toEqual(
					files.map((file) => ({
						what: toDisplayPath(file),
						reason: expect.stringContaining("opengrep did not answer"),
					})),
				);
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		// Recurrence: the scanner's gap hid the language's own, so a script read
		// the file as checked by its language server (#6776).
		it.each([
			[
				"a server that declares it gives none",
				{ primaryNoDiagnostics: true, inconclusive: true },
				"no server checks this file",
			],
			[
				"a server with no pull provider that published nothing",
				{ diagnosticsUnsupportedServerIds: ["marksman"] },
				"inconclusive",
			],
			[
				"a server that confirmed the file clean",
				{ primaryAnswered: true, confirmation: "partial" },
				undefined,
			],
		])(
			"names the primary beside an unanswered auxiliary in batch data only when it did not answer: %s",
			async (_name, answer, own) => {
				mocked.cascadeTier = "tier3-silent";
				(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
					diags: [],
					primaryAnswered: false,
					...answer,
					unconfirmedServerIds: ["opengrep"],
				});
				const tmpDir = fs.mkdtempSync(
					path.join(os.tmpdir(), "pi-lens-marksman-both-"),
				);
				const file = path.join(tmpDir, "a.md");
				fs.writeFileSync(file, "# Example\n");
				try {
					const { structuredContent: data } = (await runMarkdown(
						{ paths: [file], severity: "all", serverScope: "all", waitMs: 500 },
						[file],
					)) as { structuredContent?: ToolData };
					expect(data?.notChecked).toEqual([
						...(own ? [{ what: toDisplayPath(file), reason: own }] : []),
						{
							what: toDisplayPath(file),
							reason: expect.stringContaining("opengrep did not answer"),
						},
					]);
				} finally {
					removeTempDirSync(tmpDir);
				}
			},
		);

		// #1470 F2: the WARM-ATTACH consumer path. A warm session never reaches the
		// local `touchFile` branch above — `isWarmAttached()` sends every file to
		// the incumbent instead — so the two tests below are the ones that actually
		// cover the default route. Without them, dropping
		// `attached.response.unconfirmedServerIds` or narrowing the incumbent's
		// `confirmation !== undefined` check back to `=== "confirmed"` restores the
		// exact pre-fix false clean while the whole tools suite stays green.
		it("carries the INCUMBENT's coverage gap into the rendered result (#1470)", async () => {
			// Non-empty result on purpose: this is the `total > 0` render branch,
			// where the coverage line is appended after the findings rather than
			// after "No auxiliary findings." Both branches must say it.
			mocked.warmAttached = true;
			mocked.attachedDiagnostics.mockResolvedValue({
				available: true,
				response: {
					binding: { boundToCurrentDisk: true },
					diagnostics: [
						{
							severity: 1,
							message: "from incumbent",
							range: {
								start: { line: 0, character: 0 },
								end: { line: 0, character: 1 },
							},
							source: "marksman",
						},
					],
					confirmation: "partial",
					unconfirmedServerIds: ["opengrep"],
				},
			});
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-attached-cutoff-findings-"),
			);
			const file = path.join(tmpDir, "README.md");
			fs.writeFileSync(file, "# Example\n");

			try {
				const result = await runMarkdown(
					{ path: file, severity: "all", serverScope: "all", waitMs: 500 },
					[file],
				);
				const text = result.content?.[0]?.text ?? "";
				expect(result.details?.unconfirmedServerIds).toEqual(["opengrep"]);
				expect(text).toContain("from incumbent");
				expect(text).toContain("Auxiliary coverage INCOMPLETE");
				expect(text).toContain("opengrep");
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("an INCUMBENT partial confirmation still counts as the primary's confirmation (#1470)", async () => {
			// The other half of the warm-attach consumer contract. Reading the
			// incumbent's verdict as `=== "confirmed"` looks safely fail-closed, but
			// it drops the primary's real confirmation on the floor and renders the
			// silent-on-clean apology for a primary that DID confirm — the same
			// overclaim pointing the other way. The honest output demotes the FILE
			// verdict and names the scanner, nothing more.
			mocked.cascadeTier = "tier3-silent";
			mocked.warmAttached = true;
			mocked.attachedDiagnostics.mockResolvedValue({
				available: true,
				response: {
					binding: { boundToCurrentDisk: true },
					diagnostics: [],
					confirmation: "partial",
					unconfirmedServerIds: ["opengrep"],
				},
			});
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-attached-cutoff-clean-"),
			);
			const file = path.join(tmpDir, "README.md");
			fs.writeFileSync(file, "# Example\n");

			try {
				const result = await runMarkdown(
					{ path: file, severity: "all", serverScope: "all", waitMs: 500 },
					[file],
				);
				const text = result.content?.[0]?.text ?? "";
				expect(result.details?.unconfirmed).toBe(true);
				expect(result.details?.unconfirmedServerIds).toEqual(["opengrep"]);
				expect(text).toContain("Auxiliary coverage INCOMPLETE");
				expect(text).not.toContain("push-only, silent-on-clean");
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		// #1470 F3: the BATCH/directory route has its own demotion site
		// (`collectFileDiagnosticResult`), and its own consequence — the persisted
		// workspace-diagnostics cache, whose write gate is `confirmation !==
		// "unconfirmed"`. Without the demotion a partially covered batch result is
		// recorded as a confirmed clean and replayed by every later sweep, so the
		// false clean outlives the touch that produced it.
		it("a batch file whose auxiliary was cut off is neither counted clean nor cached (#1470)", async () => {
			mocked.cascadeTier = "tier3-silent";
			const touchFile = vi.fn().mockResolvedValue({
				diags: [],
				confirmation: "partial",
				unconfirmedServerIds: ["opengrep"],
			});
			(mocked.service as any).touchFile = touchFile;
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-batch-cutoff-"),
			);
			const dataDir = path.join(tmpDir, "data");
			const previousDataDir = process.env.PILENS_DATA_DIR;
			process.env.PILENS_DATA_DIR = dataDir;
			const file = path.join(tmpDir, "README.md");
			fs.writeFileSync(file, "# Example\n");

			try {
				const first = await runMarkdown(
					{ paths: [file], severity: "all", serverScope: "all", waitMs: 500 },
					[file],
				);
				expect(first.details?.cleanFiles).toBe(0);
				expect(first.details?.unconfirmedFiles).toBe(1);

				// The replay half: a second batch over the same unchanged file must
				// still pay a real touch. A cached "clean" entry would serve the
				// lookup instead, and the partial answer would read as confirmed
				// forever after.
				touchFile.mockClear();
				const second = await runMarkdown(
					{ paths: [file], severity: "all", serverScope: "all", waitMs: 500 },
					[file],
				);
				expect(touchFile).toHaveBeenCalledTimes(1);
				expect(second.details?.cleanFiles).toBe(0);
			} finally {
				if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
				else process.env.PILENS_DATA_DIR = previousDataDir;
				removeTempDirSync(tmpDir);
			}
		});

		it("missing confirmation metadata stays unconfirmed and does not try a TypeScript command", async () => {
			mocked.cascadeTier = "tier3-silent";
			const getAdvertisedCommands = vi.fn().mockResolvedValue([]);
			const executeCommand = vi.fn();
			(mocked.service as any).getAdvertisedCommands = getAdvertisedCommands;
			(mocked.service as any).executeCommand = executeCommand;
			(mocked.service as any).touchFile = vi
				.fn()
				.mockResolvedValue({ diags: [] });
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-marksman-unconfirmed-"),
			);
			const file = path.join(tmpDir, "README.md");
			fs.writeFileSync(file, "# Example\n");

			try {
				const result = await runMarkdown(
					{ path: file, severity: "all", serverScope: "primary", waitMs: 500 },
					[file],
				);
				expect(result.details?.unconfirmed).toBe(true);
				expect(executeCommand).not.toHaveBeenCalled();
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("an inconclusive touch remains unconfirmed even if confirmation metadata is present", async () => {
			mocked.cascadeTier = "tier3-silent";
			(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
				diags: [],
				inconclusive: true,
				confirmation: "confirmed",
			});
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-marksman-timeout-"),
			);
			const file = path.join(tmpDir, "README.md");
			fs.writeFileSync(file, "# Example\n");

			try {
				const result = await runMarkdown(
					{ path: file, severity: "all", serverScope: "primary", waitMs: 500 },
					[file],
				);
				expect(result.details?.unconfirmed).toBe(true);
				expect(result.details?.timedOut).toBe(true);
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		// #1253: the warm-attach branch returns BEFORE the local touch, so the
		// incumbent's own confirmation is the only provenance available there —
		// without it a warm-attached session reports every clean Markdown file
		// unconfirmed, exactly the bug this issue is about, just on the other
		// collection route.
		it("a warm-attached incumbent's confirmed empty result renders clean", async () => {
			mocked.cascadeTier = "tier3-silent";
			mocked.warmAttached = true;
			mocked.attachedDiagnostics.mockResolvedValue({
				available: true,
				response: {
					diagnostics: [],
					confirmation: "confirmed",
					binding: { boundToCurrentDisk: true },
				},
			});
			const executeCommand = vi.fn();
			(mocked.service as any).executeCommand = executeCommand;
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-marksman-warm-"),
			);
			const file = path.join(tmpDir, "README.md");
			fs.writeFileSync(file, "# Example\n");

			try {
				const result = await runMarkdown(
					{ paths: [file], severity: "all", serverScope: "primary" },
					[file],
				);
				expect(result.details?.outcomeCounts).toMatchObject({
					clean: 1,
					inconclusive: 0,
				});
				expect(executeCommand).not.toHaveBeenCalled();
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		// #5030: a warm incumbent's confirmed-clean answer about OLDER bytes. The
		// DTO dropped the touch's content binding, so this reader rendered the
		// answer clean for the current bytes (#5017 on the warm route; the direct
		// route demotes a stale bound to unconfirmed, `boundMismatch`). The answer
		// comes from the real producer through a JSON round trip. An incumbent
		// built before #5030 sends no binding, and that reads as not current.
		describe("warm-attached binding (#5030)", () => {
			const servedAnswer = async (
				file: string,
				incumbentTouch: Record<string, unknown>,
				edit: (response: Record<string, unknown>) => void = () => undefined,
			) => {
				const { _serveWarmRequestForTests } =
					await import("../../clients/warm-attach.js");
				const { contentHash, WARM_DIAGNOSTICS_SCHEMA_VERSION } =
					await import("../../clients/mcp/ipc.js");
				const content = fs.readFileSync(file, "utf-8");
				(mocked.service as any).touchFile = vi
					.fn()
					.mockResolvedValueOnce(incumbentTouch);
				const served = await _serveWarmRequestForTests({
					route: "diagnostics",
					version: WARM_DIAGNOSTICS_SCHEMA_VERSION,
					file,
					cwd: path.dirname(file),
					content,
					contentHash: contentHash(content),
					deadlineAt: Date.now() + 60_000,
				});
				const response = JSON.parse(JSON.stringify(served.result));
				edit(response);
				return { available: true, response };
			};
			const readOf = async (route: "batch" | "single", file: string) => {
				const result = await runMarkdown(
					route === "batch"
						? { paths: [file], severity: "all", serverScope: "primary" }
						: { path: file, severity: "all", serverScope: "primary" },
					[file],
				);
				return route === "batch"
					? (result.details?.outcomeCounts?.clean ?? 0) === 1
					: result.details?.unconfirmed === false;
			};
			const markdownFile = (prefix: string) => {
				const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
				const file = path.join(tmpDir, "README.md");
				fs.writeFileSync(file, "# Example\n");
				return { tmpDir, file };
			};

			it.each([
				["batch", false, false],
				["batch", true, true],
				["batch", "unknown", true],
				["single", false, false],
				["single", true, true],
				["single", "unknown", true],
			] as const)(
				"%s route: an incumbent answer bound %s reads clean = %s",
				async (route, bound, clean) => {
					mocked.cascadeTier = "tier3-silent";
					mocked.warmAttached = true;
					const { tmpDir, file } = markdownFile("pi-lens-warm-5030-");
					try {
						mocked.attachedDiagnostics.mockResolvedValue(
							await servedAnswer(file, {
								diags: [],
								confirmation: "confirmed",
								binding: { boundToCurrentDisk: bound },
							}),
						);
						expect(await readOf(route, file)).toBe(clean);
					} finally {
						removeTempDirSync(tmpDir);
					}
				},
			);

			it.each([
				["no binding field (an older incumbent)", undefined],
				["a null binding", null],
				["a binding that is not an object", "yes"],
				["a binding with no verdict", {}],
				[
					"a binding with an unrecognised verdict",
					{ boundToCurrentDisk: "yes" },
				],
			] as const)("%s never reads clean", async (_label, wire) => {
				mocked.cascadeTier = "tier3-silent";
				mocked.warmAttached = true;
				const { tmpDir, file } = markdownFile("pi-lens-warm-5030-old-");
				try {
					mocked.attachedDiagnostics.mockResolvedValue(
						await servedAnswer(
							file,
							{ diags: [], confirmation: "confirmed" },
							(response) => {
								if (wire === undefined) delete response.binding;
								else response.binding = wire;
							},
						),
					);
					expect(await readOf("batch", file)).toBe(false);
					expect(await readOf("single", file)).toBe(false);
				} finally {
					removeTempDirSync(tmpDir);
				}
			});
		});

		it("a warm-attached result WITHOUT confirmation stays unconfirmed", async () => {
			mocked.cascadeTier = "tier3-silent";
			mocked.warmAttached = true;
			mocked.attachedDiagnostics.mockResolvedValue({
				available: true,
				response: { diagnostics: [], binding: { boundToCurrentDisk: true } },
			});
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-marksman-warm-unconfirmed-"),
			);
			const file = path.join(tmpDir, "README.md");
			fs.writeFileSync(file, "# Example\n");

			try {
				const result = await runMarkdown(
					{ paths: [file], severity: "all", serverScope: "primary" },
					[file],
				);
				expect(result.details?.outcomeCounts).toMatchObject({
					clean: 0,
					inconclusive: 1,
				});
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		// #6083 review F3: the warm route derives the unpublished-primary
		// cause sentence from the DTO verdict, as the local branch does.
		it("a warm-attached unpublished primary renders the cause sentence", async () => {
			mocked.cascadeTier = "tier3-silent";
			mocked.warmAttached = true;
			mocked.attachedDiagnostics.mockResolvedValue({
				available: true,
				response: {
					diagnostics: [],
					primaryAnswered: false,
					inconclusive: false,
					binding: { boundToCurrentDisk: true },
				},
			});
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-warm-unpublished-cause-"),
			);
			const file = path.join(tmpDir, "README.md");
			fs.writeFileSync(file, "# Example\n");

			try {
				const result = await runMarkdown(
					{ path: file, severity: "all", serverScope: "primary" },
					[file],
				);
				expect(result.details?.unconfirmed).toBe(true);
				expect(String(result.content[0]?.text)).toContain(
					"a custom server with no pull provider has not published",
				);
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("a real Marksman diagnostic remains a finding", async () => {
			mocked.cascadeTier = "tier3-silent";
			(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
				diags: [
					{
						severity: 1,
						message: "Broken link",
						range: {
							start: { line: 2, character: 0 },
							end: { line: 2, character: 8 },
						},
						source: "marksman",
					},
				],
				confirmation: "confirmed",
			});
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-marksman-finding-"),
			);
			const file = path.join(tmpDir, "README.md");
			fs.writeFileSync(file, "# Example\n\n[missing](missing.md)\n");

			try {
				const result = await runMarkdown(
					{ path: file, severity: "all", serverScope: "primary", waitMs: 500 },
					[file],
				);
				expect(result.details?.totalDiagnostics).toBe(1);
				expect(result.details?.unconfirmed).toBe(false);
				expect(String(result.content[0]?.text)).toContain("Broken link");
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		/**
		 * #1253: the severity-filtered-to-empty branch.
		 *
		 * `resolvePrimaryVerdict` gates on the touch's own provenance, so a
		 * confirmed touch that DID return diagnostics — which the requested
		 * severity floor then filters away — now yields "clean". The pre-#1253
		 * arrangement fell through to the empty-result classification, which for a
		 * tier3-silent server answers "unconfirmed": the server's silence was
		 * treated as unexplained even though it had demonstrably answered.
		 *
		 * "clean at the requested severity" is the honest verdict here — the
		 * unconfirmed doctrine (#799/#814) exists for a server that said NOTHING,
		 * not one whose findings were filtered by the caller's own floor. This
		 * pins that distinction, which is otherwise only exercised with `diags: []`
		 * and would flip back silently.
		 */
		it("a confirmed touch whose findings are all below the severity floor is clean, not unconfirmed", async () => {
			mocked.cascadeTier = "tier3-silent";
			const hint = {
				severity: 4 as const,
				message: "Consider a reference link",
				range: {
					start: { line: 2, character: 0 },
					end: { line: 2, character: 8 },
				},
				source: "marksman",
			};
			(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
				diags: [hint],
				confirmation: "confirmed",
			});
			// The tier-3 sync escape hatch is for a GENUINELY empty result; a
			// severity-filtered one must not reach for it.
			const executeCommand = vi.fn();
			(mocked.service as any).executeCommand = executeCommand;
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-marksman-severity-"),
			);
			const file = path.join(tmpDir, "README.md");
			fs.writeFileSync(file, "# Example\n\n[missing](missing.md)\n");

			try {
				const result = await runMarkdown(
					{ paths: [file], severity: "error", serverScope: "primary" },
					[file],
				);

				expect(result.details?.outcomeCounts).toMatchObject({
					clean: 1,
					inconclusive: 0,
				});
				// The hint is below the floor, so it is not reported as a finding...
				expect(result.details?.totalDiagnostics).toBe(0);
				// ...but the server answered, so nothing consults the sync fallback.
				expect(executeCommand).not.toHaveBeenCalled();
			} finally {
				removeTempDirSync(tmpDir);
			}
		});
	});

	// #571: a standalone lsp_diagnostics check that gets a CONFIRMED fresh
	// result should reconcile it into the footer (widget-state) the same way
	// lens_diagnostics mode=full does — a manual check proving a stale footer
	// error is actually gone (the real-world case that surfaced #571) must
	// correct the footer, not just report the answer back to the caller. A
	// timed-out check (#570, above) is a distinct "unconfirmed" reason and must
	// NOT reconcile either — covered by the "does NOT reconcile an unconfirmed"
	// test below, which shares the same tier3-silent unconfirmed path #570's
	// touchFile-timeout path also feeds into (`confirmation === "unconfirmed"`).
	describe("#571 footer reconciliation", () => {
		it("reconciles a confirmed non-empty result into the footer with a freshly-drawn writeIndex", async () => {
			answerTouches();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-reconcile-"),
			);
			const bad = path.join(tmpDir, "bad.ts");
			fs.writeFileSync(bad, "const value: number = 'oops';\n");

			let drawn = 0;
			const tool = createLspDiagnosticsTool(() => (drawn += 1));
			try {
				await tool.execute(
					"diag-reconcile",
					{ path: bad, severity: "all" },
					new AbortController().signal,
					null,
					{ cwd: "." },
				);

				expect(reconcileScanDiagnosticsMock).toHaveBeenCalledTimes(1);
				const [filePath, diags, confirmed, writeIndex] =
					reconcileScanDiagnosticsMock.mock.calls[0];
				expect(filePath).toBe(toPosix(bad));
				expect(confirmed).toBe(true);
				expect(writeIndex).toBe(1);
				expect(diags).toEqual([
					expect.objectContaining({
						message: "Type 'string' is not assignable to type 'number'.",
					}),
				]);
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("orders concurrent same-file results by admission, not settlement (#1198)", async () => {
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-race-"),
			);
			const file = path.join(tmpDir, "race.ts");
			fs.writeFileSync(file, "const value = 1;\n");
			const pending: Array<
				(value: { diags: any[]; confirmation: "confirmed" }) => void
			> = [];
			(mocked.service as any).touchFile = vi.fn(
				() => new Promise((resolve) => pending.push(resolve)),
			);
			const oldDiagnostics = [
				{
					severity: 1,
					message: "old TypeScript blocker",
					range: {
						start: { line: 0, character: 0 },
						end: { line: 0, character: 1 },
					},
					source: "ts",
				},
			];
			let nextWriteIndex = 0;
			const tool = createLspDiagnosticsTool(() => {
				// This is the same monotonic source used by the live runtime. The
				// important assertion is that the old operation reserves 1 before
				// the newer clean operation reserves 2.
				return ++nextWriteIndex;
			});
			try {
				const old = tool.execute(
					"diag-old",
					{ path: file, severity: "all", waitMs: 1000, serverScope: "primary" },
					new AbortController().signal,
					null,
					{ cwd: tmpDir },
				);
				// Recurrence (#4909): with both started at once, the newer touch could
				// arrive first, and `await newer` then waited on the old one for ever.
				await waitFor(
					() => pending.length,
					(count) => count === 1,
				);
				const newer = tool.execute(
					"diag-new",
					{ path: file, severity: "all", waitMs: 1000, serverScope: "primary" },
					new AbortController().signal,
					null,
					{ cwd: tmpDir },
				);
				await waitFor(
					() => pending.length,
					(count) => count === 2,
				);

				// The newer clean result settles first. It is affirmative here (the
				// test server is not the silent tier), so it may reconcile. The old
				// blocker then settles late and must be dropped by its earlier token.
				pending[1]?.({ diags: [], confirmation: "confirmed" });
				await newer;
				pending[0]?.({ diags: oldDiagnostics, confirmation: "confirmed" });
				await old;

				expect(reconcileScanDiagnosticsMock).toHaveBeenCalledTimes(2);
				// The mock bypasses widget-state's guard, so assert the admission
				// tokens directly: clean settled first with token 2, while the old
				// blocker settled second with token 1 and is dropped by the real
				// reconcile guard.
				expect(
					reconcileScanDiagnosticsMock.mock.calls.map((call) => call[3]),
				).toEqual([2, 1]);
				expect(reconcileScanDiagnosticsMock.mock.calls[0]?.[1]).toEqual([]);
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("does NOT reconcile an unconfirmed (tier3-silent, inconclusive) empty result into the footer", async () => {
			mocked.cascadeTier = "tier3-silent";
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-reconcile-unconf-"),
			);
			const clean = path.join(tmpDir, "clean.ts");
			fs.writeFileSync(clean, "const value = 1;\n");

			const tool = createLspDiagnosticsTool(() => 1);
			try {
				await tool.execute(
					"diag-reconcile-unconfirmed",
					{ path: clean, severity: "all" },
					new AbortController().signal,
					null,
					{ cwd: "." },
				);

				expect(reconcileScanDiagnosticsMock).not.toHaveBeenCalled();
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("does NOT reconcile a timed-out (#570 inconclusive) result into the footer", async () => {
			const touchFile = vi.fn().mockImplementation(async () => {
				return { diags: [], inconclusive: true };
			});
			(mocked.service as any).touchFile = touchFile;
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-reconcile-timeout-"),
			);
			const clean = path.join(tmpDir, "clean.ts");
			fs.writeFileSync(clean, "const value = 1;\n");

			const tool = createLspDiagnosticsTool(() => 1);
			try {
				await tool.execute(
					"diag-reconcile-timeout",
					{ path: clean, severity: "all", waitMs: 500 },
					new AbortController().signal,
					null,
					{ cwd: "." },
				);

				expect(reconcileScanDiagnosticsMock).not.toHaveBeenCalled();
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		// #1095: a non-empty result whose content binding MISMATCHES disk must not
		// re-cement the footer (the #1092 window-1 transcript: 17 live-looking
		// diagnostics stamped fresh while tsc exits 0). This is THE headline
		// regression: the "non-empty = definitionally confirmed" doctrine is now
		// gated on binding.
		function staleTouchResult(messages: string[], bound: boolean | "unknown") {
			// #1179: the `touchFile` wrapper — `binding` is an EXPLICIT enumerable
			// field (survives any copy of `.diags`), not a non-enumerable side-channel.
			return {
				diags: messages.map((message) => ({
					severity: 1,
					message,
					range: {
						start: { line: 0, character: 0 },
						end: { line: 0, character: 1 },
					},
					source: "ts",
				})),
				binding: { boundToCurrentDisk: bound },
				// #5258: a touch that composed a binding completed its policy.
				confirmation: "confirmed",
			};
		}

		it("does NOT reconcile a NON-EMPTY result whose binding mismatches disk (T2 headline #1092)", async () => {
			const touchFile = vi
				.fn()
				.mockResolvedValue(
					staleTouchResult(["stale error from a pre-fix view"], false),
				);
			(mocked.service as any).touchFile = touchFile;
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-binding-mismatch-"),
			);
			const file = path.join(tmpDir, "bad.ts");
			fs.writeFileSync(file, "const value = 1;\n");

			const tool = createLspDiagnosticsTool(() => 1);
			try {
				await tool.execute(
					"diag-binding-mismatch",
					{ path: file, severity: "all", waitMs: 500 },
					new AbortController().signal,
					null,
					{ cwd: "." },
				);
				// Demoted to unconfirmed → the stale view never confirms/writes.
				expect(reconcileScanDiagnosticsMock).not.toHaveBeenCalled();
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("DOES reconcile a non-empty result when the binding is unknown — version-less fallback unchanged (T3)", async () => {
			const touchFile = vi
				.fn()
				.mockResolvedValue(staleTouchResult(["real error"], "unknown"));
			(mocked.service as any).touchFile = touchFile;
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-binding-unknown-"),
			);
			const file = path.join(tmpDir, "bad.ts");
			fs.writeFileSync(file, "const value = 1;\n");

			const tool = createLspDiagnosticsTool(() => 1);
			try {
				await tool.execute(
					"diag-binding-unknown",
					{ path: file, severity: "all", waitMs: 500 },
					new AbortController().signal,
					null,
					{ cwd: "." },
				);
				// Unknown binding preserves the pre-#1095 doctrine: a non-empty result
				// is confirmed and reconciled.
				expect(reconcileScanDiagnosticsMock).toHaveBeenCalledTimes(1);
				expect(reconcileScanDiagnosticsMock.mock.calls[0][2]).toBe(true);
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("reconciles a confirmed CLEAN (empty, non-tier3-silent) result — corrects a stale footer to empty", async () => {
			answerTouches();
			mocked.cascadeTier = "waits";
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-reconcile-clean-"),
			);
			const clean = path.join(tmpDir, "clean.ts");
			fs.writeFileSync(clean, "const value = 1;\n");

			const tool = createLspDiagnosticsTool(() => 1);
			try {
				await tool.execute(
					"diag-reconcile-clean",
					{ path: clean, severity: "all" },
					new AbortController().signal,
					null,
					{ cwd: "." },
				);

				expect(reconcileScanDiagnosticsMock).toHaveBeenCalledTimes(1);
				const [filePath, diags, confirmed] =
					reconcileScanDiagnosticsMock.mock.calls[0];
				expect(filePath).toBe(toPosix(clean));
				expect(confirmed).toBe(true);
				expect(diags).toEqual([]);
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("batch mode also reconciles each confirmed file", async () => {
			answerTouches();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-reconcile-batch-"),
			);
			const good = path.join(tmpDir, "good.ts");
			const bad = path.join(tmpDir, "bad.ts");
			fs.writeFileSync(good, "const value = 1;\n");
			fs.writeFileSync(bad, "const value: number = 'oops';\n");

			const tool = createLspDiagnosticsTool(() => 1);
			try {
				await tool.execute(
					"diag-reconcile-batch",
					{ paths: [good, bad], severity: "all", concurrency: 2 },
					new AbortController().signal,
					null,
					{ cwd: "." },
				);

				const reconciledPaths = reconcileScanDiagnosticsMock.mock.calls.map(
					(call) => call[0],
				);
				expect(reconciledPaths.sort()).toEqual([bad, good].map(toPosix).sort());
			} finally {
				removeTempDirSync(tmpDir);
			}
		});
	});

	// #586: a `// nosemgrep` comment must suppress an opengrep finding the same
	// way it already does in the per-edit dispatch runner — previously this
	// standalone diagnostics-query path ignored the tool's native inline
	// suppression entirely.
	describe("#586 auxiliary inline-suppression (nosemgrep)", () => {
		const RULE = "generic.secrets.security.detected-github-token";

		function semgrepDiag(line0Based: number) {
			return {
				severity: 1,
				message: "GitHub token detected",
				range: {
					start: { line: line0Based, character: 0 },
					end: { line: line0Based, character: 10 },
				},
				source: "Semgrep",
				code: RULE,
			};
		}

		it("single file: a `// nosemgrep` comment on the finding's line drops it from lsp_diagnostics", async () => {
			answerTouches();
			(mocked.service as any).getDiagnostics = vi
				.fn()
				.mockResolvedValue([semgrepDiag(0)]);
			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-nosemgrep-"),
			);
			const target = path.join(tmpDir, "secret.ts");
			fs.writeFileSync(target, "const token = 'x';  // nosemgrep\n");

			try {
				const result = (await tool.execute(
					"diag-nosemgrep-file",
					{ path: target, severity: "all" },
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect(result.isError).toBeUndefined();
				expect(result.details?.totalDiagnostics).toBe(0);
				expect(String(result.content[0]?.text)).toBe(
					"Primary LSP (typescript): confirmed clean.\n\nNo auxiliary findings.",
				);
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("single file: the same finding WITHOUT a nosemgrep comment still surfaces", async () => {
			(mocked.service as any).getDiagnostics = vi
				.fn()
				.mockResolvedValue([semgrepDiag(0)]);
			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-nosemgrep-control-"),
			);
			const target = path.join(tmpDir, "secret.ts");
			fs.writeFileSync(target, "const token = 'x';\n");

			try {
				const result = (await tool.execute(
					"diag-nosemgrep-control",
					{ path: target, severity: "all" },
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect(result.isError).toBeUndefined();
				expect(result.details?.totalDiagnostics).toBe(1);
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("batch mode: nosemgrep-suppressed file drops its finding while an unsuppressed file keeps its own", async () => {
			(mocked.service as any).getDiagnostics = vi
				.fn()
				.mockImplementation(async () => {
					return [semgrepDiag(0)];
				});
			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-nosemgrep-batch-"),
			);
			const suppressed = path.join(tmpDir, "suppressed.ts");
			const unsuppressed = path.join(tmpDir, "unsuppressed.ts");
			fs.writeFileSync(suppressed, "const token = 'x';  // nosemgrep\n");
			fs.writeFileSync(unsuppressed, "const token = 'x';\n");

			try {
				const result = (await tool.execute(
					"diag-nosemgrep-batch",
					{
						paths: [suppressed, unsuppressed],
						severity: "all",
						concurrency: 2,
					},
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect(result.isError).toBeUndefined();
				expect(result.details?.totalDiagnostics).toBe(1);
			} finally {
				removeTempDirSync(tmpDir);
			}
		});
	});

	// Primary/auxiliary split + serverScope: a dogfooding session reported a
	// 55-diagnostic lsp_diagnostics result that was 54 ast-grep findings and 1
	// typescript entry — real signal (the type checker's confirmation) buried
	// in aux noise. The fix reports primary-server confirmation as its own
	// line/section, independent of however many auxiliary findings exist, and
	// adds an opt-in `serverScope: "primary"` that skips auxiliary scanners
	// entirely for a fast, low-noise "does this have real type errors" check.
	describe("primary/auxiliary confirmation split + serverScope", () => {
		it("single file: splits mixed-source diagnostics into a Primary line and an Auxiliary findings section", async () => {
			answerTouches();
			(mocked.service as any).getDiagnostics = vi
				.fn()
				.mockImplementation(async (filePath: string) => {
					if (filePath.endsWith("mixed.ts")) {
						return [
							{
								severity: 1,
								message: "Type 'string' is not assignable to type 'number'.",
								range: {
									start: { line: 0, character: 0 },
									end: { line: 0, character: 1 },
								},
								source: "typescript",
								serverId: "typescript",
							},
							{
								severity: 2,
								message: "avoid nested ternaries",
								range: {
									start: { line: 1, character: 0 },
									end: { line: 1, character: 1 },
								},
								source: "ast-grep",
								serverId: "ast-grep",
							},
						];
					}
					return [];
				});
			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-split-"),
			);
			const mixed = path.join(tmpDir, "mixed.ts");
			fs.writeFileSync(mixed, "const value: number = 'oops';\nconst x = 1;\n");

			try {
				const result = (await tool.execute(
					"diag-split-file",
					{ path: mixed, severity: "all", auxiliary: "full" },
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect(result.isError).toBeUndefined();
				expect(result.details?.primaryServerId).toBe("typescript");
				expect(result.details?.primaryDiagnosticsCount).toBe(1);
				expect(result.details?.auxiliaryDiagnosticsCount).toBe(1);
				const text = String(result.content[0]?.text);
				expect(text).toContain("Primary LSP (typescript): 1 diagnostic.");
				expect(text).toContain("Auxiliary findings (1):");
				expect(text).toContain("not assignable");
				expect(text).toContain("nested ternaries");
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("serverScope: 'primary' passes clientScope: 'primary' to touchFile, skipping auxiliary scanners", async () => {
			const touchFile = vi.fn().mockResolvedValue({ diags: [] });
			(mocked.service as any).touchFile = touchFile;
			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-scope-"),
			);
			const clean = path.join(tmpDir, "clean.ts");
			fs.writeFileSync(clean, "const value = 1;\n");

			try {
				const result = (await tool.execute(
					"diag-scope-primary",
					{ path: clean, severity: "all", serverScope: "primary" },
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect(result.isError).toBeUndefined();
				expect(touchFile).toHaveBeenCalledTimes(1);
				expect(touchFile.mock.calls[0]?.[2]?.clientScope).toBe("primary");
				expect(result.details?.serverScope).toBe("primary");
				// #629: the confirmation touch's own (already correctly-scoped)
				// return value must be used directly as the diagnostics content —
				// a second, unconditionally-UNSCOPED getDiagnostics() call would
				// silently re-touch every auxiliary scanner (opengrep, typos, …)
				// even though serverScope:"primary" asked to skip them, and would
				// cost a second LSP round trip on top of the confirmation touch.
				expect(
					(mocked.service as { getDiagnostics: ReturnType<typeof vi.fn> })
						.getDiagnostics,
				).not.toHaveBeenCalled();
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("#629: serverScope 'primary' diagnostics content comes from touchFile's own return value, not a second getDiagnostics call", async () => {
			const primaryOnlyDiagnostic = {
				severity: 1,
				message: "Type 'string' is not assignable to type 'number'.",
				range: {
					start: { line: 0, character: 0 },
					end: { line: 0, character: 1 },
				},
				source: "typescript",
			};
			const touchFile = vi
				.fn()
				.mockResolvedValue({ diags: [primaryOnlyDiagnostic] });
			(mocked.service as any).touchFile = touchFile;
			// If the bug regresses (a second, unscoped getDiagnostics() call feeds
			// the actual content) this mock would return an aux-scanner finding
			// that serverScope:"primary" should never have touched, and the
			// assertions below would catch it either way — either via the wrong
			// diagnostic content or via getDiagnostics having been called at all.
			(mocked.service as any).getDiagnostics = vi.fn().mockResolvedValue([
				{
					severity: 2,
					message: "aux finding that primary scope must never see",
					range: {
						start: { line: 1, character: 0 },
						end: { line: 1, character: 1 },
					},
					source: "ast-grep",
				},
			]);
			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-scope-content-"),
			);
			const bad = path.join(tmpDir, "bad.ts");
			fs.writeFileSync(bad, "const value: number = 'oops';\n");

			try {
				const result = (await tool.execute(
					"diag-scope-primary-content",
					{ path: bad, severity: "all", serverScope: "primary" },
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect(result.isError).toBeUndefined();
				expect(
					(mocked.service as { getDiagnostics: ReturnType<typeof vi.fn> })
						.getDiagnostics,
				).not.toHaveBeenCalled();
				expect(result.details?.totalDiagnostics).toBe(1);
				expect(String(result.content[0]?.text)).toContain("not assignable");
				expect(String(result.content[0]?.text)).not.toContain(
					"aux finding that primary scope must never see",
				);
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("#629: touchFile resolving to undefined (no clients) still falls back to getDiagnostics", async () => {
			const touchFile = vi.fn().mockResolvedValue(undefined);
			(mocked.service as any).touchFile = touchFile;
			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-scope-fallback-"),
			);
			const bad = path.join(tmpDir, "bad.ts");
			fs.writeFileSync(bad, "const value: number = 'oops';\n");

			try {
				const result = (await tool.execute(
					"diag-scope-primary-fallback",
					{ path: bad, severity: "all", serverScope: "primary" },
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect(result.isError).toBeUndefined();
				expect(
					(mocked.service as { getDiagnostics: ReturnType<typeof vi.fn> })
						.getDiagnostics,
				).toHaveBeenCalled();
				expect(result.details?.totalDiagnostics).toBe(1);
				expect(String(result.content[0]?.text)).toContain("not assignable");
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("default (no serverScope param) still passes clientScope: 'all' to touchFile", async () => {
			const touchFile = vi.fn().mockResolvedValue({ diags: [] });
			(mocked.service as any).touchFile = touchFile;
			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-scope-default-"),
			);
			const clean = path.join(tmpDir, "clean.ts");
			fs.writeFileSync(clean, "const value = 1;\n");

			try {
				const result = (await tool.execute(
					"diag-scope-default",
					{ path: clean, severity: "all", waitMs: 500 },
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect(result.isError).toBeUndefined();
				expect(touchFile.mock.calls[0]?.[2]?.clientScope).toBe("all");
				expect(result.details?.serverScope).toBe("all");
				// #629: waitMs alone also takes the touchFile branch — same
				// single-round-trip contract applies regardless of serverScope.
				expect(
					(mocked.service as { getDiagnostics: ReturnType<typeof vi.fn> })
						.getDiagnostics,
				).not.toHaveBeenCalled();
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("#629: default all-scope path uses touchFile and avoids a second getDiagnostics call", async () => {
			const touchFile = vi.fn().mockResolvedValue({ diags: [] });
			(mocked.service as any).touchFile = touchFile;
			const getDiagnostics = vi.fn().mockResolvedValue([]);
			(mocked.service as any).getDiagnostics = getDiagnostics;
			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-scope-default-touch-"),
			);
			const clean = path.join(tmpDir, "clean.ts");
			fs.writeFileSync(clean, "const value = 1;\n");

			try {
				const result = (await tool.execute(
					"diag-scope-default-touch",
					{ path: clean, severity: "all" },
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect(result.isError).toBeUndefined();
				expect(touchFile).toHaveBeenCalledWith(
					toPosix(clean),
					"const value = 1;\n",
					expect.objectContaining({ clientScope: "all" }),
				);
				expect(getDiagnostics).not.toHaveBeenCalled();
			} finally {
				removeTempDirSync(tmpDir);
			}
		});

		it("directory: splits the flattened multi-file listing into Primary/Auxiliary sections", async () => {
			(mocked.service as any).getDiagnostics = vi
				.fn()
				.mockImplementation(async (filePath: string) => {
					if (filePath.endsWith("bad.ts")) {
						return [
							{
								severity: 1,
								message: "Type 'string' is not assignable to type 'number'.",
								range: {
									start: { line: 0, character: 0 },
									end: { line: 0, character: 1 },
								},
								source: "typescript",
								serverId: "typescript",
							},
						];
					}
					if (filePath.endsWith("noisy.ts")) {
						return [
							{
								severity: 2,
								message: "avoid nested ternaries",
								range: {
									start: { line: 0, character: 0 },
									end: { line: 0, character: 1 },
								},
								source: "ast-grep",
								serverId: "ast-grep",
							},
						];
					}
					return [];
				});
			const tool = createLspDiagnosticsTool();
			const tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-lsp-diag-dir-split-"),
			);
			fs.writeFileSync(
				path.join(tmpDir, "bad.ts"),
				"const value: number = 'oops';\n",
			);
			fs.writeFileSync(path.join(tmpDir, "noisy.ts"), "const x = 1;\n");

			try {
				const result = (await tool.execute(
					"diag-dir-split",
					{ path: tmpDir, severity: "all", concurrency: 2, auxiliary: "full" },
					new AbortController().signal,
					null,
					{ cwd: "." },
				)) as any;

				expect(result.isError).toBeUndefined();
				expect(result.details?.primaryDiagnosticsCount).toBe(1);
				expect(result.details?.auxiliaryDiagnosticsCount).toBe(1);
				const text = String(result.content[0]?.text);
				expect(text).toContain("Primary findings (1):");
				expect(text).toContain("Auxiliary findings (1):");
				expect(text.indexOf("Primary findings")).toBeLessThan(
					text.indexOf("Auxiliary findings"),
				);
			} finally {
				removeTempDirSync(tmpDir);
			}
		});
	});
});

/**
 * #3041 recurrence: `lens_diagnostics({source:"lsp", …})` folds straight into
 * this tool, and it reported ast-grep findings on paths the rule's OWN `ignores`
 * globs carve out (#965) — the one suppression surface a rule author controls.
 * ast-grep applies those globs in its `scan` walk but NOT to the per-document
 * diagnostics its LSP publishes (measured against ast-grep 0.45.3), so this
 * standalone query path has to apply them itself.
 */
describe("lsp_diagnostics per-rule ignores carve-out (#3041)", () => {
	beforeEach(resetServiceDouble);

	// The shipped catalog rule that carves out `scripts/**` (#965).
	const RULE = "no-console-except-error";

	async function check(relative: string) {
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-diag-ignores-"),
		);
		const file = path.join(tmpDir, relative);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "console.log('cli output');\n");
		(mocked.service as any).getDiagnostics = vi.fn().mockResolvedValue([
			{
				severity: 2,
				message: "Avoid console.log/debug/warn in production code",
				range: {
					start: { line: 0, character: 0 },
					end: { line: 0, character: 11 },
				},
				source: "ast-grep",
				code: RULE,
			},
		]);
		try {
			const result = (await createLspDiagnosticsTool().execute(
				"diag-rule-ignores",
				{ paths: [file], severity: "all", auxiliary: "full" },
				new AbortController().signal,
				null,
				{ cwd: tmpDir },
			)) as any;
			return {
				total: result.details?.totalDiagnostics,
				text: String(result.content[0]?.text),
			};
		} finally {
			removeTempDirSync(tmpDir);
		}
	}

	it("omits a finding whose rule carves out the requested path", async () => {
		const { total, text } = await check(path.join("scripts", "cli.ts"));
		expect(total).toBe(0);
		expect(text).not.toContain("Avoid console.log");
	});

	it("reports the same finding on a path the rule does not carve out", async () => {
		const { total, text } = await check(path.join("src", "app.ts"));
		expect(total).toBe(1);
		expect(text).toContain("Avoid console.log");
	});
});

describe("lsp_diagnostics severity validation (#5138 D9)", () => {
	it("refuses an unknown severity and names the accepted tiers", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lsp-sev-"));
		const file = path.join(tmpDir, "bad.ts");
		fs.writeFileSync(file, "const value = 1;\n");
		try {
			const result = (await createLspDiagnosticsTool().execute(
				"diag-bad-severity",
				{ path: file, severity: "Warning" },
				new AbortController().signal,
				null,
				{ cwd: tmpDir },
			)) as any;
			expect(result.isError).toBe(true);
			const text = String(result.content[0]?.text);
			expect(text).toContain('Unknown severity "Warning"');
			expect(text).toContain("error, warning, information, hint, all");
		} finally {
			removeTempDirSync(tmpDir);
		}
	});
});

describe("lsp_diagnostics clean needs a server answer (#5258)", () => {
	beforeEach(resetServiceDouble);

	const tsError = {
		message: "Type 'number' is not assignable to type 'string'.",
		category: "error",
		code: 2322,
		startLocation: { line: 1, offset: 7 },
		endLocation: { line: 1, offset: 8 },
	};
	const auxRow = {
		severity: 2,
		message: "aux finding",
		range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
		source: "ast-grep",
		serverId: "ast-grep",
	};

	function syncAnswers(body: unknown[] | undefined) {
		const service = mocked.service as any;
		service.getAdvertisedCommands = vi
			.fn()
			.mockResolvedValue(
				body === undefined ? [] : ["typescript.tsserverRequest"],
			);
		service.executeCommand = vi.fn(
			async (_file: string, _command: string, args: unknown[]) => ({
				executed: true,
				result: {
					success: true,
					body: args[0] === "semanticDiagnosticsSync" ? (body ?? []) : [],
				},
			}),
		);
	}

	async function check(
		params: Record<string, unknown>,
		name = "probe.ts",
	): Promise<{ text: string; details: any }> {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-5258-"));
		const file = path.join(tmpDir, name);
		fs.writeFileSync(file, "export const value = 1;\n");
		try {
			const result = (await createLspDiagnosticsTool().execute(
				"diag-5258",
				{
					// #6680: these cases assert inline auxiliary rows; the default
					// summary presentation is covered by the #6680 describes below.
					auxiliary: "full",
					...params,
					...(params.paths ? { paths: [file] } : { path: file }),
				},
				new AbortController().signal,
				null,
				{ cwd: tmpDir },
			)) as any;
			return {
				text: String(result.content[0]?.text),
				details: result.details,
			};
		} finally {
			removeTempDirSync(tmpDir);
		}
	}

	it("a declared no-diagnostics primary is unconfirmed and says no server checks the file (#6175)", async () => {
		(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
			diags: [],
			inconclusive: true,
			inconclusiveServerIds: ["cmake"],
			inconclusiveReason: "diagnostics-wait",
			primaryAnswered: false,
			primaryNoDiagnostics: true,
		});
		const single = await check({ severity: "all" });
		expect(single.text).toContain("no server checks this file");
		expect(single.text).not.toContain("confirmed clean");
		expect(single.text).not.toContain("check timed out");
		expect(single.details?.unconfirmed).toBe(true);
		expect(single.details?.timedOut).toBe(true);
		const batch = await check({ paths: true, severity: "all" });
		expect(batch.details?.outcomeCounts).toMatchObject({
			inconclusive: 1,
			unsupported: 0,
			clean: 0,
		});
		expect(batch.details?.unconfirmedFiles).toBe(1);
		expect(batch.text).toContain("no server checks this file");
	});

	it("a directory scan names a declared no-diagnostics file as unconfirmed (#6175)", async () => {
		(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
			diags: [],
			inconclusive: true,
			inconclusiveServerIds: ["cmake"],
			inconclusiveReason: "diagnostics-wait",
			primaryAnswered: false,
			primaryNoDiagnostics: true,
		});
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6175-"));
		fs.writeFileSync(
			path.join(tmpDir, "probe.ts"),
			"export const value = 1;\n",
		);
		try {
			const result = (await createLspDiagnosticsTool().execute(
				"diag-6175-dir",
				{ path: tmpDir, severity: "all" },
				new AbortController().signal,
				null,
				{ cwd: tmpDir },
			)) as any;
			expect(String(result.content[0]?.text)).toContain(
				"no server checks this file",
			);
			expect(result.details?.outcomeCounts).toMatchObject({
				inconclusive: 1,
				unsupported: 0,
				clean: 0,
			});
			expect(result.details?.unconfirmedFiles).toBe(1);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("keeps an auxiliary clean answer beside a no-diagnostics primary unconfirmed (#6175)", async () => {
		(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
			diags: [],
			inconclusive: true,
			inconclusiveServerIds: ["cmake"],
			inconclusiveReason: "diagnostics-wait",
			primaryNoDiagnostics: true,
			primaryAnswered: false,
			answeredServerIds: ["opengrep"],
		});
		const single = await check({ severity: "all" });
		expect(single.text).toContain("no server checks this file");
		expect(single.text).toContain("Auxiliary answered: opengrep.");
		expect(single.text).not.toContain("answered clean");
		expect(single.text).not.toContain(
			"a custom server with no pull provider has not published diagnostics yet",
		);
		expect(single.details?.unconfirmed).toBe(true);
		const batch = await check({ paths: true, severity: "all" });
		expect(batch.text).not.toContain("silent-on-clean");
		expect(batch.text).toContain("no server checks this file");
		expect(batch.text).toContain("opengrep answered");
		expect(batch.details?.outcomeCounts).toMatchObject({
			inconclusive: 1,
			clean: 0,
		});
		expect(batch.details?.unconfirmedFiles).toBe(1);
	});

	it("a directory scan names an answered auxiliary beside a no-diagnostics file (#6175)", async () => {
		(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
			diags: [],
			inconclusive: true,
			inconclusiveServerIds: ["cmake"],
			inconclusiveReason: "diagnostics-wait",
			primaryNoDiagnostics: true,
			primaryAnswered: false,
			answeredServerIds: ["opengrep"],
		});
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6175-dir-"));
		fs.writeFileSync(
			path.join(tmpDir, "probe.ts"),
			"export const value = 1;\n",
		);
		try {
			const result = (await createLspDiagnosticsTool().execute(
				"diag-6175-dir-aux",
				{ path: tmpDir, severity: "all" },
				new AbortController().signal,
				null,
				{ cwd: tmpDir },
			)) as any;
			const text = String(result.content[0]?.text);
			expect(text).toContain("no server checks this file");
			expect(text).toContain("1 file where no server checks this file:");
			expect(text).toContain("opengrep answered");
			expect(result.details?.outcomeCounts).toMatchObject({
				inconclusive: 1,
				clean: 0,
			});
			expect(result.details?.unconfirmedFiles).toBe(1);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("delivers auxiliary findings beside a no-diagnostics primary without confirming it (#6175)", async () => {
		(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
			diags: [
				{
					severity: 1,
					message: "aux finding",
					range: {
						start: { line: 0, character: 0 },
						end: { line: 0, character: 1 },
					},
					source: "opengrep",
					serverId: "opengrep",
				},
			],
			inconclusive: true,
			inconclusiveServerIds: ["cmake"],
			inconclusiveReason: "diagnostics-wait",
			primaryNoDiagnostics: true,
			primaryAnswered: false,
			answeredServerIds: ["opengrep"],
		});
		const single = await check({ severity: "all" });
		expect(single.text).toContain("no server checks this file");
		expect(single.text).toContain("Auxiliary findings (1)");
		expect(single.text).toContain("Auxiliary answered: opengrep.");
		expect(single.text).not.toContain("answered clean");
		expect(single.text).not.toContain(
			"a custom server with no pull provider has not published diagnostics yet",
		);
		expect(single.details?.unconfirmed).toBe(true);
		expect(reconcileScanDiagnosticsMock).toHaveBeenCalled();
		expect(reconcileScanDiagnosticsMock.mock.calls.at(-1)?.[5]).toBe(true);
		const batch = await check({ paths: true, severity: "all" });
		expect(batch.text).not.toContain("silent-on-clean");
		expect(batch.details?.outcomeCounts).toMatchObject({
			inconclusive: 1,
			findings: 0,
		});
		expect(batch.details?.unconfirmedFiles).toBe(1);
	});

	it("does not replace stored findings or claim lsp coverage from an answered auxiliary (#6175)", async () => {
		const onConfirmedNoBlockers = vi.fn();
		// The real store returns false for an incomplete reconcile, so the
		// callback below only fires when the read claimed a complete answer.
		reconcileScanDiagnosticsMock.mockImplementation(
			(
				_file: unknown,
				_diags: unknown,
				_confirmed: unknown,
				_writeIndex: unknown,
				_observedAt: unknown,
				incomplete: unknown,
			) => incomplete !== true,
		);
		(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
			diags: [
				{
					severity: 2,
					message: "aux warning",
					range: {
						start: { line: 0, character: 0 },
						end: { line: 0, character: 1 },
					},
					source: "opengrep",
					serverId: "opengrep",
				},
			],
			inconclusive: true,
			inconclusiveServerIds: ["cmake"],
			inconclusiveReason: "diagnostics-wait",
			primaryNoDiagnostics: true,
			primaryAnswered: false,
			answeredServerIds: ["opengrep"],
		});
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-6175-store-"),
		);
		const file = path.join(tmpDir, "probe.ts");
		fs.writeFileSync(file, "export const value = 1;\n");
		try {
			await createLspDiagnosticsTool(() => 1, onConfirmedNoBlockers).execute(
				"diag-6175-store",
				{ path: file, severity: "all" },
				new AbortController().signal,
				null,
				{ cwd: tmpDir },
			);
			expect(onConfirmedNoBlockers).not.toHaveBeenCalled();
			expect(reconcileScanDiagnosticsMock).toHaveBeenCalled();
			expect(reconcileScanDiagnosticsMock.mock.calls.at(-1)?.[5]).toBe(true);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("carries the primary fact and auxiliary answer from a warm incumbent (#6175)", async () => {
		mocked.warmAttached = true;
		mocked.attachedDiagnostics.mockResolvedValue({
			available: true,
			response: {
				contentHash: "",
				diagnostics: [],
				binding: { boundToCurrentDisk: true },
				primaryNoDiagnostics: true,
				primaryAnswered: false,
				answeredServerIds: ["typos"],
				unconfirmedServerIds: ["opengrep"],
			},
		});
		const single = await check({ severity: "all" });
		expect(single.text).toContain("no server checks this file");
		expect(single.text).toContain("Auxiliary answered: typos.");
		expect(single.text).not.toContain("answered clean");
		expect(single.text).toContain("Auxiliary coverage INCOMPLETE — opengrep");
		expect(single.details?.unconfirmed).toBe(true);
	});

	it("keeps an auxiliary clean answer beside a no-diagnostics primary unconfirmed, not proven (#6175)", async () => {
		(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
			diags: [],
			inconclusive: true,
			inconclusiveServerIds: ["cmake"],
			inconclusiveReason: "diagnostics-wait",
			primaryNoDiagnostics: true,
			primaryAnswered: false,
			answeredServerIds: ["opengrep"],
		});
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-6175-check-"),
		);
		const file = path.join(tmpDir, "probe.ts");
		fs.writeFileSync(file, "export const value = 1;\n");
		try {
			const check = await checkFile(file, mocked.service as any, {
				cwd: tmpDir,
				severity: "all",
				source: "lsp_diagnostics",
				sessionId: undefined,
			});
			expect(check.verdict.confirmation).toBe("unconfirmed");
			expect(check.verdict.unanswered).toBe(false);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("keeps an unconfirmed auxiliary gap beside an answered auxiliary's findings (#6175)", async () => {
		(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
			diags: [
				{
					severity: 1,
					message: "aux finding",
					range: {
						start: { line: 0, character: 0 },
						end: { line: 0, character: 1 },
					},
					source: "opengrep",
					serverId: "opengrep",
				},
			],
			inconclusive: true,
			inconclusiveServerIds: ["cmake"],
			inconclusiveReason: "diagnostics-wait",
			primaryNoDiagnostics: true,
			primaryAnswered: false,
			answeredServerIds: ["opengrep"],
			unconfirmedServerIds: ["typos"],
			deferredServerIds: ["typos"],
		});
		const single = await check({ severity: "all" });
		expect(single.text).toContain("Auxiliary findings (1)");
		expect(single.text).toContain("Auxiliary coverage INCOMPLETE — typos");
		expect(single.text).toContain("Auxiliary answered: opengrep.");
		expect(single.details?.unconfirmed).toBe(true);
		expect(reconcileScanDiagnosticsMock).toHaveBeenCalled();
		expect(reconcileScanDiagnosticsMock.mock.calls.at(-1)?.[5]).toBe(true);
		const batch = await check({ paths: true, severity: "all" });
		expect(batch.text).toContain("no server checks this file");
		expect(batch.text).toContain("opengrep answered");
		expect(batch.details?.outcomeCounts).toMatchObject({ inconclusive: 1 });
	});

	// Recurrence: the getDiagnostics fallback (the touch resolved no client)
	// returned the last known answer and the empty-result classifier read the
	// file clean, though no server answered this content.
	it("a read no touch answered is unconfirmed, single file and batch", async () => {
		const single = await check({ severity: "all" });
		expect(single.text).not.toContain("confirmed clean");
		expect(single.text).toContain(
			"Primary LSP (typescript): unconfirmed — no language server answer",
		);
		const batch = await check({ paths: true, severity: "all" });
		expect(batch.details?.outcomeCounts).toMatchObject({
			clean: 0,
			inconclusive: 1,
		});
		expect(batch.text).toContain(
			"1 not checked: no language server answer for this file's current content arrived.",
		);
	});

	// The fallback's rows are the last known answer, not a view of these
	// bytes: they neither reach the footer nor retire a recorded blocker.
	async function staleFallbackRows(mode: "path" | "paths") {
		const onConfirmedNoBlockers = vi.fn();
		// A warning: a non-blocking view is what would retire a blocker.
		(mocked.service as any).getDiagnostics = vi
			.fn()
			.mockResolvedValue([{ ...auxRow, message: "stale warning" }]);
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-5258-"));
		const file = path.join(tmpDir, "stale.ts");
		fs.writeFileSync(file, "export const value = 1;\n");
		try {
			const result = (await createLspDiagnosticsTool(
				() => 1,
				onConfirmedNoBlockers,
			).execute(
				"diag-5258-rows",
				{
					severity: "all",
					auxiliary: "full",
					...(mode === "paths" ? { paths: [file] } : { path: file }),
				},
				new AbortController().signal,
				null,
				{ cwd: tmpDir },
			)) as any;
			expect(String(result.content[0]?.text)).toContain("stale warning");
			expect(reconcileScanDiagnosticsMock).not.toHaveBeenCalled();
			expect(onConfirmedNoBlockers).not.toHaveBeenCalled();
		} finally {
			removeTempDirSync(tmpDir);
		}
	}

	it("an unanswered single-file read with findings writes no footer row", async () => {
		await staleFallbackRows("path");
	});

	it("an unanswered batch read with findings writes no footer row", async () => {
		await staleFallbackRows("paths");
	});

	// The unanswered rule must not turn a file no server handles into an
	// unconfirmed check: its outcome stays unsupported, and the unconfirmed
	// tally does not count it under a cause it does not have.
	it("a file no language server handles stays unsupported and out of the unconfirmed tally", async () => {
		const result = await check(
			{ paths: true, severity: "all" },
			"notes.unserved",
		);
		expect(result.details?.outcomeCounts).toMatchObject({
			unsupported: 1,
			inconclusive: 0,
		});
		expect(result.text).not.toContain("unconfirmed");
	});

	// Recurrence (PR #6027 review G1): `tallyConfirmation` skipped every result
	// with findings before its unanswered branch, so a directory scan of a file
	// that only an auxiliary answered printed its rows and never said the
	// primary did not answer.
	it("a directory scan names an unanswered read that has auxiliary rows", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-5258-"));
		fs.writeFileSync(path.join(tmpDir, "probe.ts"), "export const v = 1;\n");
		// No confirmation kind: nothing answered for this content.
		(mocked.service as any).touchFile = vi
			.fn()
			.mockResolvedValue({ diags: [auxRow] });
		try {
			const result = (await createLspDiagnosticsTool().execute(
				"diag-5258-dir",
				{ path: tmpDir, severity: "all", auxiliary: "full" },
				new AbortController().signal,
				null,
				{ cwd: tmpDir },
			)) as any;
			const text = String(result.content[0]?.text);
			expect(text).toContain("aux finding");
			expect(text).toContain("1 unconfirmed");
			expect(text).toContain(
				"no language server answer for this file's current content arrived",
			);
			expect(result.details?.unconfirmedFiles).toBe(1);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	// Recurrence (PR #6027 review F3): an unsupported or unavailable file's
	// reason degraded to the generic "no answer arrived" wording, hiding the
	// specific cause the base reported.
	it("an unsupported file gets no no-answer reason", async () => {
		const result = await check(
			{ paths: true, severity: "all" },
			"notes.unserved",
		);
		const [outcome] = result.details?.outcomes ?? [];
		expect(outcome?.outcome).toBe("unsupported");
		expect(String(outcome?.reason ?? "")).not.toContain(
			"no language server answer",
		);
	});

	it("an unavailable file keeps its health reason", async () => {
		(mocked.service as any).getDiagnosticsHealth = vi.fn().mockReturnValue({
			health: "no_clients",
			serverCountAttempted: 0,
			serverCountReady: 0,
		});
		const result = await check({ paths: true, severity: "all" });
		const [outcome] = result.details?.outcomes ?? [];
		expect(outcome?.outcome).toBe("unavailable");
		expect(outcome?.reason).toContain("LSP unavailable");
		expect(String(outcome?.reason)).not.toContain("no language server answer");
	});

	// Gates fail closed: `touchCompletedConfirmationPolicy` admits the two
	// kinds by name.
	it("a local touch with an unrecognized confirmation kind is unconfirmed", async () => {
		(mocked.service as any).touchFile = vi
			.fn()
			.mockResolvedValue({ diags: [], confirmation: "settled" });
		const result = await check({ severity: "all", serverScope: "primary" });
		expect(result.text).not.toContain("confirmed clean");
		expect(result.details?.unconfirmed).toBe(true);
	});

	// Recurrence: a file no primary server handles read "Primary LSP:
	// confirmed clean." on an auxiliary-only touch that confirmed: there was
	// no primary to answer.
	it("a confirmed touch for a file no primary handles never reads confirmed clean", async () => {
		(mocked.service as any).touchFile = vi
			.fn()
			.mockResolvedValue({ diags: [], confirmation: "confirmed" });
		const result = await check({ severity: "all" }, "notes.unserved");
		expect(result.text).not.toContain("confirmed clean");
		expect(result.text).toContain("Primary LSP: unconfirmed — no language");
	});

	// Recurrence: an all-scope TypeScript touch confirmed on the aggregate
	// gate, and a primary with no live snapshot was read as `waits`, so clean.
	it("an aggregate TypeScript answer with no live primary snapshot is unconfirmed", async () => {
		(mocked.service as any).getCapabilitySnapshots = vi
			.fn()
			.mockResolvedValue([]);
		syncAnswers(undefined);
		answerTouches();
		const result = await check({ severity: "all" });
		expect(result.text).not.toContain("confirmed clean");
		expect(result.details?.unconfirmed).toBe(true);
	});

	// Recurrence (PR #6027 review F4): the shared classifier reads a primary
	// with no snapshot of its own as `waits`, which proves clean. A live
	// auxiliary snapshot must not stand for the primary's.
	it("an auxiliary-only snapshot does not prove TypeScript clean", async () => {
		(mocked.service as any).getCapabilitySnapshots = vi
			.fn()
			.mockResolvedValue([{ serverId: "ast-grep" }]);
		mocked.cascadeTier = "waits";
		syncAnswers(undefined);
		answerTouches();
		const result = await check({ severity: "all" });
		expect(result.text).not.toContain("confirmed clean");
		expect(result.details?.unconfirmed).toBe(true);
	});

	// Recurrence: the sync rows carried no server id, so they rendered as
	// auxiliary findings beside "Primary LSP (typescript): confirmed clean."
	it("tsserver sync findings are the primary's, never beside a confirmed clean", async () => {
		mocked.cascadeTier = "tier3-silent";
		syncAnswers([tsError]);
		answerTouches();
		const result = await check({ severity: "all" });
		expect(result.text).toContain("Primary LSP (typescript): 1 diagnostic.");
		expect(result.text).not.toContain("confirmed clean");
		expect(result.text).not.toContain("Auxiliary findings");
	});

	// Recurrence: an auxiliary row skipped the silent primary's check, so the
	// primary line read clean on the aggregate gate's silence.
	it("a silent primary beside an auxiliary finding is checked, not read clean", async () => {
		mocked.cascadeTier = "tier3-silent";
		(mocked.service as any).touchFile = vi
			.fn()
			.mockResolvedValue({ diags: [auxRow], confirmation: "confirmed" });
		syncAnswers(undefined);
		const unanswered = await check({ severity: "all" });
		expect(unanswered.text).toContain("aux finding");
		expect(unanswered.text).not.toContain("confirmed clean");
		expect(unanswered.details?.unconfirmed).toBe(true);

		syncAnswers([]);
		const answered = await check({ severity: "all" });
		expect(answered.text).toContain(
			"Primary LSP (typescript): confirmed clean.",
		);
		expect(answered.text).toContain("aux finding");
	});

	// Recurrence (PR #6027 review B3): a failed tsserver sync left the view
	// auxiliary-only, yet the non-empty shortcut wrote it to the footer. The
	// blocker retire reads the same reconcile verdict; the real-stack proof
	// that an auxiliary-only view retires nothing is the #4322 case "does not
	// retire a language-server blocker or replace its footer rows on typos'
	// finding alone" (this file's widget-state mock has no `isBlocking`).
	async function failedSyncBesideAuxRow(paths: boolean) {
		mocked.cascadeTier = "tier3-silent";
		(mocked.service as any).touchFile = vi
			.fn()
			.mockResolvedValue({ diags: [auxRow], confirmation: "confirmed" });
		syncAnswers(undefined);
		const result = await check({
			severity: "all",
			...(paths && { paths: true }),
		});
		expect(result.text).toContain("aux finding");
		expect(reconcileScanDiagnosticsMock).not.toHaveBeenCalled();
		return result;
	}

	// The empty half of B3: a failed sync is the same missing answer, so the
	// batch names it the way it names every other unanswered read.
	it("an empty failed sync is not checked, single file and batch", async () => {
		mocked.cascadeTier = "tier3-silent";
		syncAnswers(undefined);
		answerTouches();
		const single = await check({ severity: "all" });
		expect(single.text).toContain(
			"Primary LSP (typescript): unconfirmed — no language server answer",
		);
		const batch = await check({ paths: true, severity: "all" });
		expect(batch.details?.outcomeCounts).toMatchObject({ inconclusive: 1 });
		expect(batch.text).toContain(
			"1 not checked: no language server answer for this file's current content arrived.",
		);
	});

	it("a failed sync beside an auxiliary row writes no footer row", async () => {
		const result = await failedSyncBesideAuxRow(false);
		expect(result.text).toContain(
			"Primary LSP (typescript): unconfirmed — no language server answer",
		);
	});

	// Recurrence (PR #6027 review B5): the same file in a batch or directory
	// was inconclusive, but the tally skipped it for its findings, so no line
	// said the primary check was incomplete.
	it("a batch counts a failed sync beside an auxiliary row as not checked", async () => {
		const result = await failedSyncBesideAuxRow(true);
		expect(result.details?.outcomeCounts).toMatchObject({ inconclusive: 1 });
		expect(result.text).toContain(
			"1 not checked: no language server answer for this file's current content arrived.",
		);
	});

	it("a directory scan counts a failed sync beside an auxiliary row", async () => {
		mocked.cascadeTier = "tier3-silent";
		(mocked.service as any).touchFile = vi
			.fn()
			.mockResolvedValue({ diags: [auxRow], confirmation: "confirmed" });
		syncAnswers(undefined);
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-5258-"));
		fs.writeFileSync(path.join(tmpDir, "probe.ts"), "export const v = 1;\n");
		try {
			const result = (await createLspDiagnosticsTool().execute(
				"diag-5258-dir-sync",
				{ path: tmpDir, severity: "all", auxiliary: "full" },
				new AbortController().signal,
				null,
				{ cwd: tmpDir },
			)) as any;
			const text = String(result.content[0]?.text);
			expect(text).toContain("aux finding");
			expect(text).toContain(
				"1 not checked: no language server answer for this file's current content arrived.",
			);
			expect(result.details?.unconfirmedFiles).toBe(1);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	// Recurrence (PR #6027 review B4): the primary line counted the capped
	// rows, and the sync rows come last, so 200 auxiliary rows pushed the
	// primary's error out and the line read "confirmed clean".
	it("the display cap never hides a primary error behind a clean line", async () => {
		mocked.cascadeTier = "tier3-silent";
		const auxRows = Array.from({ length: 200 }, (_, index) => ({
			...auxRow,
			message: `aux finding ${index}`,
		}));
		(mocked.service as any).touchFile = vi
			.fn()
			.mockResolvedValue({ diags: auxRows, confirmation: "confirmed" });
		syncAnswers([tsError]);
		const result = await check({ severity: "all" });
		expect(result.text).toContain(
			"Found 201 diagnostics (showing 200; auxiliary rows dropped first)",
		);
		expect(result.text).not.toContain("confirmed clean");
		expect(result.text).toContain("Primary LSP (typescript): 1 diagnostic.");
		expect(result.text).toContain(tsError.message);
		expect(result.text).toContain("Auxiliary findings (199):");
		expect(result.details?.primaryDiagnosticsCount).toBe(1);
		expect(
			result.details?.diagnostics.map((row: any) => row.message),
		).toContain(tsError.message);
	});

	// The other half of B4: the primary line and its count read every
	// primary row, not the 200 the cap shows.
	it("the primary count is the uncapped one", async () => {
		mocked.cascadeTier = "tier3-silent";
		syncAnswers(Array.from({ length: 201 }, () => tsError));
		answerTouches();
		const result = await check({ severity: "all" });
		expect(result.text).toContain("Primary LSP (typescript): 201 diagnostics.");
		expect(result.details?.primaryDiagnosticsCount).toBe(201);
	});
});

describe("lsp_diagnostics cap ordering (#6680)", () => {
	beforeEach(resetServiceDouble);

	type DiagRow = {
		severity: number;
		message: string;
		code?: string | number;
		range: {
			start: { line: number; character: number };
			end: { line: number; character: number };
		};
		source: string;
		serverId: string;
	};

	function diag(
		severity: number,
		message: string,
		serverId: string,
		code?: string | number,
	): DiagRow {
		return {
			severity,
			message,
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 1 },
			},
			source: serverId,
			serverId,
			...(code !== undefined && { code }),
		};
	}

	const primaryError = (message = "primary error in later file") =>
		diag(1, message, "typescript");

	function runTool(params: Record<string, unknown>, cwd: string) {
		return createLspDiagnosticsTool().execute(
			"diag-6680",
			{ severity: "all", auxiliary: "full", ...params },
			new AbortController().signal,
			null,
			{ cwd },
		) as Promise<any>;
	}

	function seedPair(firstRows: DiagRow[], secondRows: DiagRow[]): string[] {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6680-"));
		const first = path.join(tmpDir, "a.ts");
		const second = path.join(tmpDir, "b.ts");
		fs.writeFileSync(first, "export const a = 1;\n");
		fs.writeFileSync(second, "export const b = 2;\n");
		(mocked.service as any).touchFile = vi.fn(async (filePath: string) => {
			const key = normalizeMapKey(filePath);
			if (key === normalizeMapKey(first))
				return { diags: firstRows, confirmation: "confirmed" };
			if (key === normalizeMapKey(second))
				return { diags: secondRows, confirmation: "confirmed" };
			return { diags: [], confirmation: "confirmed" };
		});
		return [tmpDir, first, second];
	}

	// Recurrence guarded (#6758, #6840 review F2): the batch report's footer,
	// its out-of-range line and its all-filtered answer had no reader, so any
	// of them could be dropped with every test green.
	it("a batch names how to inspect summarized rows, and an offset past them", async () => {
		const [cwd, ...files] = seedPair(
			[diag(2, "aux a", "ast-grep", "w-rule")],
			[],
		);
		try {
			const run = async (extra: Record<string, unknown>) =>
				String(
					(
						await runTool(
							{ paths: files, auxiliary: "summary", ...extra },
							cwd!,
						)
					).content[0].text,
				);
			expect(await run({})).toMatch(/\n {2}Inspect: run /);
			expect(await run({ ruleOffset: 99 })).toMatch(
				/\nAuxiliary summary: ruleOffset=99 exceeds 1 auxiliary rule types \(no rows shown\)\.\n {2}Inspect: run /,
			);
		} finally {
			removeTempDirSync(cwd!);
		}
	});

	it("a batch whose auxiliary findings are all filtered out says so", async () => {
		const [cwd, ...files] = seedPair(
			[diag(2, "aux a", "ast-grep", "w-rule")],
			[],
		);
		try {
			const result = await runTool(
				{ paths: files, excludeRules: ["ast-grep:*"] },
				cwd!,
			);
			expect(result.content[0].text).toMatch(
				/Total diagnostics: 0 matching[\s\S]*\n\nNo diagnostics matched the active rule filters \(1 finding excluded by includeRules\/excludeRules\)\./,
			);
		} finally {
			removeTempDirSync(cwd!);
		}
	});

	it("a paths batch keeps a primary error behind 200 auxiliary rows in an earlier file", async () => {
		const auxWarnings = Array.from({ length: 200 }, (_, index) =>
			diag(2, `aux hint ${index}`, "ast-grep"),
		);
		const [tmpDir, first, second] = seedPair(auxWarnings, [primaryError()]);
		try {
			const result = await runTool({ paths: [first, second] }, tmpDir);
			const text = String(result.content?.[0]?.text ?? "");
			expect(text).toContain("Primary findings (1):");
			expect(text).toContain("primary error in later file");
			expect(text).toContain("Auxiliary findings (199):");
			expect(text).toContain("... (1 more diagnostics not shown)");
			expect(result.details?.truncated).toBe(true);
			expect(result.details?.totalDiagnostics).toBe(201);
			expect(result.details?.primaryDiagnosticsCount).toBe(1);
			expect(result.details?.auxiliaryDiagnosticsCount).toBe(200);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("a directory scan keeps a primary error behind 200 auxiliary rows in the earlier file", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6680-dir-"));
		const firstFile = path.join(tmpDir, "a.ts");
		const secondFile = path.join(tmpDir, "b.ts");
		fs.writeFileSync(firstFile, "export const a = 1;\n");
		fs.writeFileSync(secondFile, "export const b = 2;\n");
		const auxWarnings = Array.from({ length: 200 }, (_, index) =>
			diag(2, `aux hint ${index}`, "ast-grep"),
		);
		const seen: string[] = [];
		(mocked.service as any).touchFile = vi.fn(async (filePath: string) => {
			const key = normalizeMapKey(filePath);
			if (!seen.includes(key)) seen.push(key);
			if (seen[0] === key)
				return { diags: auxWarnings, confirmation: "confirmed" };
			if (seen[1] === key)
				return { diags: [primaryError()], confirmation: "confirmed" };
			return { diags: [], confirmation: "confirmed" };
		});
		try {
			const result = await runTool({ path: tmpDir }, tmpDir);
			const text = String(result.content?.[0]?.text ?? "");
			expect(seen).toHaveLength(2);
			expect(text).toContain("Primary findings (1):");
			expect(text).toContain("primary error in later file");
			expect(text).toContain("Auxiliary findings (199):");
			expect(text).toContain("Files with errors: 2");
			expect(result.details?.truncated).toBe(true);
			expect(result.details?.totalDiagnostics).toBe(201);
			expect(result.details?.primaryDiagnosticsCount).toBe(1);
			expect(result.details?.auxiliaryDiagnosticsCount).toBe(200);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("a single-file check keeps a primary error over earlier primary warnings", async () => {
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-6680-single-"),
		);
		const file = path.join(tmpDir, "probe.ts");
		fs.writeFileSync(file, "export const value = 1;\n");
		const warnings = Array.from({ length: 200 }, (_, index) =>
			diag(2, `primary warning ${index}`, "typescript"),
		);
		(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
			diags: [...warnings, diag(1, "primary error last", "typescript")],
			confirmation: "confirmed",
		});
		try {
			const result = await runTool({ path: file }, tmpDir);
			const text = String(result.content?.[0]?.text ?? "");
			expect(text).toContain("primary error last");
			expect(text).not.toContain("primary warning 199");
			expect(text).toContain("Found 201 diagnostics (showing 200;");
			expect(text).toContain("1 non-error primary row not shown");
			expect(text).not.toContain("auxiliary rows dropped first");
			expect(result.details?.truncated).toBe(true);
			expect(result.details?.totalDiagnostics).toBe(201);
			expect(result.details?.primaryDiagnosticsCount).toBe(201);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	// Error invariant: in every LSP report shape, a primary error placed last
	// behind ~150 long warnings must survive the char cut (errors first).
	it("single-file: a primary error last behind 150 long warnings is shown first", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6680-ef1-"));
		const file = path.join(tmpDir, "probe.ts");
		fs.writeFileSync(file, "export const value = 1;\n");
		const warnings = Array.from({ length: 150 }, (_, index) =>
			diag(2, `primary warning ${index}`.padEnd(120, "-"), "typescript"),
		);
		(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
			diags: [...warnings, diag(1, "primary error last", "typescript")],
			confirmation: "confirmed",
		});
		try {
			const result = await runTool({ path: file }, tmpDir);
			const text = String(result.content?.[0]?.text ?? "");
			expect(text).toContain("primary error last");
			expect(text.indexOf("primary error last")).toBeLessThan(
				text.indexOf("primary warning 0"),
			);
			const messages = result.details?.diagnostics.map(
				(row: any) => row.message,
			);
			expect(messages).toContain("primary error last");
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("batch: a primary error last behind 150 long warnings is shown first", async () => {
		const warnings = Array.from({ length: 150 }, (_, index) =>
			diag(2, `primary warning ${index}`.padEnd(120, "-"), "typescript"),
		);
		const [tmpDir, first] = seedPair(
			[...warnings, diag(1, "primary error last", "typescript")],
			[],
		);
		try {
			const result = await runTool({ paths: [first] }, tmpDir);
			const text = String(result.content?.[0]?.text ?? "");
			expect(text).toContain("primary error last");
			expect(text.indexOf("primary error last")).toBeLessThan(
				text.indexOf("primary warning 0"),
			);
			const messages = result.details?.diagnostics.map(
				(row: any) => row.message,
			);
			expect(messages).toContain("primary error last");
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("directory: a primary error last behind 150 long warnings is shown first", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6680-ef3-"));
		const file = path.join(tmpDir, "probe.ts");
		fs.writeFileSync(file, "export const value = 1;\n");
		const warnings = Array.from({ length: 150 }, (_, index) =>
			diag(2, `primary warning ${index}`.padEnd(120, "-"), "typescript"),
		);
		(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
			diags: [...warnings, diag(1, "primary error last", "typescript")],
			confirmation: "confirmed",
		});
		try {
			const result = await runTool({ path: tmpDir }, tmpDir);
			const text = String(result.content?.[0]?.text ?? "");
			expect(text).toContain("primary error last");
			expect(text.indexOf("primary error last")).toBeLessThan(
				text.indexOf("primary warning 0"),
			);
			const messages = result.details?.diagnostics.map(
				(row: any) => row.message,
			);
			expect(messages).toContain("primary error last");
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("a single-file check with exactly 200 rows is not cut", async () => {
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-6680-boundary-"),
		);
		const file = path.join(tmpDir, "probe.ts");
		fs.writeFileSync(file, "export const value = 1;\n");
		(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
			diags: Array.from({ length: 200 }, (_, index) =>
				diag(1, `primary error ${index}`, "typescript"),
			),
			confirmation: "confirmed",
		});
		try {
			const result = await runTool({ path: file }, tmpDir);
			expect(result.details?.truncated).toBe(false);
			expect(result.details?.diagnostics).toHaveLength(200);
			expect(String(result.content?.[0]?.text ?? "")).not.toContain("showing");
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("a single-file check names the hidden errors when errors alone exceed the cap", async () => {
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-6680-errors-"),
		);
		const file = path.join(tmpDir, "probe.ts");
		fs.writeFileSync(file, "export const value = 1;\n");
		const errors = Array.from({ length: 201 }, (_, index) =>
			diag(1, `primary error ${index}`, "typescript"),
		);
		(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
			diags: [...errors, diag(2, "primary warning", "typescript")],
			confirmation: "confirmed",
		});
		try {
			const result = await runTool({ path: file }, tmpDir);
			const text = String(result.content?.[0]?.text ?? "");
			expect(text).toContain(
				"Found 202 diagnostics (showing 200; 1 error not shown; 1 non-error primary row not shown):",
			);
			expect(result.details?.truncated).toBe(true);
			expect(result.details?.omittedErrors).toBe(1);
			expect(result.details?.totalDiagnostics).toBe(202);
			expect(result.details?.primaryDiagnosticsCount).toBe(202);
			expect(result.details?.diagnostics).toHaveLength(200);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("a paths batch names hidden errors and never reads a fully cut file as clean", async () => {
		// Messages are padded to a fixed width so the 16,000-char budget cut
		// below does not depend on the host's tmpdir path length: with short
		// messages the 200 row-capped lines fit the budget whole under a
		// short Linux CI tmpdir (`/tmp/...`) while exceeding it under a long
		// local one, flipping `truncatedByChars` by environment.
		const firstRows = Array.from({ length: 200 }, (_, index) =>
			primaryError(`first error ${index}`.padEnd(60, "-")),
		);
		const secondRows = Array.from({ length: 5 }, (_, index) =>
			primaryError(`second error ${index}`),
		);
		const [tmpDir, first, second] = seedPair(firstRows, secondRows);
		try {
			const result = await runTool({ paths: [first, second] }, tmpDir);
			const text = String(result.content?.[0]?.text ?? "");
			expect(text).toContain(
				"... (5 more diagnostics not shown, including 5 errors)",
			);
			expect(text).toMatch(/Outcomes: .*clean=0.*findings=2/);
			expect(result.details?.truncated).toBe(true);
			expect(result.details?.totalDiagnostics).toBe(205);
			// #6680: the 16,000-char budget cuts further primary errors after the
			// row cap, so the omitted-error total is the row-cap 5 plus the
			// char-cut ones; the row-cap line above still names its own 5.
			const shownErrors = result.details?.diagnostics.filter(
				(row: any) => row.severity === 1,
			).length;
			expect(result.details?.omittedErrors).toBe(205 - shownErrors);
			expect(result.details?.truncatedByChars).toBe(true);
			expect(result.details?.primaryDiagnosticsCount).toBe(200);
			expect(result.details?.outcomeCounts).toMatchObject({
				findings: 2,
				clean: 0,
			});
			expect(
				result.details?.outcomes?.every(
					(entry: any) => entry.outcome === "findings",
				),
			).toBe(true);
			// Inline-shown rows only: the char budget cut the row-capped 200,
			// and every shown row is a severity-1 primary error.
			expect(result.details?.diagnostics.length).toBe(shownErrors);
			if (result.details?.truncatedByChars) {
				expect(text).toContain(
					`omittedErrors=${result.details?.omittedErrors}`,
				);
			}
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("a directory scan names hidden errors and counts a fully cut file as having findings", async () => {
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-6680-dir-errors-"),
		);
		const firstFile = path.join(tmpDir, "a.ts");
		const secondFile = path.join(tmpDir, "b.ts");
		fs.writeFileSync(firstFile, "export const a = 1;\n");
		fs.writeFileSync(secondFile, "export const b = 2;\n");
		const firstRows = Array.from({ length: 200 }, (_, index) =>
			primaryError(`first error ${index}`),
		);
		const secondRows = Array.from({ length: 5 }, (_, index) =>
			primaryError(`second error ${index}`),
		);
		const seen: string[] = [];
		(mocked.service as any).touchFile = vi.fn(async (filePath: string) => {
			const key = normalizeMapKey(filePath);
			if (!seen.includes(key)) seen.push(key);
			if (seen[0] === key)
				return { diags: firstRows, confirmation: "confirmed" };
			if (seen[1] === key)
				return { diags: secondRows, confirmation: "confirmed" };
			return { diags: [], confirmation: "confirmed" };
		});
		try {
			const result = await runTool({ path: tmpDir }, tmpDir);
			const text = String(result.content?.[0]?.text ?? "");
			expect(seen).toHaveLength(2);
			expect(text).toContain("Files with errors: 2");
			expect(text).toContain(
				"... (5 more diagnostics not shown, including 5 errors)",
			);
			expect(text).not.toContain("No diagnostics found.");
			expect(result.details?.truncated).toBe(true);
			expect(result.details?.totalDiagnostics).toBe(205);
			// #6680: directory lines are relative, so the row-capped 200 fit the
			// char budget whole and the omitted-error total is exactly the row
			// cap's 5 (its line above names the same 5).
			expect(result.details?.omittedErrors).toBe(5);
			expect(result.details?.truncatedByChars).toBe(false);
			expect(result.details?.outcomeCounts).toMatchObject({
				findings: 2,
				clean: 0,
			});
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("ranks primary errors, other primary rows, auxiliary errors, then other auxiliary rows in original order", async () => {
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-6680-order-"),
		);
		const tsFile = path.join(tmpDir, "a.ts");
		const secondFile = path.join(tmpDir, "b.ts");
		fs.writeFileSync(tsFile, "export const a = 1;\n");
		fs.writeFileSync(secondFile, "export const b = 2;\n");
		// Directory mode below renders fixed relative names (a.ts/b.ts),
		// so each auxiliary row line is a fixed 459 chars (29-char
		// "a.ts:1:1: warning[ast-grep]: " prefix + 430-char padded
		// message) regardless of the host tmpdir length; only the
		// one-line Directory header carries that length, a swing far
		// below one row. Padding to 430 leaves ~296 chars of slack
		// after the pinned count fits, so the cut count is the same
		// on a short (/tmp) and a long (macOS) tmpdir.
		const auxWarnings = Array.from({ length: 200 }, (_, index) =>
			diag(2, `aux warning ${index}`.padEnd(430, "-"), "ast-grep"),
		);
		const secondRows = [
			diag(1, "marksman primary error", "marksman"),
			diag(2, "marksman primary warning", "marksman"),
			diag(1, "ast-grep aux error", "ast-grep"),
		];
		(mocked.service as any).touchFile = vi.fn(async (filePath: string) => {
			const key = normalizeMapKey(filePath);
			if (key === normalizeMapKey(tsFile))
				return { diags: auxWarnings, confirmation: "confirmed" };
			if (key === normalizeMapKey(secondFile))
				return { diags: secondRows, confirmation: "confirmed" };
			return { diags: [], confirmation: "confirmed" };
		});
		try {
			const result = await runTool({ path: tmpDir }, tmpDir);
			const text = String(result.content?.[0]?.text ?? "");
			expect(text).toContain("Primary findings (2):");
			expect(text).toContain("marksman primary error");
			expect(text).toContain("marksman primary warning");
			expect(text).toContain("Auxiliary findings (198):");
			expect(text).toContain("ast-grep aux error");
			expect(text).toContain("... (3 more diagnostics not shown)");
			expect(text).not.toContain(", including");
			expect(result.details?.primaryDiagnosticsCount).toBe(2);
			expect(result.details?.auxiliaryDiagnosticsCount).toBe(201);
			// #6680: the 16,000-char budget cuts the tail of the inline auxiliary
			// block after the 200-row cap, so the shown set is a prefix of the
			// row-capped order: leading aux warnings in order, then the primary
			// rows and the promoted aux error last, in original order.
			expect(result.details?.truncatedByChars).toBe(true);
			const messages = result.details?.diagnostics.map(
				(row: any) => row.message,
			);
			const auxShown = messages.filter((m: string) =>
				m.startsWith("aux warning"),
			);
			// Explicit expected rows, pinned from the fixture alone: 33 is
			// a literal count, computed from the fixed 459-char row
			// length and the 16,000-char budget above (one more row,
			// 460 chars with its newline, cannot fit; 33 rows leave
			// ~296 chars slack, more than any host tmpdir swing in the
			// single Directory header line). The expected list is
			// built from that literal and the fixture's own message
			// template — never from the rendered output's length — so
			// an under-cap cut, an over-cap cut, or a reordering each
			// redden this assertion.
			const EXPECTED_AUX_SHOWN = 33;
			const expectedAuxShown = Array.from(
				{ length: EXPECTED_AUX_SHOWN },
				(_, index) => `aux warning ${index}`.padEnd(430, "-"),
			);
			expect(auxShown).toEqual(expectedAuxShown);
			expect(auxShown.length).toBe(33);
			expect(auxShown[0]).toBe("aux warning 0".padEnd(430, "-"));
			expect(auxShown[32]).toBe("aux warning 32".padEnd(430, "-"));
			expect(result.details?.diagnostics.length).toBe(36);
			expect(messages.slice(-3)).toEqual([
				"marksman primary error",
				"marksman primary warning",
				"ast-grep aux error",
			]);
			expect(messages).not.toContain("aux warning 199".padEnd(430, "-"));
		} finally {
			removeTempDirSync(tmpDir);
		}
	});
	it("#6680 default summary: 196 auxiliary hints and a non-blocking auxiliary error fit one summary", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6680-sum-"));
		const file = path.join(tmpDir, "a.ts");
		fs.writeFileSync(file, "export const a = 1;\n");
		const hints = Array.from({ length: 196 }, (_, index) =>
			diag(4, `hint ${index}`, "ast-grep", "hint-rule"),
		);
		(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
			diags: [
				...hints,
				diag(1, "opengrep auto error", "opengrep", "jwt-none-alg"),
			],
			confirmation: "confirmed",
		});
		try {
			const result = await runTool(
				{ path: file, auxiliary: "summary" },
				tmpDir,
			);
			const text = String(result.content?.[0]?.text ?? "");
			expect(text.length).toBeLessThanOrEqual(16_000);
			expect(text).toContain("Auxiliary summary (197 remaining");
			expect(text).toContain("ast-grep:hint-rule [hint] ×196");
			expect(text).not.toContain("(1 file");
			expect(text).toContain("opengrep:jwt-none-alg [error] ×1");
			expect(text).not.toContain("hint 0");
			expect(result.details?.auxiliaryMode).toBe("summary");
			expect(result.details?.auxiliaryShownCount).toBe(0);
			expect(result.details?.auxiliaryOmittedCount).toBe(197);
			expect(result.details?.auxiliaryDiagnosticsCount).toBe(197);
			expect(result.details?.auxiliarySummary).toHaveLength(2);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("#6680 promotion: a blocking-profile auxiliary error renders inline, a non-blocking one summarizes", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6680-pro-"));
		const file = path.join(tmpDir, "a.ts");
		fs.writeFileSync(file, "export const a = 1;\n");
		(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
			diags: [
				diag(1, "ast-grep blocking error", "ast-grep", "err-rule"),
				diag(1, "opengrep auto error", "opengrep", "jwt-none-alg"),
			],
			confirmation: "confirmed",
		});
		try {
			const result = await runTool(
				{ path: file, auxiliary: "summary" },
				tmpDir,
			);
			const text = String(result.content?.[0]?.text ?? "");
			expect(text).toContain("Auxiliary findings (1):");
			expect(text).toContain("ast-grep blocking error");
			expect(text).not.toContain("opengrep auto error\n");
			expect(text).toContain("opengrep:jwt-none-alg [error] ×1");
			expect(result.details?.auxiliaryShownCount).toBe(1);
			expect(result.details?.auxiliaryOmittedCount).toBe(1);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("#6680 auxiliary=none omits auxiliaries with a counted disclosure, never a clean read", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6680-none-"));
		const file = path.join(tmpDir, "a.ts");
		fs.writeFileSync(file, "export const a = 1;\n");
		(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
			diags: [diag(2, "aux warning", "ast-grep", "w-rule")],
			confirmation: "confirmed",
		});
		try {
			const result = await runTool({ path: file, auxiliary: "none" }, tmpDir);
			const text = String(result.content?.[0]?.text ?? "");
			expect(text).toContain(
				'Auxiliary findings omitted (auxiliary="none"): 1 finding',
			);
			expect(text).not.toContain("aux warning");
			expect(result.details?.auxiliaryOmittedCount).toBe(1);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("#6680 rule filters: tool:rule, bare rule, tool:*, exclude wins, and includeRules auto-promotion", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6680-filt-"));
		const file = path.join(tmpDir, "a.ts");
		fs.writeFileSync(file, "export const a = 1;\n");
		const rows = () => [
			diag(2, "nested ternary", "ast-grep", "nested-ternary"),
			diag(2, "other ast", "ast-grep", "other-rule"),
			diag(2, "typo row", "typos"),
			diag(1, "primary error", "typescript", 2345),
		];
		(mocked.service as any).touchFile = vi
			.fn()
			.mockResolvedValue({ diags: rows(), confirmation: "confirmed" });
		try {
			// Bare-rule include auto-promotes to full: the matching row is inline.
			const bare = await runTool(
				{ path: file, includeRules: ["nested-ternary"] },
				tmpDir,
			);
			const bareText = String(bare.content?.[0]?.text ?? "");
			expect(bareText).toContain("nested ternary");
			expect(bareText).not.toContain("other ast");
			expect(bare.details?.auxiliaryMode).toBe("full");
			// The primary verdict line reads the pre-rule-filter population: the
			// filtered-out primary error still counts there.
			expect(bareText).toContain("Primary LSP (typescript): 1 diagnostic.");
			expect(bare.details?.ruleFilteredOutCount).toBe(3);

			// tool:* wildcard with exclude winning over include.
			const wild = await runTool(
				{
					path: file,
					auxiliary: "full",
					includeRules: ["ast-grep:*", "typescript:2345"],
					excludeRules: ["other-rule"],
				},
				tmpDir,
			);
			const wildText = String(wild.content?.[0]?.text ?? "");
			expect(wildText).toContain("nested ternary");
			expect(wildText).toContain("primary error");
			expect(wildText).not.toContain("other ast");
			expect(wildText).not.toContain("typo row");

			// Explicit auxiliary="summary" overrides includeRules auto-promotion:
			// the matching auxiliary row is summarized, not inline.
			const forced = await runTool(
				{ path: file, auxiliary: "summary", includeRules: ["nested-ternary"] },
				tmpDir,
			);
			const forcedText = String(forced.content?.[0]?.text ?? "");
			expect(forced.details?.auxiliaryMode).toBe("summary");
			expect(forcedText).toContain("ast-grep:nested-ternary [warning] ×1");
			expect(forcedText).not.toContain("nested ternary\n");
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("#6680 all-filtered results disclose the exclusion instead of reading clean, and the widget still reconciles unfiltered rows", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6680-allf-"));
		const file = path.join(tmpDir, "a.ts");
		fs.writeFileSync(file, "export const a = 1;\n");
		(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
			diags: [diag(2, "aux warning", "ast-grep", "w-rule")],
			confirmation: "confirmed",
		});
		try {
			const result = await runTool(
				{ path: file, excludeRules: ["ast-grep:*"] },
				tmpDir,
			);
			const text = String(result.content?.[0]?.text ?? "");
			expect(text).toContain(
				"No diagnostics matched the active rule filters (1 finding excluded by includeRules/excludeRules)",
			);
			expect(result.details?.ruleFilteredOutCount).toBe(1);
			expect(result.details?.diagnostics).toHaveLength(0);
			// Widget isolation: the reconcile still received the unfiltered row.
			const reconciledRows =
				reconcileScanDiagnosticsMock.mock.calls[0]?.[1] ?? [];
			expect(reconciledRows).toHaveLength(1);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("A partial rule exclusion is disclosed beside the survivors on the single-file surface", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6691-part-"));
		const file = path.join(tmpDir, "a.ts");
		fs.writeFileSync(file, "export const a = 1;\n");
		(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
			diags: [
				diag(1, "primary error", "typescript", 2345),
				diag(2, "aux warning", "ast-grep", "w-rule"),
			],
			confirmation: "confirmed",
		});
		try {
			const result = await runTool(
				{ path: file, excludeRules: ["ast-grep:*"] },
				tmpDir,
			);
			const text = String(result.content?.[0]?.text ?? "");
			expect(text).toContain("primary error");
			expect(text).toContain("1 finding excluded by the active rule filters");
			expect(text).not.toContain(
				"No diagnostics matched the active rule filters",
			);
			expect(result.details?.ruleFilteredOutCount).toBe(1);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("Per-file error rows ride inside the char budget with a counted omission", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6691-ferr-"));
		try {
			const paths = Array.from({ length: 100 }, (_, i) =>
				path.join(tmpDir, `missing-${"x".repeat(160)}-${i}.ts`),
			);
			const result = await runTool({ paths }, tmpDir);
			const text = String(result.content?.[0]?.text ?? "");
			expect(text).toContain("File errors:");
			expect(text.length).toBeLessThanOrEqual(16_000);
			expect(text).toMatch(/file error\(s\) not shown/);
			expect(result.details?.truncatedByChars).toBe(true);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	// The "File errors:" heading is reserved, so it
	// renders even when the char budget pops every file-error row (the
	// primary block alone overflows here, emptying the lowest block).
	it("The File errors heading renders when every file-error row is char-omitted", async () => {
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-6691-ferr2-"),
		);
		try {
			const longMessage = "primary blowup " + "m".repeat(800);
			const primaryPaths = Array.from({ length: 25 }, (_, i) => {
				const file = path.join(tmpDir, `p${i}.ts`);
				fs.writeFileSync(file, `export const p${i} = ${i};\n`);
				return file;
			});
			(mocked.service as any).touchFile = vi.fn(async () => ({
				diags: [diag(1, longMessage, "typescript", 2345)],
				confirmation: "confirmed",
			}));
			const missingPaths = Array.from({ length: 5 }, (_, i) =>
				path.join(tmpDir, `missing-err-${i}.ts`),
			);
			const result = await runTool(
				{ paths: [...primaryPaths, ...missingPaths] },
				tmpDir,
			);
			const text = String(result.content?.[0]?.text ?? "");
			expect(text).not.toContain("missing-err-");
			expect(text).toContain("file error(s) not shown");
			expect(text).toContain("File errors:");
			expect(text.length).toBeLessThanOrEqual(16_000);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	// With surviving file-error rows the "File errors:" heading must
	// sit immediately before its rows, not after every block as a
	// reserved after-line.
	it("The File errors heading renders before its surviving rows", async () => {
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-6691-ferr-order-"),
		);
		try {
			const good = path.join(tmpDir, "good.ts");
			fs.writeFileSync(good, "export const good = 1;\n");
			(mocked.service as any).touchFile = vi.fn(async () => ({
				diags: [diag(1, "primary error", "typescript", 2345)],
				confirmation: "confirmed",
			}));
			const missing = Array.from({ length: 2 }, (_, i) =>
				path.join(tmpDir, `missing-heading-${i}.ts`),
			);
			const result = await runTool({ paths: [good, ...missing] }, tmpDir);
			const text = String(result.content?.[0]?.text ?? "");
			expect(text).toContain("primary error");
			const headingIndex = text.indexOf("File errors:");
			const firstRowIndex = text.indexOf("missing-heading-");
			expect(headingIndex).toBeGreaterThanOrEqual(0);
			expect(firstRowIndex).toBeGreaterThanOrEqual(0);
			expect(headingIndex).toBeLessThan(firstRowIndex);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("#6680 ruleOffset pages the summary and an out-of-range offset says so with no nextRuleOffset", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6680-page-"));
		const file = path.join(tmpDir, "a.ts");
		fs.writeFileSync(file, "export const a = 1;\n");
		const rows = Array.from({ length: 10 }, (_, index) =>
			diag(4, `hint ${index}`, "ast-grep", `rule-${index}`),
		);
		(mocked.service as any).touchFile = vi
			.fn()
			.mockResolvedValue({ diags: rows, confirmation: "confirmed" });
		try {
			const page = await runTool(
				{ path: file, auxiliary: "summary", ruleOffset: 8 },
				tmpDir,
			);
			const pageText = String(page.content?.[0]?.text ?? "");
			expect(pageText).toContain("ast-grep:rule-8 [hint] ×1");
			expect(pageText).toContain("ast-grep:rule-9 [hint] ×1");
			expect(pageText).not.toContain("nextRuleOffset=");
			expect(page.details?.nextRuleOffset).toBeUndefined();

			const out = await runTool(
				{ path: file, auxiliary: "summary", ruleOffset: 99 },
				tmpDir,
			);
			const outText = String(out.content?.[0]?.text ?? "");
			expect(outText).toContain(
				"ruleOffset=99 exceeds 10 auxiliary rule types",
			);
			expect(outText).not.toContain("nextRuleOffset=");
			expect(out.details?.nextRuleOffset).toBeUndefined();
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	// Recurrence: a page past the last rule type printed only "confirmed clean"
	// beside an auxiliary error it never counted.
	it("#6680 a page past the last rule type still counts the auxiliary error", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6680-past-"));
		const file = path.join(tmpDir, "a.ts");
		fs.writeFileSync(file, "export const a = 1;\n");
		(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
			diags: [diag(1, "misspelled", "typos", "t1")],
			confirmation: "confirmed",
		});
		try {
			const result = await runTool(
				{ path: file, auxiliary: "summary", ruleOffset: 5 },
				tmpDir,
			);
			const text = String(result.content?.[0]?.text ?? "");
			expect(text).toContain("ruleOffset=5 exceeds 1 auxiliary rule types");
			expect(text).toContain("1 remaining \u2014 1 error across 1 file");
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("#6680 char budget cuts a long summary at a line boundary and names nextRuleOffset", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6680-csum-"));
		const file = path.join(tmpDir, "a.ts");
		fs.writeFileSync(file, "export const a = 1;\n");
		const rows = Array.from({ length: 400 }, (_, index) =>
			diag(4, `hint ${index}`, "ast-grep", `a-very-long-rule-name-${index}`),
		);
		(mocked.service as any).touchFile = vi
			.fn()
			.mockResolvedValue({ diags: rows, confirmation: "confirmed" });
		try {
			const result = await runTool(
				{ path: file, auxiliary: "summary" },
				tmpDir,
			);
			const text = String(result.content?.[0]?.text ?? "");
			expect(text.length).toBeLessThanOrEqual(16_000);
			expect(result.details?.truncatedByChars).toBe(true);
			expect(result.details?.outputCharCap).toBe(16_000);
			const next = result.details?.nextRuleOffset;
			expect(typeof next).toBe("number");
			expect(text).toContain(`nextRuleOffset=${next}`);
			expect(text).not.toContain("and 1 more");
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("#6680 char budget cuts primary-only overflow and reports omittedErrors in text and details", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6680-cpri-"));
		const file = path.join(tmpDir, "a.ts");
		fs.writeFileSync(file, "export const a = 1;\n");
		const pad = "x".repeat(400);
		const rows = Array.from({ length: 80 }, (_, index) =>
			diag(1, `primary error ${index} ${pad}`, "typescript"),
		);
		(mocked.service as any).touchFile = vi
			.fn()
			.mockResolvedValue({ diags: rows, confirmation: "confirmed" });
		try {
			const result = await runTool({ path: file }, tmpDir);
			const text = String(result.content?.[0]?.text ?? "");
			expect(text.length).toBeLessThanOrEqual(16_000);
			expect(result.details?.truncatedByChars).toBe(true);
			expect(result.details?.outputCharCap).toBe(16_000);
			expect(result.details?.omittedErrors).toBeGreaterThan(0);
			if (result.details?.truncatedByChars) {
				expect(text).toContain(
					`omittedErrors=${result.details?.omittedErrors}`,
				);
			}
			expect(result.details?.diagnostics.length).toBeLessThan(80);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("#6680 invalid auxiliary params fail closed", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6680-inv-"));
		const file = path.join(tmpDir, "a.ts");
		fs.writeFileSync(file, "export const a = 1;\n");
		try {
			for (const params of [
				{ path: file, auxiliary: "brief" },
				{ path: file, ruleOffset: -1 },
				{ path: file, ruleOffset: 1.5 },
				{ path: file, includeRules: "ast-grep:x" },
				{ path: file, excludeRules: ["*:"] },
			]) {
				const result = await runTool(params, tmpDir);
				expect(result.isError, JSON.stringify(params)).toBe(true);
			}
			const badMode = await runTool({ path: file, auxiliary: "brief" }, tmpDir);
			expect(String(badMode.content?.[0]?.text ?? "")).toContain(
				"summary, full, none",
			);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});
	it("#6680 batch summary counts every auxiliary row, not the row-capped subset", async () => {
		const auxHints = Array.from({ length: 200 }, (_, index) =>
			diag(4, `aux hint ${index}`, "ast-grep", "hint-rule"),
		);
		const [tmpDir, first, second] = seedPair(auxHints, [primaryError()]);
		try {
			const result = await runTool(
				{ paths: [first, second], auxiliary: "summary" },
				tmpDir,
			);
			const text = String(result.content?.[0]?.text ?? "");
			expect(text).toContain("primary error in later file");
			expect(text).toContain("ast-grep:hint-rule [hint] ×200");
			expect(text).not.toContain("(1 file");
			expect(result.details?.auxiliarySummary).toMatchObject([
				{ key: "ast-grep:hint-rule", count: 200 },
			]);
			expect(result.details?.auxiliaryDiagnosticsCount).toBe(200);
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("#6680 summary file count rides only on first-page multi-file rows", async () => {
		const firstRows = [
			diag(4, "hint a1", "ast-grep", "hint-rule"),
			diag(4, "hint a2", "ast-grep", "other-rule"),
		];
		const secondRows = [
			diag(4, "hint b1", "ast-grep", "hint-rule"),
			diag(4, "hint b2", "ast-grep", "other-rule"),
		];
		const [tmpDir, first, second] = seedPair(firstRows, secondRows);
		try {
			const page1 = await runTool(
				{ paths: [first, second], auxiliary: "summary" },
				tmpDir,
			);
			const text1 = String(page1.content?.[0]?.text ?? "");
			// Both rules span 2 files and sit in the top 8 of page one.
			expect(text1).toContain("ast-grep:hint-rule [hint] \u00d72 (2 files)");
			expect(text1).toContain("ast-grep:other-rule [hint] \u00d72 (2 files)");
			const page2 = await runTool(
				{ paths: [first, second], auxiliary: "summary", ruleOffset: 1 },
				tmpDir,
			);
			const text2 = String(page2.content?.[0]?.text ?? "");
			// A later page carries no file count at all.
			expect(text2).toContain("ast-grep:other-rule [hint] \u00d72");
			expect(text2).not.toContain("(2 files)");
			expect(text2).not.toContain("ast-grep:hint-rule");
		} finally {
			removeTempDirSync(tmpDir);
		}
	});
});

describe("lsp_diagnostics auxiliary-only unconfirmed reason (#5943)", () => {
	beforeEach(resetServiceDouble);

	it("batch mode names the unconfirmed auxiliary server instead of blaming a silent primary", async () => {
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-aux-reason-"),
		);
		const file = path.join(tmpDir, "clean.ts");
		fs.writeFileSync(file, "export const ok = 1;\n");
		(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
			diags: [],
			inconclusive: false,
			confirmation: "partial",
			unconfirmedServerIds: ["ast-grep"],
			diagnosticsUnsupportedServerIds: [],
		});
		try {
			const result = (await createLspDiagnosticsTool().execute(
				"diag-aux-only-batch",
				{ paths: [file], severity: "all" },
				new AbortController().signal,
				null,
				{ cwd: tmpDir },
			)) as any;
			const text = String(result.content[0]?.text);
			// Verdict stays unconfirmed/inconclusive (no retirement change).
			expect(result.details?.outcomeCounts?.inconclusive).toBe(1);
			expect(result.details?.outcomeCounts?.clean).toBe(0);
			// Reason names the auxiliary server, not a silent primary.
			expect(text).toContain("ast-grep");
			expect(text).toContain("primary confirmed clean");
			expect(text).not.toContain("from a server that cannot confirm clean");
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	it("directory mode names the unconfirmed auxiliary server instead of blaming a silent primary", async () => {
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-aux-dir-"),
		);
		const file = path.join(tmpDir, "clean.ts");
		fs.writeFileSync(file, "export const ok = 1;\n");
		(mocked.service as any).touchFile = vi.fn().mockResolvedValue({
			diags: [],
			inconclusive: false,
			confirmation: "partial",
			unconfirmedServerIds: ["typos"],
			diagnosticsUnsupportedServerIds: [],
		});
		try {
			const result = (await createLspDiagnosticsTool().execute(
				"diag-aux-only-dir",
				{ path: tmpDir, severity: "all" },
				new AbortController().signal,
				null,
				{ cwd: tmpDir },
			)) as any;
			const text = String(result.content[0]?.text);
			expect(text).toContain("typos");
			expect(text).toContain("primary confirmed clean");
			expect(text).not.toContain("from a server that cannot confirm clean");
		} finally {
			removeTempDirSync(tmpDir);
		}
	});

	// #5943 CR2 (CodeRabbit PRRT_kwDORt8rec7BnsjL): a batch can mix the two
	// unconfirmed reasons — one file whose primary's root fell back and one
	// whose primary confirmed clean but an auxiliary did not. The clause must
	// name BOTH, not let whichever branch runs first swallow the other.
	it("mixed batch names both the unconfirmed auxiliary server and the root-fallback file", async () => {
		const tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-aux-mixed-"),
		);
		const auxFile = path.join(tmpDir, "clean.ts");
		fs.writeFileSync(auxFile, "export const ok = 1;\n");
		const fallbackFile = path.join(tmpDir, "orphan.rs");
		fs.writeFileSync(fallbackFile, "let x = 1\n");
		// A server that needs a project and finds no marker: `root` answers
		// undefined, so `resolveLspServerCwd` records the root fallback
		// (`requiresProjectRoot` is what demotes the file, #3750).
		const fallbackServer = {
			id: "rust",
			name: "rust-analyzer",
			role: "language",
			requiresProjectRoot: true,
			extensions: [".rs"],
			root: async () => undefined,
			rootMarkers: ["Cargo.toml"],
		} as unknown as LSPServerInfo;
		const typescriptServer = {
			id: "typescript",
			name: "TypeScript Language Server",
			role: "language",
			extensions: [".ts", ".tsx"],
			root: async () => undefined,
			rootMarkers: ["tsconfig.json", "package.json"],
		} as unknown as LSPServerInfo;
		_setServersForFileForTests((filePath: string) =>
			filePath.endsWith(".rs") ? [fallbackServer] : [typescriptServer],
		);
		(mocked.service as any).touchFile = vi.fn(async (filePath: string) => {
			if (filePath === toPosix(auxFile)) {
				return {
					diags: [],
					inconclusive: false,
					confirmation: "partial",
					unconfirmedServerIds: ["ast-grep"],
					diagnosticsUnsupportedServerIds: [],
				};
			}
			return {
				diags: [],
				inconclusive: false,
				confirmation: "confirmed",
				unconfirmedServerIds: [],
				diagnosticsUnsupportedServerIds: [],
			};
		});
		try {
			const result = (await createLspDiagnosticsTool().execute(
				"diag-aux-mixed-batch",
				{ paths: [auxFile, fallbackFile], severity: "all" },
				new AbortController().signal,
				null,
				{ cwd: tmpDir },
			)) as any;
			const text = String(result.content[0]?.text);
			expect(result.details?.outcomeCounts?.inconclusive).toBe(2);
			// Both reasons named: the auxiliary server and the root-fallback
			// clause (#3750's wording is per server, not per file).
			expect(text).toContain("auxiliary server ast-grep");
			expect(text).toContain("no project root found");
		} finally {
			_setServersForFileForTests(undefined);
			removeTempDirSync(tmpDir);
		}
	});
});

// Recurrence (#6034, from PR #6027 round 3, and its round-2 review): a
// timed-out primary, or a custom primary that has not published, beside an
// auxiliary row reconciled that view into the footer ("non-empty counts as
// confirmed", #570) and retired the blocker the read could not speak for.
// The first fix skipped the write and so left a second language server that
// DID answer unable to update the footer, while the old rule still let a
// primary-tagged row replace the rows of a server that had not answered. The
// rule now: a read that did not prove the file only ADDS its rows (the sixth
// argument, `incomplete`, is true), whoever tagged them, and never retires a
// blocker; the store tests of the added rows are in
// widget-incomplete-scan-6034.test.ts and the real-stack file.
describe("lsp_diagnostics rows beside an unproven primary (#6034)", () => {
	beforeEach(resetServiceDouble);

	const row = (message: string, serverId?: string) => ({
		severity: 2,
		message,
		range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
		source: serverId ?? "unknown",
		...(serverId !== undefined && { serverId }),
	});
	// The real service tags each row with the server that published it.
	const auxRow = row("aux finding", "ast-grep");
	const primaryRow = row("primary finding", "typescript");

	type Touch = Record<string, unknown>;
	async function run(
		touch: Touch,
		{
			name = "probe.ts",
			mode = "path",
		}: { name?: string; mode?: "path" | "paths" | "directory" } = {},
	) {
		(mocked.service as any).touchFile = vi.fn().mockResolvedValue(touch);
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6034-"));
		const file = path.join(tmpDir, name);
		fs.writeFileSync(file, "export const value = 1;\n");
		try {
			const result = (await createLspDiagnosticsTool(() => 1).execute(
				"diag-6034",
				{
					severity: "all",
					// #6680: footer-write cases assert the inline auxiliary row.
					auxiliary: "full",
					...(mode === "paths" && { paths: [file] }),
					...(mode === "path" && { path: file }),
					...(mode === "directory" && { path: tmpDir }),
				},
				new AbortController().signal,
				null,
				{ cwd: tmpDir },
			)) as any;
			return {
				text: String(result.content[0]?.text),
				details: result.details,
			};
		} finally {
			removeTempDirSync(tmpDir);
		}
	}

	const timedOut = (...diags: object[]): Touch => ({
		diags,
		inconclusive: true,
	});
	const unpublished = (...diags: object[]): Touch => ({
		diags,
		confirmation: "confirmed",
		// #6083: the producer's own verdict now carries the shared answer.
		primaryAnswered: false,
		diagnosticsUnsupportedServerIds: ["typescript"],
	});
	// #6083: the same verdict with no ids beside it (the warm-attach shape,
	// where ids never cross the socket) must still read unproven.
	const unpublishedByVerdict = (...diags: object[]): Touch => ({
		diags,
		confirmation: "confirmed",
		primaryAnswered: false,
	});
	const stillLoading = (...diags: object[]): Touch => ({
		diags,
		inconclusive: true,
		inconclusiveReason: "server-loading",
	});

	const unprovenReads: Array<[string, (...diags: object[]) => Touch, string]> =
		[
			["a timed-out primary", timedOut, "Primary LSP: check timed out"],
			[
				"a custom primary that has not published",
				unpublished,
				"a custom server with no pull provider has not published",
			],
			[
				"a primary still loading its workspace",
				stillLoading,
				"server still loading the workspace",
			],
			[
				"a primary the touch verdict says did not answer",
				unpublishedByVerdict,
				"a custom server with no pull provider has not published",
			],
		];

	// What each footer write was asked to do: add (the sixth argument,
	// `incomplete`) or replace (the confirmed answer).
	const footerWrites = () =>
		reconcileScanDiagnosticsMock.mock.calls.map((call) =>
			call[2] === true && call[5] === true ? "adds" : "replaces",
		);

	for (const [label, touch, primaryLine] of unprovenReads) {
		for (const mode of ["path", "paths", "directory"] as const) {
			it(
				label +
					" beside an auxiliary row only adds it to the footer (" +
					mode +
					")",
				async () => {
					const result = await run(touch(auxRow), { mode });
					expect(result.text).toContain("aux finding");
					if (mode === "path") expect(result.text).toContain(primaryLine);
					expect(footerWrites()).toEqual(["adds"]);
				},
			);
		}

		// The #570 exception, narrowed: a row the primary itself published is
		// still delivered to the footer, but added, not replacing the rows of a
		// server that has not answered (the F1 shape).
		it(
			label + " that published a finding adds it, replacing nothing (#570)",
			async () => {
				const result = await run(touch(primaryRow, auxRow));
				expect(result.text).toContain("primary finding");
				expect(footerWrites()).toEqual(["adds"]);
			},
		);

		// An untagged row is no different: it is added, never a replacement.
		it(
			label + " beside an untagged row only adds it to the footer",
			async () => {
				const result = await run(touch(row("untagged finding")));
				expect(result.text).toContain("untagged finding");
				expect(footerWrites()).toEqual(["adds"]);
			},
		);

		// Nothing to add writes nothing: an empty unproven read must not touch
		// the footer (#533), and must not create a record.
		it(label + " with no rows writes nothing", async () => {
			await run(touch());
			expect(reconcileScanDiagnosticsMock).not.toHaveBeenCalled();
		});

		// A stale view is not added either (#1095).
		it(
			label + " whose content binding mismatches disk adds nothing",
			async () => {
				await run({
					...touch(primaryRow),
					binding: { contentHash: "stale", boundToCurrentDisk: false },
				});
				expect(reconcileScanDiagnosticsMock).not.toHaveBeenCalled();
			},
		);
	}

	// A file kind no primary server handles: its auxiliaries are the only
	// check it has. One that answered completely replaces as before; one that
	// timed out is incomplete like any other.
	it("a file no primary handles keeps replacing from a complete read and only adds from an unproven one", async () => {
		const complete = await run(
			{ diags: [auxRow], confirmation: "confirmed" },
			{ name: "notes.unserved" },
		);
		expect(complete.text).toContain("aux finding");
		expect(footerWrites()).toEqual(["replaces"]);
		for (const [, touch] of unprovenReads) {
			reconcileScanDiagnosticsMock.mockClear();
			const result = await run(touch(auxRow), { name: "notes.unserved" });
			expect(result.text).toContain("aux finding");
			expect(footerWrites()).toEqual(["adds"]);
		}
	});

	// The batch and the directory scan name the missing answer beside the
	// rows, as they do for an unanswered read (#5258 G1).
	it("a batch counts a timed-out primary beside an auxiliary row as not confirmed", async () => {
		const result = await run(timedOut(auxRow), { mode: "paths" });
		expect(result.details?.outcomeCounts).toMatchObject({ inconclusive: 1 });
		expect(result.details?.timedOutFiles).toBe(1);
	});

	it("a directory scan counts a timed-out primary beside an auxiliary row", async () => {
		const result = await run(timedOut(auxRow), { mode: "directory" });
		expect(result.details?.unconfirmedFiles).toBe(1);
		expect(result.details?.timedOutFiles).toBe(1);
	});

	// One flag answers both readers: a timed-out read is not the file's view
	// whoever tagged its rows, so the tally counts the primary's own finding too.
	it("a directory scan counts a timed-out primary's own finding as not confirmed", async () => {
		const result = await run(timedOut(primaryRow), { mode: "directory" });
		expect(result.details?.unconfirmedFiles).toBe(1);
		expect(result.details?.timedOutFiles).toBe(1);
	});

	// The two reads that speak for nothing, whoever tagged the rows (the
	// pre-#6034 rule, kept as one term of the same predicate): a primary row
	// on a read no confirmation answered, or on one whose primary never
	// started, is the last known answer, not this content's.
	it("a primary-tagged row on a read nothing answered writes no footer row", async () => {
		const result = await run({ diags: [primaryRow] });
		expect(result.text).toContain("primary finding");
		expect(reconcileScanDiagnosticsMock).not.toHaveBeenCalled();
	});

	// The unavailable primary keeps its own line; the unconfirmed tally does
	// not count the same file a second time (#4322, kept by #6034's tally).
	it("an unavailable primary beside an auxiliary row is named once, not tallied again", async () => {
		for (const mode of ["paths", "directory"] as const) {
			const result = await run(
				{
					diags: [auxRow],
					inconclusive: true,
					inconclusiveReason: "primary-unavailable",
					inconclusiveServerIds: ["typescript"],
				},
				{ mode },
			);
			expect(result.text).toContain(
				"1 file with auxiliary or fallback findings only",
			);
			expect(result.text).not.toContain("unconfirmed:");
		}
	});

	it("a primary that answered stays proven when only an auxiliary is in diagnosticsUnsupportedServerIds", async () => {
		const result = await run({
			diags: [primaryRow],
			confirmation: "confirmed",
			primaryAnswered: true,
			diagnosticsUnsupportedServerIds: ["ast-grep"],
		});
		expect(result.text).toContain("primary finding");
		expect(result.text).not.toContain("has not published diagnostics yet");
		expect(result.text).not.toContain("unconfirmed");
		expect(result.details?.unconfirmed).toBe(false);
	});

	it("a primary-tagged row on a read whose primary is unavailable writes no footer row", async () => {
		const result = await run({
			diags: [primaryRow],
			inconclusive: true,
			inconclusiveReason: "primary-unavailable",
			inconclusiveServerIds: ["typescript"],
		});
		expect(result.text).toContain("primary finding");
		expect(result.text).toContain("not available");
		expect(reconcileScanDiagnosticsMock).not.toHaveBeenCalled();
	});
});
