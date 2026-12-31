// flake-shape: in-process-mock — a language server is a spawned process; each case needs a primary that stays silent, answers late, loses a send or throws on a capability read, which no real server does on demand
// flake-shape: service-double — the gate reads the client's stored answer, capabilities and send result, set per case to drive the cells where the scopes differ
/**
 * The silence gate's cells that differ between `clientScope`s, driven through
 * `touchFile`. One gate serves the three scopes (`wait-policy/silence-gate.ts`)
 * and holds each difference as a named rule; the verdicts below were recorded
 * on the three separate copies it replaced.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashDiagnosticContent } from "../../../clients/lsp/diagnostic-binding.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { removeTempDirSync } from "../test-utils.js";

const getServersForFileWithConfig = vi.fn();
const createLSPClient = vi.fn();
vi.mock("../../../clients/lsp/client.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../clients/lsp/client.js")>()),
	createLSPClient,
}));

type Scope = "primary" | "with-auxiliary" | "all";
const SCOPES: readonly Scope[] = ["primary", "with-auxiliary", "all"];

const FINDING = {
	severity: 1 as const,
	message: "stored finding",
	range: {
		start: { line: 0, character: 0 },
		end: { line: 0, character: 1 },
	},
};

/** A running push-only client that says nothing for the whole wait. */
function silentClient(serverId: string, root: string) {
	const sent = new Map<string, { hash: string }>();
	return {
		isAlive: () => true,
		shutdown: async () => {},
		getWorkspaceDiagnosticsSupport: () => ({
			advertised: false,
			mode: "push-only" as const,
			diagnosticProviderKind: "none",
		}),
		getOperationSupport: () => ({ workspaceSymbol: true }),
		hasUnwithdrawnPushFindings: vi.fn(() => false),
		getAdvertisedCommands: vi.fn((): string[] => []),
		getRawCapabilityKeys: () => [],
		getLaunchVariant: () => undefined,
		serverId,
		root,
		getSentContent: (filePath: string) => sent.get(filePath),
		hasNotifyInFlight: () => false,
		notify: {
			open: vi.fn(
				async (filePath: string, content: string): Promise<boolean | void> => {
					sent.set(filePath, { hash: hashDiagnosticContent(content) });
				},
			),
			announceCreated: vi.fn(),
		},
		waitForDiagnostics: vi.fn(
			async (): Promise<"deadline-expired" | "answered"> => "deadline-expired",
		),
		noteSilenceReadClean: vi.fn(),
		getDiagnostics: vi.fn((): unknown[] => []),
		getAllDiagnostics: vi.fn(() => new Map<string, unknown>()),
		pingLiveness: vi.fn().mockResolvedValue(true),
	};
}

