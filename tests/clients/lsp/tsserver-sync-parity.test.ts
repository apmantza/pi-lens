/**
 * #6043: the tsserver sync answer is what the push would carry. The seam
 * (`attemptTsserverSyncDiagnostics`) asks the three diagnostic kinds the server
 * publishes and leaves out the codes the server's own settings exclude; the
 * touch path and the `lsp_diagnostics` tool both call it.
 *
 * Recurrence prevented: #6026 verify round 4 (CR7b), where the push held
 * `[{code:6387,sev:4},{code:7027,sev:4}]` on typescript-language-server 5.3.0
 * and the sync held `[]`, and (V3) where `resolveEmptyResult` handed the seam a
 * service with no exclusions.
 */
import { describe, expect, it, vi } from "vitest";
import { makeLspServiceDouble } from "../../support/lsp-service-double.js";
import {
	attemptTsserverSyncDiagnostics,
	TSSERVER_REQUEST_COMMAND,
} from "../../../clients/lsp/tsserver-sync.js";

/**
 * The three bodies of one `a.ts`, as typescript-language-server 5.3.0 answers
 * them over `typescript.tsserverRequest` (probe of 2026-12-10, trimmed to the
 * fields the seam reads): an error, a deprecation and an unreachable-code hint.
 */
const BODIES: Record<string, unknown[]> = {
	syntacticDiagnosticsSync: [],
	semanticDiagnosticsSync: [
		{
			message: "Type 'number' is not assignable to type 'string'.",
			category: "error",
			code: 2322,
			startLocation: { line: 8, offset: 29 },
			endLocation: { line: 8, offset: 30 },
		},
	],
	suggestionDiagnosticsSync: [
		{
			message: "The signature '(): number' of 'old' is deprecated.",
			category: "suggestion",
			code: 6387,
			startLocation: { line: 3, offset: 26 },
			endLocation: { line: 3, offset: 29 },
			reportsDeprecated: true,
		},
		{
			message: "Unreachable code detected.",
			category: "suggestion",
			code: 7027,
			startLocation: { line: 6, offset: 2 },
			endLocation: { line: 6, offset: 17 },
			reportsUnnecessary: true,
		},
	],
};

function service(
	overrides: {
		fail?: string;
		settings?: Record<string, unknown>;
	} = {},
) {
	const asked: string[] = [];
	const svc = makeLspServiceDouble({
		getAdvertisedCommands: async () => [TSSERVER_REQUEST_COMMAND],
		executeCommand: vi.fn(
			async (_file: string | undefined, _command: string, args?: unknown[]) => {
				const sub = (args as [string])[0];
				asked.push(sub);
				if (sub === overrides.fail) return { executed: false };
				return {
					executed: true,
					result: { success: true, body: BODIES[sub] ?? [] },
				};
			},
		),
		getSentSettings: async () => overrides.settings,
	}) as unknown as Parameters<typeof attemptTsserverSyncDiagnostics>[1];
	return { asked, svc };
}

// Recurrence (#6549): the reply names no text, so a send around the ask made a
// clean reply for the next text read as clean for the text asked about.
describe("the tsserver sync answer is about the text it was asked for (#6549)", () => {
	const held = (hash: string, ordinal: number) => ({ hash, ordinal });
	it.each([
		["the same send all along", [held("a", 3), held("a", 3)], "a", true],
		["no named text", [held("a", 3), held("a", 3)], undefined, true],
		[
			"another text sent before the ask",
			[held("b", 4), held("b", 4)],
			"a",
			false,
		],
		[
			"another text sent during the ask",
			[held("a", 3), held("b", 4)],
			"a",
			false,
		],
		["the same text sent again", [held("a", 3), held("a", 5)], "a", false],
		["a send still in flight before", [undefined, held("a", 3)], "a", false],
		["a send still in flight after", [held("a", 3), undefined], "a", false],
	])("%s", async (_case, reads, about, taken) => {
		const { svc } = service();
		const left = [...reads];
		svc.getHeldSend = () => left.shift();
		const rows = await attemptTsserverSyncDiagnostics("/p/a.ts", svc, about);
		expect(rows !== undefined).toBe(taken);
	});

	it("a service that cannot say what is held gets no answer", async () => {
		const { svc } = service();
		delete svc.getHeldSend;
		expect(
			await attemptTsserverSyncDiagnostics("/p/a.ts", svc),
		).toBeUndefined();
	});
});

describe("the tsserver sync answer equals the push (#6043)", () => {
	it("carries the suggestion rows the push would", async () => {
		const { svc, asked } = service();
		const rows = await attemptTsserverSyncDiagnostics("/p/a.ts", svc);
		expect(rows?.map((row) => [row.code, row.severity])).toEqual([
			[2322, 1],
			[6387, 4],
			[7027, 4],
		]);
		expect([...asked].sort()).toEqual([
			"semanticDiagnosticsSync",
			"suggestionDiagnosticsSync",
			"syntacticDiagnosticsSync",
		]);
	});

	it("is unavailable when the suggestion request does not answer", async () => {
		// A partial answer must not certify the file: the push would have
		// carried the hints, so a sync without them is no answer.
		const { svc } = service({ fail: "suggestionDiagnosticsSync" });
		expect(
			await attemptTsserverSyncDiagnostics("/p/a.ts", svc),
		).toBeUndefined();
	});

	it("leaves out an excluded code from every kind, suggestions included", async () => {
		const { svc } = service({
			settings: { diagnostics: { ignoredCodes: [2322, 6387] } },
		});
		const rows = await attemptTsserverSyncDiagnostics("/p/a.ts", svc);
		expect(rows?.map((row) => row.code)).toEqual([7027]);
	});
});
