// flake-shape: in-process-mock — the incumbent is another pi-lens process; the double stands in for its warm-attach socket reply only, while the handler, LSPService and confirmation policy are real.
/**
 * #5258 (the #5658 review, F1): a warm-attached follower read
 * "Primary LSP (typescript): confirmed clean." when the incumbent answered
 * `diagnostics: []` with no confirmation. The follower has no local client,
 * so the empty-answer classifier found no capability snapshot, read the
 * primary as "waits", and called the file clean: a clean that no server
 * answered. A clean claim now needs a recognized confirmation kind for this
 * content; a missing or unknown kind reads unconfirmed.
 *
 * These cases drive the REAL `lsp_diagnostics` handler and the real
 * LSPService. The only double is the incumbent's IPC answer, a process
 * boundary: `tryWarmAttachedDiagnostics` stands in for the socket reply.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import {
	cleanupTestEnvironmentsDrained,
	setupTestEnvironment,
} from "../clients/test-utils.js";

const incumbent = vi.hoisted(() => ({ answer: vi.fn() }));

vi.mock("../../clients/warm-attach.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/warm-attach.js")>()),
	isWarmAttached: () => true,
	tryWarmAttachedDiagnostics: (...args: unknown[]) => incumbent.answer(...args),
}));

const env = setupTestEnvironment("pi-lens-5258-follower-");
const workspace = fs.realpathSync(env.tmpDir);
fs.writeFileSync(
	path.join(workspace, "package.json"),
	'{"name":"follower-fixture","private":true}\n',
);

function answerWith(response: Record<string, unknown>): void {
	incumbent.answer.mockResolvedValue({
		available: true,
		response: {
			binding: { boundToCurrentDisk: true },
			diagnostics: [],
			...response,
		},
	});
}

async function diagnose(
	name: string,
	params: Record<string, unknown> = {},
): Promise<{ text: string; details: Record<string, unknown> }> {
	const file = path.join(workspace, name);
	fs.writeFileSync(file, "export const a = 1;\n");
	const { createLspDiagnosticsTool } =
		await import("../../tools/lsp-diagnostics.js");
	const result = (await createLspDiagnosticsTool().execute(
		"probe-5258-follower",
		{ path: file, severity: "all", serverScope: "all", ...params },
		undefined,
		null,
		{ cwd: workspace },
	)) as {
		content: Array<{ text?: string }>;
		details?: Record<string, unknown>;
	};
	return {
		text: String(result.content[0]?.text),
		details: result.details ?? {},
	};
}

describe("a follower's clean needs the incumbent's confirmation (#5258)", () => {
	beforeEach(() => {
		setProjectTrustState("trusted");
		incumbent.answer.mockReset();
	});

	afterAll(async () => {
		resetProjectTrust();
		await cleanupTestEnvironmentsDrained("pi-lens-5258-follower-", {
			beforeDrain: async () => {
				const lsp = await import("../../clients/lsp/index.js");
				await lsp.getLSPService().shutdown();
			},
		});
	});

	// Recurrence: #5658 review F1, the follower read confirmed clean on an
	// answer that carried no confirmation, at both severities.
	it.each(["all", "error"])(
		"an empty answer with no confirmation reads unconfirmed at severity %s",
		async (severity) => {
			answerWith({});
			const result = await diagnose(`f1-${severity}.ts`, { severity });
			expect(result.text).not.toContain("confirmed clean");
			expect(result.text).toContain(
				"Primary LSP (typescript): unconfirmed — no language server answer",
			);
			expect(result.details.unconfirmed).toBe(true);
		},
		30_000,
	);

	// #6105: the incumbent asked no server, so no server-shaped cause fits.
	it("an incumbent's decline names the decline, not a server", async () => {
		answerWith({ skipReason: "outside-project-root" });
		const result = await diagnose("declined.ts");
		expect(result.text).toContain(
			"Primary LSP (typescript): unconfirmed — the file is outside this session's project and no language server was asked.",
		);
		expect(result.details.unconfirmed).toBe(true);
	}, 30_000);

	it.each(["batch", "directory"])(
		"a %s decline carries the cause per file (#6105 r2)",
		async (mode) => {
			answerWith({ skipReason: "outside-project-root" });
			const dir = path.join(workspace, "declined-" + mode);
			fs.mkdirSync(dir, { recursive: true });
			const file = path.join(dir, "declined.ts");
			fs.writeFileSync(file, "export const a = 1;\n");
			const { createLspDiagnosticsTool } =
				await import("../../tools/lsp-diagnostics.js");
			const result = await createLspDiagnosticsTool().execute(
				"batch-decline",
				{
					...(mode === "batch" ? { paths: [file] } : { path: dir }),
					severity: "all",
					serverScope: "all",
				},
				undefined,
				null,
				{ cwd: workspace },
			);
			const outcomes = (
				result.details as {
					outcomes: Array<{ reason?: string; outcome: string }>;
				}
			).outcomes;
			expect(outcomes).toHaveLength(1);
			expect(outcomes[0]).toMatchObject({
				outcome: "inconclusive",
				reason:
					"the file is outside this session's project and no language server was asked",
			});
		},
		30_000,
	);

	it("a confirmed batch file carries no decline reason (#6105 r2)", async () => {
		answerWith({ confirmation: "confirmed" });
		const file = path.join(workspace, "batch-confirmed.ts");
		fs.writeFileSync(file, "export const a = 1;\n");
		const { createLspDiagnosticsTool } =
			await import("../../tools/lsp-diagnostics.js");
		const result = await createLspDiagnosticsTool().execute(
			"batch-confirmed",
			{ paths: [file], severity: "all", serverScope: "all" },
			undefined,
			null,
			{ cwd: workspace },
		);
		const outcomes = (
			result.details as {
				outcomes: Array<{ reason?: string; outcome: string }>;
			}
		).outcomes;
		expect(outcomes).toHaveLength(1);
		expect(outcomes[0].outcome).toBe("clean");
		expect(outcomes[0].reason).toBeUndefined();
	}, 30_000);

	// The control: the incumbent confirmed these bytes, so the follower reads
	// the same clean a local session does.
	it("an empty answer the incumbent confirmed reads confirmed clean", async () => {
		answerWith({ confirmation: "confirmed" });
		const result = await diagnose("confirmed.ts");
		expect(result.text).toContain("Primary LSP (typescript): confirmed clean.");
		expect(result.details.unconfirmed).not.toBe(true);
	}, 30_000);

	// Gates fail closed: a kind this build does not know (a newer incumbent's
	// wire value) is no confirmation, for a non-TypeScript primary too.
	it.each([
		["typescript", "unknown-kind.ts"],
		["marksman", "unknown-kind.md"],
	])(
		"an unrecognized confirmation kind is not clean (%s)",
		async (_server, name) => {
			answerWith({ confirmation: "settled" });
			const result = await diagnose(name);
			expect(result.text).not.toContain("confirmed clean");
			expect(result.details.unconfirmed).toBe(true);
		},
		30_000,
	);

	// An auxiliary's finding is not the primary's answer: the primary line
	// must not read clean beside it.
	it("an unconfirmed answer with only an auxiliary finding keeps the primary unconfirmed", async () => {
		answerWith({
			diagnostics: [
				{
					severity: 2,
					message: "aux finding",
					range: {
						start: { line: 0, character: 0 },
						end: { line: 0, character: 1 },
					},
					source: "ast-grep",
					serverId: "ast-grep",
				},
			],
		});
		const result = await diagnose("aux-only.ts");
		// #6680: the default mode presents the auxiliary row through the
		// summary; the verdict under test is the primary line, pinned exact
		// below beside the summary header and rule line.
		expect(result.text).toContain(
			"Auxiliary summary (1 remaining \u2014 1 warning across 1 file):",
		);
		expect(result.text).toContain("- ast-grep:(no-rule) [warning] \u00d71");
		expect(result.text).not.toContain("aux finding");
		expect(result.text).not.toContain("confirmed clean");
		expect(result.details.unconfirmed).toBe(true);
	}, 30_000);
});