describe("silence gate: the cells that differ by scope", () => {
	let tmp: string;
	let filePath: string;
	beforeEach(async () => {
		vi.resetModules();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		createLSPClient.mockReset();
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-silence-scopes-"));
		filePath = path.join(tmp, "a.md");
		fs.writeFileSync(filePath, "# hi\n");
		process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS = "50";
	});
	afterEach(() => {
		delete process.env.PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS;
		delete process.env.PI_LENS_LSP_NOTIFY_BUDGET_MS;
		removeTempDirSync(tmp);
	});

	/** Starts the clients, lets `arm` change them, then judges one edit. */
	async function judgeEdit(
		scope: Scope,
		clients: readonly ReturnType<typeof silentClient>[],
		arm: () => void = () => {},
	) {
		getServersForFileWithConfig.mockReturnValue(
			clients.map(({ serverId }) => ({
				id: serverId,
				name: serverId,
				extensions: [".md"],
				idleEviction: "resident",
				root: async () => tmp,
				spawn: vi.fn(async () => ({ process: {}, source: "test" })),
			})),
		);
		createLSPClient.mockImplementation(async (opts: { serverId: string }) =>
			clients.find((client) => client.serverId === opts.serverId),
		);
		const { LSPService } = await import("../../../clients/lsp/index.js");
		const { getRecentLoggedPhases } =
			await import("../../../clients/latency-logger.js");
		const { getDegradationSummary } =
			await import("../../../clients/degradation-ledger.js");
		const service = new LSPService();
		await service.touchFile(filePath, "# hi\n", {
			diagnostics: "none",
			clientScope: scope,
			source: "start",
		});
		arm();
		const source = "silence-scope";
		const result = await service.touchFile(filePath, "# hi, edited\n", {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: scope,
			source,
		});
		return {
			result,
			clean: result?.inconclusive !== true,
			rows: getRecentLoggedPhases()
				.filter(
					(row) =>
						row.phase === "lsp_silent_clean_confirm" &&
						row.metadata?.source === source,
				)
				.map(({ metadata }) => ({ ...metadata, source: "test" })),
			refused: getDegradationSummary()
				.filter((group) => group.kind === "lsp-silence-refused")
				.flatMap((group) => group.latestReasons.map(({ subject }) => subject)),
		};
	}

	// Drift it catches: a log reader that splits the per-edit confirms from the
	// sweep's loses one when the scopes' rows take the same shape.
	it.each(SCOPES)(
		"%s: names the confirmed server in its own row",
		async (scope) => {
			const client = silentClient("marksman", tmp);
			const { result, clean, rows } = await judgeEdit(scope, [client]);
			expect(clean).toBe(true);
			expect(result?.diags).toEqual([]);
			// The confirm also withdraws "never answered", so no late answer is due.
			expect(client.noteSilenceReadClean).toHaveBeenCalledWith(filePath);
			expect(rows).toEqual([
				{
					source: "test",
					clientScope: scope,
					diagnosticsMode: "document",
					...(scope === "primary"
						? { serverId: "marksman" }
						: { aggregate: true, serverIds: ["marksman"] }),
				},
			]);
		},
	);

	// #5775 F7 closed this for the per-edit scope only. The other two still read
	// clean for bytes the server never got; a change here must be a decision.
	it.each([
		["primary", true],
		["with-auxiliary", false],
		["all", true],
	] as const)(
		"%s: a superseded send reads clean: %s",
		async (scope, expected) => {
			const client = silentClient("marksman", tmp);
			const { clean, rows } = await judgeEdit(scope, [client], () =>
				client.notify.open.mockResolvedValue(false),
			);
			expect({ clean, rows: rows.length }).toEqual({
				clean: expected,
				rows: expected ? 1 : 0,
			});
		},
	);

	// An answer that lands after the lapse was decided (the first read) and before
	// the gate: the aggregate scopes leave the server out and confirm nobody; the
	// primary scope never looks.
	it.each([
		["primary", 1],
		["with-auxiliary", 0],
		["all", 0],
	] as const)(
		"%s: a late empty answer leaves %i confirm rows",
		async (scope, count) => {
			const client = silentClient("marksman", tmp);
			const { rows } = await judgeEdit(scope, [client], () =>
				client.getAllDiagnostics
					.mockReturnValueOnce(new Map())
					.mockReturnValue(new Map([[normalizeMapKey(filePath), []]])),
			);
			expect(rows).toHaveLength(count);
		},
	);

	// The primary scope has always asked this only of a server that is silent on
	// clean; a record for every other server would bury the real refusals.
	it.each([
		["primary", []],
		["with-auxiliary", ["yaml:tier"]],
		["all", ["yaml:tier"]],
	] as const)(
		"%s: a server that publishes on clean is refused as %j",
		async (scope, expected) => {
			const { clean, refused } = await judgeEdit(scope, [
				silentClient("yaml", tmp),
			]);
			expect(clean).toBe(false);
			expect(refused).toEqual(expected);
		},
	);

	// Drift it catches: a scope rule that drops its tier refusal, so the silence
	// of a server that can still be asked (pull mode) reads clean.
	it.each(SCOPES)(
		"%s: a pull-mode server's silence is refused for its tier",
		async (scope) => {
			const client = silentClient("marksman", tmp);
			client.getWorkspaceDiagnosticsSupport = () => ({
				advertised: true,
				mode: "pull" as "push-only",
				diagnosticProviderKind: "static",
			});
			const { clean, rows, refused } = await judgeEdit(scope, [client]);
			expect({ clean, rows, refused }).toEqual({
				clean: false,
				rows: [],
				refused: ["marksman:tier"],
			});
		},
	);

	// Drift it catches: reading the file's first server for every server of a
	// sweep, so an answered YAML server decides for a silent marksman.
	it("all: each server is judged on its own capabilities, not the file's", async () => {
		const answered = silentClient("yaml", tmp);
		const { clean, rows } = await judgeEdit(
			"all",
			[answered, silentClient("marksman", tmp)],
			() => {
				answered.waitForDiagnostics.mockResolvedValue("answered");
				answered.getAllDiagnostics.mockReturnValue(
					new Map([[normalizeMapKey(filePath), []]]),
				);
			},
		);
		expect(clean).toBe(true);
		expect(rows).toEqual([
			expect.objectContaining({ serverIds: ["marksman"] }),
		]);
	});

	// The primary confirm runs after the merge, so it also empties what the merge
	// took from the cache.
	it.each([
		["primary", 0],
		["with-auxiliary", 1],
		["all", 1],
	] as const)("%s: a confirm keeps %i cached findings", async (scope, kept) => {
		const client = silentClient("marksman", tmp);
		const { rows, result } = await judgeEdit(scope, [client], () =>
			client.getDiagnostics.mockReturnValue([FINDING]),
		);
		expect(rows).toHaveLength(1);
		expect(result?.diags).toHaveLength(kept);
	});

	// #1253: a server whose write stalled never saw the bytes, so the gate must not
	// log its silence as an answer.
	it.each(SCOPES)(
		"%s: a write that never lands confirms nothing",
		async (scope) => {
			process.env.PI_LENS_LSP_NOTIFY_BUDGET_MS = "50";
			const client = silentClient("marksman", tmp);
			let releaseWrite = () => {};
			const heldWrite = new Promise<void>((resolve) => {
				releaseWrite = resolve;
			});
			const { clean, rows } = await judgeEdit(scope, [client], () =>
				client.notify.open.mockImplementation(() => heldWrite),
			);
			releaseWrite();
			expect({ clean, rows }).toEqual({ clean: false, rows: [] });
		},
	);

	// #1277's cases cover a failed probe; this one is a failed capability read.
	it.each(SCOPES)(
		"%s: a capability read that throws confirms nothing",
		async (scope) => {
			const client = silentClient("marksman", tmp);
			const { clean, rows } = await judgeEdit(scope, [client], () =>
				client.getAdvertisedCommands.mockImplementation(() => {
					throw new Error("boom");
				}),
			);
			expect({ clean, rows }).toEqual({ clean: false, rows: [] });
		},
	);
});
