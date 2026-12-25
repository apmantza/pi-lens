// flake-shape: real-process-spawn — the defect is what a real client records from a real publish stream: a silent-on-clean server publishes a finding once and then stays silent while it stands, which only a JSON-RPC child can show; lsp-spawn-heavy serializes it.
/**
 * #6055: a silent-on-clean server's silence reads clean while the error it
 * reported is still in the file.
 *
 * marksman and lua-language-server publish only when a document's diagnostic
 * set CHANGES (measured, 9 servers). An edit that keeps the error is silent, so
 * silence means "unchanged", never "clean" by itself. The fake server here runs
 * that policy (`FAKE_LSP_PUBLISH_ON_CHANGE=changes`: one finding while the text
 * holds `ERROR`, published only on a change of the set), at the process
 * boundary, under the real server ids whose strategies carry `silentOnClean`.
 *
 * Recurrences:
 * - F1, per-edit path: the #5306 exclusion kept a silent primary's expired wait
 *   out of `expiredWaitServerIds`, so when an auxiliary's budget was larger the
 *   lapse was never seen and the edit read `✓ Lua clean` with the error kept.
 * - F2, tool path: the #799 primary gate and the #814 all gate never asked
 *   whether the client still held an unwithdrawn finding, so `lsp_diagnostics`
 *   read `clean=1` on a Markdown file still holding `[[nope]]`.
 * - Cold client: both gates read the silence of a client the touch itself
 *   started as clean, though its answer may be queued behind `initialize`.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vitest";

const { getServersForFileWithConfig } = vi.hoisted(() => ({
	getServersForFileWithConfig: vi.fn(),
}));

import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import { _setServersForFileForTests } from "../../../clients/lsp/config.js";
import { LSPService } from "../../../clients/lsp/index.js";
import { getRecentLoggedPhases } from "../../../clients/latency-logger.js";
import { createLspDiagnosticsTool } from "../../../tools/lsp-diagnostics.js";
import { installLspService } from "../../support/lsp-service-seam.js";
import { spawnFakeLspServer } from "../../support/fake-lsp-server.js";
import { removeTempDirSync } from "../test-utils.js";
import { REAL_CHILD_SPEED, startFastClock } from "../../support/fast-clock.js";

let stopFastClock: () => void;
beforeEach(() => {
	stopFastClock = startFastClock(REAL_CHILD_SPEED);
	onTestFinished(stopFastClock);
});

const CLEAN = "# A\n\nSee b.\n";
const DIRTY = "# A\n\nERROR [[nope]]\n";

/**
 * #6061 r2 F3: each refused silence confirm, by `<server>:<check>`, with the
 * ledger's count for it. One entry per server and check, however many touches.
 */
function silenceRefusals(): Record<string, number> {
	const group = getDegradationSummary().find(
		(candidate) => candidate.kind === "lsp-silence-refused",
	);
	return Object.fromEntries(
		(group?.latestReasons ?? []).map((entry) => [
			entry.subject,
			Number(/\(count: (\d+)\)$/.exec(entry.reason)?.[1]),
		]),
	);
}

