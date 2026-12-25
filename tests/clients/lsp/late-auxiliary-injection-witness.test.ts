/**
 * #6369 maintainer requirement (2026-12-20): deleting wait-pressure demotion
 * must not move when or where a slow auxiliary's finding is injected.
 *
 * Drives the production turn-end drain (real `handleTurnEnd` + real
 * `markPendingAuxiliaryCoverage` + the LSP singleton seam) into the real built
 * extension loaded by a tier-2 `AgentSession` (#4632). The late auxiliary
 * finding reaches the NEXT request at its tail, and the request after that
 * holds the same bytes at the same place (#5905).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CacheManager } from "../../../clients/cache-manager.js";
import { resetBoundedTelemetry } from "../../../clients/bounded-telemetry.js";
import { resetDegradationLedger } from "../../../clients/degradation-ledger.js";
import { RuntimeCoordinator } from "../../../clients/runtime-coordinator.js";
import { handleTurnEnd } from "../../../clients/runtime-turn.js";
import {
	markPendingAuxiliaryCoverage,
	resetPendingAuxiliaryCoverage,
} from "../../../clients/lsp/pending-aux-coverage.js";
import type { LSPDiagnostic } from "../../../clients/lsp/client.js";
import { installLspServiceDouble } from "../../support/lsp-service-seam.js";
import {
	fauxAssistantMessage,
	piSessionFixture,
	startPiSession,
} from "../../support/pi-session.js";

const fixture = piSessionFixture();
const MARKER = "LATE_AUX_INJECTION_6369";

function diag(message: string): LSPDiagnostic {
	return {
		range: { start: { line: 0, character: 0 }, end: { line: 0, character: 8 } },
		severity: 2,
		code: "rule-aux",
		source: "opengrep",
		message,
	};
}

function makeDeps(
	runtime: RuntimeCoordinator,
	cacheManager: CacheManager,
	cwd: string,
) {
	return {
		ctxCwd: cwd,
		getFlag: () => false,
		dbg: () => {},
		runtime,
		cacheManager,
		knipClient: {
			ensureAvailable: async () => false,
			analyze: async () => ({
				success: true,
				issues: [],
				unusedExports: [],
				unusedFiles: [],
				unusedDeps: [],
				unlistedDeps: [],
				summary: "skipped",
			}),
		},
		deadCodeClients: [],
		depChecker: { ensureAvailable: async () => false },
		testRunnerClient: { getTestRunTarget: () => null },
		resetLSPService: () => {},
		resetFormatService: () => {},
	} as any;
}

async function deliverSlowAuxiliaryFinding(
	cwd: string,
	sessionId: string,
): Promise<void> {
	const file = path.join(cwd, "src", "slow.ts");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "export const slow = 1;\n");
	const past = new Date(Date.now() - 10_000);
	fs.utimesSync(file, past, past);
	const runtime = new RuntimeCoordinator();
	runtime.setTelemetryIdentity({ sessionId });
	runtime.beginTurn();
	const cacheManager = new CacheManager(false);
	cacheManager.addModifiedRange(
		file,
		{ start: 1, end: 1 },
		false,
		cwd,
		sessionId,
	);
	markPendingAuxiliaryCoverage(file, ["opengrep"], Date.now() - 2_000);
	// A live session_start configures the process-global LSP singleton with the
	// real lifecycle, so install the process-boundary double after the session
	// loads and before the turn-end drain reads it.
	await installLspServiceDouble(lateAuxServiceOverride);
	await handleTurnEnd(makeDeps(runtime, cacheManager, cwd));
	const staged = cacheManager.readCache<{ content: string }>(
		"turn-end-findings",
		cwd,
	);
	expect(staged?.data?.content).toContain("Late auxiliary diagnostics");
	expect(staged?.data?.content).toContain(MARKER);
}

const lateAuxServiceOverride = {
	readCachedDiagnosticsForServers: async () =>
		new Map([
			["opengrep", { diags: [diag(MARKER)], publishedAt: Date.now() }] as const,
		]),
} as any;

beforeEach(() => {
	resetPendingAuxiliaryCoverage();
	resetBoundedTelemetry();
	resetDegradationLedger();
});

afterEach(() => {
	resetPendingAuxiliaryCoverage();
});

describe("#6369 slow auxiliary findings reach the next request at the tail", () => {
	it("tells a slow auxiliary's finding at the tail, and keeps it byte-identical", async () => {
		const cwd = path.join(fixture.root, "late-aux-tail", "proj");
		fs.mkdirSync(cwd, { recursive: true });
		const handle = await startPiSession({
			root: fixture.root,
			cwd,
			startupMode: "quick",
			responses: [
				fauxAssistantMessage("first answer"),
				fauxAssistantMessage("second answer"),
				fauxAssistantMessage("third answer"),
			],
		});
		await handle.prompt("first question");
		const first = handle.requests[0];
		if (!first) throw new Error("first request missing");
		expect(JSON.stringify(first)).not.toContain(MARKER);

		await deliverSlowAuxiliaryFinding(
			handle.cwd,
			handle.session.sessionManager.getSessionId(),
		);
		await handle.prompt("second question");
		const second = handle.requests[1];
		if (!second) throw new Error("second request missing");
		// The whole earlier request is the unchanged prefix.
		expect(JSON.stringify(second.slice(0, first.length))).toBe(
			JSON.stringify(first),
		);
		// The finding sits only at the tail (after the new user prompt), not mid-list.
		const carriers = second.flatMap((message, index) =>
			JSON.stringify(message).includes(MARKER) ? [index] : [],
		);
		expect(carriers).toEqual([second.length - 1]);
		expect(JSON.stringify(second.at(-1))).toContain(
			"Late auxiliary diagnostics",
		);

		await handle.prompt("third question");
		const third = handle.requests[2];
		if (!third) throw new Error("third request missing");
		expect(JSON.stringify(third.slice(0, second.length))).toBe(
			JSON.stringify(second),
		);
		expect(
			third.flatMap((message, index) =>
				JSON.stringify(message).includes(MARKER) ? [index] : [],
			),
		).toEqual(carriers);
	});
});