describe("silence reads clean only when the client holds no unwithdrawn finding (#6055)", () => {
	let tmp: string;
	let service: LSPService;

	beforeEach(() => {
		_setServersForFileForTests(getServersForFileWithConfig);
		tmp = fs.realpathSync(
			fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-silence-6055-")),
		);
		service = installLspService(new LSPService());
		resetDegradationLedger();
	});
	afterEach(async () => {
		_setServersForFileForTests(undefined);
		await service.shutdown();
		removeTempDirSync(tmp);
	});

	/**
	 * `primary` is a silent-on-clean id (`marksman`: 1500 ms budget). With
	 * `auxiliary`, a scanner that answers every scan at once beside it; `zizmor`
	 * budgets 2000 ms, above the primary's, which is the F1 shape.
	 */
	function register(
		ext: string,
		withAuxiliary: boolean,
		primaryLaunch: "default" | "override" = "default",
		primaryEnv: Record<string, string> = {},
	): string {
		const filePath = path.join(tmp, `a${ext}`);
		const fake = (id: string, policy: string, role?: "auxiliary") => ({
			id,
			name: id,
			extensions: [ext],
			idleEviction: "resident",
			...(role !== undefined && { role }),
			root: async () => tmp,
			spawn: async () => ({
				process: await spawnFakeLspServer({
					cwd: tmp,
					env: {
						...process.env,
						FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
						FAKE_LSP_PUBLISH_ON_CHANGE: policy,
						...(id === "marksman" && primaryEnv),
					},
				}),
				source: "test",
				...(id === "marksman" && { launchVariant: primaryLaunch }),
			}),
		});
		const servers = [
			fake("marksman", "changes"),
			...(withAuxiliary ? [fake("zizmor", "every", "auxiliary")] : []),
		];
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(ext) ? servers : [],
		);
		return filePath;
	}

	const perEdit = {
		diagnostics: "document",
		collectDiagnostics: true,
		clientScope: "with-auxiliary",
		auxiliaryServerIds: ["zizmor"],
		source: "dispatch-lsp-runner",
	} as const;

	it("an edit that keeps the error stays unconfirmed when the auxiliary's budget is larger, and a clean edit still confirms", async () => {
		const filePath = register(".fkr", true);
		fs.writeFileSync(filePath, CLEAN);
		await service.touchFile(filePath, CLEAN, perEdit);
		const dirty = await service.touchFile(filePath, DIRTY, perEdit);
		expect(dirty?.diags.map((d) => d.code)).toEqual(["E6055"]);
		const same = await service.touchFile(
			filePath,
			`${DIRTY}more text\n`,
			perEdit,
		);
		expect(same?.inconclusive).toBe(true);
		expect(same?.inconclusiveServerIds).toEqual(["marksman"]);
		expect(same?.confirmation).toBeUndefined();
		await service.touchFile(filePath, `${DIRTY}still more\n`, perEdit);
		// #6061 r2 F3: each refusal names the check that refused it, once per
		// server and check, counted: the cold first edit (`held`) and the two
		// edits that kept the error (`unwithdrawn`).
		expect(silenceRefusals()).toEqual({
			"marksman:held": 1,
			"marksman:unwithdrawn": 2,
		});
		// The fix publishes the empty set: an answer, not silence.
		const fixed = await service.touchFile(filePath, CLEAN, perEdit);
		expect(fixed?.inconclusive).toBeUndefined();
		expect(fixed?.diags).toEqual([]);
		// A clean edit after it is silent, and the gate confirms it.
		const again = await service.touchFile(filePath, `${CLEAN}more\n`, perEdit);
		expect(again?.inconclusive).toBeUndefined();
		expect(again?.diags).toEqual([]);
		expect(again?.confirmation).toBe("confirmed");
	}, 30_000);

	async function runTool(
		filePath: string,
		serverScope: "primary" | "all",
	): Promise<Record<string, unknown>> {
		const result = (await createLspDiagnosticsTool().execute(
			"silence-6055",
			{ paths: [filePath], severity: "all", serverScope, waitMs: 3000 },
			new AbortController().signal,
			null,
			{ cwd: tmp },
		)) as { details?: Record<string, unknown> };
		return result.details ?? {};
	}

	it.each(["primary", "all"] as const)(
		"lsp_diagnostics in %s scope does not read a Markdown file clean while its finding stands",
		async (serverScope) => {
			const filePath = register(".md", false);
			fs.writeFileSync(filePath, DIRTY);
			// The call's first send publishes the finding. A later send of the same
			// bytes in the same call is silent, so the call reads findings or
			// unconfirmed, never clean.
			const first = await runTool(filePath, serverScope);
			expect(first.outcomeCounts).toMatchObject({ clean: 0 });
			fs.writeFileSync(filePath, `${DIRTY}more text\n`);
			const same = await runTool(filePath, serverScope);
			expect(same.outcomeCounts).toMatchObject({ clean: 0, inconclusive: 1 });
			// Fixed, then edited clean again: the second clean read is silence,
			// and it still confirms.
			fs.writeFileSync(filePath, CLEAN);
			expect(
				(await runTool(filePath, serverScope)).outcomeCounts,
			).toMatchObject({ clean: 1 });
			fs.writeFileSync(filePath, `${CLEAN}more\n`);
			expect(
				(await runTool(filePath, serverScope)).outcomeCounts,
			).toMatchObject({ clean: 1, inconclusive: 0 });
			expect(
				getRecentLoggedPhases().filter(
					(row) =>
						row.phase === "lsp_silent_clean_confirm" &&
						row.metadata?.clientScope === serverScope,
				).length,
			).toBeGreaterThan(0);
		},
		30_000,
	);

	it.each(["primary", "all"] as const)(
		"a collecting %s-scope touch does not read the silence of a client it started as clean",
		async (clientScope) => {
			const filePath = register(".md", false);
			fs.writeFileSync(filePath, CLEAN);
			const cold = await service.touchFile(filePath, CLEAN, {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope,
				source: "lsp_diagnostics",
			});
			expect(cold?.inconclusive).toBe(true);
			const warm = await service.touchFile(filePath, `${CLEAN}more\n`, {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope,
				source: "lsp_diagnostics",
			});
			expect(warm?.inconclusive).toBeUndefined();
			expect(warm?.confirmation).toBe("confirmed");
		},
		30_000,
	);

	// Recurrence: #6061 r2 F1. A live lua-language-server answers the liveness
	// probe after its idle wake, up to 1087 ms (measured,
	// tests/fixtures/lsp-wait-measurements/lua-liveness-ping-6055.json). The
	// 300 ms bound read it dead, so lsp_diagnostics in all scope read 5 of 8
	// clean Lua files inconclusive.
	it.each(["primary", "all"] as const)(
		"a held, live primary whose probe answers after an idle wake still confirms a clean %s-scope touch",
		async (clientScope) => {
			stopFastClock();
			const filePath = register(".md", false, "default", {
				FAKE_LSP_WORKSPACE_SYMBOL_DELAY_MS: "700",
			});
			fs.writeFileSync(filePath, CLEAN);
			const options = {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope,
				source: "lsp_diagnostics",
			} as const;
			await service.touchFile(filePath, CLEAN, options);
			const warm = await service.touchFile(filePath, `${CLEAN}more\n`, options);
			expect(warm?.inconclusive).toBeUndefined();
			expect(warm?.confirmation).toBe("confirmed");
			expect(silenceRefusals()).toEqual({ "marksman:held": 1 });
		},
		30_000,
	);

	// The longer wait must not admit a dead server: one that never answers the
	// probe stays unconfirmed, and the refusal names the liveness check.
	it("a held primary that never answers its probe stays unconfirmed, and the refusal names liveness", async () => {
		const filePath = register(".md", false, "default", {
			FAKE_LSP_HANG_METHODS: "workspace/symbol",
		});
		fs.writeFileSync(filePath, CLEAN);
		const options = {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "all",
			source: "lsp_diagnostics",
		} as const;
		await service.touchFile(filePath, CLEAN, options);
		const warm = await service.touchFile(filePath, `${CLEAN}more\n`, options);
		expect(warm?.inconclusive).toBe(true);
		expect(warm?.confirmation).toBeUndefined();
		expect(silenceRefusals()).toEqual({
			"marksman:held": 1,
			"marksman:liveness": 1,
		});
	}, 30_000);

	// Maintainer decision (2026-12-10, #5960): a user-configured launch never
	// reads silence as clean. The override resets `silentOnClean` (#4833), so
	// the same running client that confirms above stays unconfirmed here.
	it("a user override of a silent-on-clean server never reads its silence clean", async () => {
		const filePath = register(".md", false, "override");
		fs.writeFileSync(filePath, CLEAN);
		const options = {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			source: "lsp_diagnostics",
		} as const;
		await service.touchFile(filePath, CLEAN, options);
		const warm = await service.touchFile(filePath, CLEAN + "more\n", options);
		expect(warm?.inconclusive).toBe(true);
		expect(warm?.confirmation).toBeUndefined();
	}, 30_000);
});
