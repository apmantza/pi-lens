// flake-shape: real-process-spawn — the keys under test are the ones a real client stores for a real server's publish; the fake client above spells them itself, which hid the Windows loss (#6104)
// lane: windows-vitest — admitted in WINDOWS_LANE_ADMISSIONS: only a Windows host spells a path with a backslash while the store's keys use a slash (#6104).
/**
 * Guards LSPService.getAllDiagnostics' prune step (#197): it must drop
 * diagnostics for files that no longer exist on disk (and TTL-stale ones),
 * using an ASYNC existence check (was a blocking existsSync per file inside the
 * prune predicate). Behavior must be identical to the sync version — a file is
 * pruned iff it's missing OR older than the cascade TTL — only now the FS work
 * happens off the event loop. We inject a minimal fake client into the service
 * so we can exercise the real getAllDiagnostics without spawning a server.
 */

import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	createLSPClient,
	type LSPDiagnostic,
} from "../../../clients/lsp/client.js";
import { configDisabledAuxiliaryLspServerIds } from "../../../clients/dispatch/auxiliary-lsp.js";
import type { StoredDiagnosticBinding } from "../../../clients/lsp/diagnostic-binding.js";
import { LSPService, resetLSPService } from "../../../clients/lsp/index.js";
import { loadPiLensProjectConfig } from "../../../clients/project-lens-config.js";
import { resolvePiLensFlag } from "../../../clients/lens-config.js";
import { createLspNavigationTool } from "../../../tools/lsp-navigation.js";
import { installLspService } from "../../support/lsp-service-seam.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { waitFor } from "../interleaving-kit.js";
import { spawnFakeLspServer } from "../../support/fake-lsp-server.js";

type Entry = {
	diags: LSPDiagnostic[];
	ts: number;
	binding?: StoredDiagnosticBinding;
	closed?: true;
};

function diagnostic(source: string, serverId: string): LSPDiagnostic {
	return {
		severity: 1,
		message: "same finding emitted by both servers",
		source,
		serverId,
		range: {
			start: { line: 0, character: 0 },
			end: { line: 0, character: 1 },
		},
	};
}

function makeFakeClient(initial: Map<string, Entry>, serverId = "fake") {
	const store = new Map(initial);
	return {
		store,
		serverId,
		isAlive: () => true,
		getWorkspaceDiagnosticsSupport: () => ({
			advertised: false,
			mode: "pull-only" as const,
			diagnosticProviderKind: "none" as const,
		}),
		getTrackedDiagnosticPaths: () => [...store.keys()],
		pruneDiagnostics: (
			predicate: (
				filePath: string,
				ts: number,
				diags: LSPDiagnostic[],
			) => boolean,
		) => {
			let removed = 0;
			for (const [key, value] of [...store]) {
				if (predicate(key, value.ts, value.diags)) {
					store.delete(key);
					removed++;
				}
			}
			return removed;
		},
		getAllDiagnostics: () => new Map(store),
	};
}

let dir: string;
let existingPath: string;
let missingPath: string;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-lens-prune-"));
	existingPath = normalizeMapKey(join(dir, "exists.ts"));
	missingPath = normalizeMapKey(join(dir, "gone.ts"));
	writeFileSync(existingPath, "export const a = 1;\n");
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("LSPService.getAllDiagnostics prune (#197 async existence)", () => {
	it("prunes diagnostics for a missing file but keeps a fresh existing file", async () => {
		const now = Date.now();
		const fake = makeFakeClient(
			new Map<string, Entry>([
				[existingPath, { diags: [], ts: now }],
				[missingPath, { diags: [], ts: now }],
			]),
		);

		const svc = new LSPService();
		// state is private; inject the fake client to drive the real prune path.
		(
			svc as unknown as { state: { clients: Map<string, unknown> } }
		).state.clients.set("fake:root", fake);

		await svc.getAllDiagnostics();

		// The missing file was pruned via the async existence check; the existing,
		// non-stale file was retained.
		expect(fake.store.has(missingPath)).toBe(false);
		expect(fake.store.has(existingPath)).toBe(true);
	});

	it("prunes a TTL-stale entry even when the file still exists", async () => {
		const stale = Date.now() - 1000 * 60 * 60 * 24; // 24h ago, well past TTL
		const fake = makeFakeClient(
			new Map<string, Entry>([[existingPath, { diags: [], ts: stale }]]),
		);

		const svc = new LSPService();
		(
			svc as unknown as { state: { clients: Map<string, unknown> } }
		).state.clients.set("fake:root", fake);

		await svc.getAllDiagnostics();

		expect(fake.store.has(existingPath)).toBe(false);
	});
});

describe("LSPService.getAllDiagnostics per-file exclusion before merge (#6418)", () => {
	it("keeps an enabled primary finding identical to a disabled auxiliary row", async () => {
		const workspacePath = join(dir, "c71");
		mkdirSync(workspacePath, { recursive: true });
		const workspace = realpathSync(workspacePath);
		const file = join(workspace, "app.ts");
		writeFileSync(
			join(workspace, ".pi-lens.json"),
			JSON.stringify({ astGrep: { enabled: false } }),
		);
		writeFileSync(file, "export const x = 1;\n");
		const now = Date.now();
		const diag = (source: string, serverId: string): LSPDiagnostic => ({
			severity: 1,
			message: "same finding emitted by both servers",
			source,
			serverId,
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 1 },
			},
		});
		const svc = new LSPService();
		const serviceState = (
			svc as unknown as { state: { clients: Map<string, unknown> } }
		).state;
		// Production ordering: the retained disabled auxiliary client comes first.
		serviceState.clients.set(
			`ast-grep:${workspace}`,
			makeFakeClient(
				new Map([[file, { diags: [diag("ast-grep", "ast-grep")], ts: now }]]),
				"ast-grep",
			),
		);
		serviceState.clients.set(
			`typescript:${workspace}`,
			makeFakeClient(
				new Map([
					[file, { diags: [diag("typescript", "typescript")], ts: now }],
				]),
				"typescript",
			),
		);
		installLspService(svc);
		try {
			const projectConfig = loadPiLensProjectConfig(workspace);
			const tool = createLspNavigationTool((name, cwd, filePath) =>
				resolvePiLensFlag(
					name,
					undefined,
					undefined,
					projectConfig,
					filePath ?? cwd,
					workspace,
				),
			);
			const result = await tool.execute(
				"probe-c71",
				{ operation: "workspaceDiagnostics", view: "json" },
				new AbortController().signal,
				null,
				{ cwd: workspace },
			);
			const envelope = JSON.parse(String(result.content?.[0]?.text)) as {
				result?: Array<{
					filePath: string;
					diagnostics: Array<{ serverId?: string }>;
				}>;
			};
			const row = (envelope.result ?? []).find(
				(entry) => entry.filePath === file,
			);
			expect(row?.diagnostics).toHaveLength(1);
			expect(row?.diagnostics[0]?.serverId).toBe("typescript");
		} finally {
			resetLSPService();
		}
	});

	it("leaves an excluded client's newer timestamp out of the merged entry (#6418)", async () => {
		const workspacePath = join(dir, "c71-ts");
		mkdirSync(workspacePath, { recursive: true });
		const workspace = realpathSync(workspacePath);
		const file = join(workspace, "app.ts");
		writeFileSync(
			join(workspace, ".pi-lens.json"),
			JSON.stringify({ astGrep: { enabled: false } }),
		);
		writeFileSync(file, "export const x = 1;\n");
		const now = Date.now();
		const svc = new LSPService();
		const serviceState = (
			svc as unknown as { state: { clients: Map<string, unknown> } }
		).state;
		// The excluded auxiliary is newer than the enabled primary.
		serviceState.clients.set(
			`ast-grep:${workspace}`,
			makeFakeClient(
				new Map([[file, { diags: [], ts: now + 5_000 }]]),
				"ast-grep",
			),
		);
		serviceState.clients.set(
			`typescript:${workspace}`,
			makeFakeClient(
				new Map([
					[file, { diags: [diagnostic("typescript", "typescript")], ts: now }],
				]),
				"typescript",
			),
		);
		const projectConfig = loadPiLensProjectConfig(workspace);
		const result = await svc.getAllDiagnostics(undefined, (trackedFile) =>
			configDisabledAuxiliaryLspServerIds(
				(name, path) =>
					resolvePiLensFlag(
						name,
						undefined,
						undefined,
						projectConfig,
						path ?? trackedFile,
						workspace,
					),
				trackedFile,
			),
		);
		expect(result.get(file)?.ts).toBe(now);
	});

	it("creates no row or closed note for a file only an excluded client tracks (#6418)", async () => {
		const workspacePath = join(dir, "c71-aux");
		mkdirSync(workspacePath, { recursive: true });
		const workspace = realpathSync(workspacePath);
		const file = join(workspace, "app.ts");
		const auxOnly = join(workspace, "aux-only.ts");
		writeFileSync(
			join(workspace, ".pi-lens.json"),
			JSON.stringify({ astGrep: { enabled: false } }),
		);
		writeFileSync(file, "export const x = 1;\n");
		writeFileSync(auxOnly, "export const y = 2;\n");
		const now = Date.now();
		const svc = new LSPService();
		const serviceState = (
			svc as unknown as { state: { clients: Map<string, unknown> } }
		).state;
		serviceState.clients.set(
			`ast-grep:${workspace}`,
			makeFakeClient(
				new Map([
					[
						file,
						{
							diags: [diagnostic("ast-grep", "ast-grep")],
							ts: now + 5_000,
						},
					],
					[auxOnly, { diags: [], ts: now + 5_000, closed: true }],
				]),
				"ast-grep",
			),
		);
		serviceState.clients.set(
			`typescript:${workspace}`,
			makeFakeClient(
				new Map([
					[file, { diags: [diagnostic("typescript", "typescript")], ts: now }],
				]),
				"typescript",
			),
		);
		installLspService(svc);
		try {
			const projectConfig = loadPiLensProjectConfig(workspace);
			const tool = createLspNavigationTool((name, cwd, filePath) =>
				resolvePiLensFlag(
					name,
					undefined,
					undefined,
					projectConfig,
					filePath ?? cwd,
					workspace,
				),
			);
			const result = await tool.execute(
				"probe-c71-aux",
				{ operation: "workspaceDiagnostics", view: "json" },
				new AbortController().signal,
				null,
				{ cwd: workspace },
			);
			const envelope = JSON.parse(String(result.content?.[0]?.text)) as {
				result?: Array<{ filePath: string }>;
				notes?: string[];
			};
			const paths = (envelope.result ?? []).map((entry) => entry.filePath);
			expect(paths).toContain(file);
			expect(paths).not.toContain(auxOnly);
			expect(
				(envelope.notes ?? []).some((note) =>
					note.includes("were closed on their server"),
				),
			).toBe(false);
		} finally {
			resetLSPService();
		}
	});

	it("drops an excluded client's binding from the merged entry (#6418)", async () => {
		const workspacePath = join(dir, "c71-binding");
		mkdirSync(workspacePath, { recursive: true });
		const workspace = realpathSync(workspacePath);
		const file = join(workspace, "app.ts");
		writeFileSync(
			join(workspace, ".pi-lens.json"),
			JSON.stringify({ astGrep: { enabled: false } }),
		);
		writeFileSync(file, "export const x = 1;\n");
		const now = Date.now();
		const svc = new LSPService();
		const serviceState = (
			svc as unknown as { state: { clients: Map<string, unknown> } }
		).state;
		serviceState.clients.set(
			`ast-grep:${workspace}`,
			makeFakeClient(
				new Map([
					[
						file,
						{
							diags: [],
							ts: now + 5_000,
							binding: { version: 7, contentHash: "ast-grep-hash" },
						},
					],
				]),
				"ast-grep",
			),
		);
		serviceState.clients.set(
			`typescript:${workspace}`,
			makeFakeClient(
				new Map([
					[
						file,
						{
							diags: [diagnostic("typescript", "typescript")],
							ts: now,
							binding: { version: 2, contentHash: "typescript-hash" },
						},
					],
				]),
				"typescript",
			),
		);
		const projectConfig = loadPiLensProjectConfig(workspace);
		const result = await svc.getAllDiagnostics(undefined, (trackedFile) =>
			configDisabledAuxiliaryLspServerIds(
				(name, path) =>
					resolvePiLensFlag(
						name,
						undefined,
						undefined,
						projectConfig,
						path ?? trackedFile,
						workspace,
					),
				trackedFile,
			),
		);
		const entry = result.get(file);
		expect(entry?.binding?.version).toBe(2);
		expect(entry?.binding?.contentHash).toBe("typescript-hash");
	});
});

describe("LSPService.getAllDiagnostics over a real client (#6104)", () => {
	/** A service with one real client, whose server publishes `sequence`. */
	async function startClient(sequence: string) {
		const client = await createLSPClient({
			serverId: "fake",
			process: await spawnFakeLspServer({
				cwd: dir,
				env: {
					...process.env,
					FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
					FAKE_LSP_PUBLISH_SEQUENCE: sequence,
					FAKE_LSP_PUBLISH_SEQUENCE_GAP_MS: "600",
					FAKE_LSP_RECOMPILE_MARK_PUBLISHES: "1",
				},
			}),
			root: dir,
		});
		const service = new LSPService();
		(
			service as unknown as { state: { clients: Map<string, unknown> } }
		).state.clients.set("fake:root", client);
		const held = async () =>
			[...(await service.getAllDiagnostics())].map(([key, { diags }]) => [
				key,
				diags.length,
			]);
		return { client, held };
	}

	// Recurrence: the client listed its files with `\\` on Windows and stored
	// them with `/`, so each read found no file and emptied the store. The fake
	// client above lists its own keys, so the cases over it stayed green.
	it("keeps a stored finding over two reads", async () => {
		const { client, held } = await startClient("dirty");
		try {
			await client.notify.open(existingPath, "x", "typescript");
			await client.waitForDiagnostics(existingPath, 5_000);

			expect(await held()).toEqual([[existingPath, 1]]);
			expect(await held()).toEqual([[existingPath, 1]]);
		} finally {
			await client.shutdown();
		}
	}, 30_000);

	// Recurrence (review of #6107, F1): the prune of an answer past the TTL
	// cancelled the publish that was about to replace it, so a new error never
	// showed.
	it("keeps a new finding that is in its quiet window while the old answer expires", async () => {
		const { client, held } = await startClient("empty,dirty");
		const uri = pathToFileURL(existingPath).href;
		const now = Date.now;
		try {
			let publishes = 0;
			const readInWindow = new Promise<void>((resolve, reject) => {
				client.connection.onNotification(
					"$/test/publishSent",
					(sent: { uri: string }) => {
						if (sent.uri !== uri || ++publishes !== 2) return;
						// The stored empty answer is five minutes old for this read.
						const clock = vi
							.spyOn(Date, "now")
							.mockImplementation(() => now() + 300_000);
						held()
							.finally(() => clock.mockRestore())
							.then(() => resolve(), reject);
					},
				);
			});
			await client.notify.open(existingPath, "x", "typescript");
			await readInWindow;

			await waitFor(
				() => client.getDiagnostics(existingPath).length,
				(count) => count === 1,
			);
			expect(await held()).toEqual([[existingPath, 1]]);
		} finally {
			await client.shutdown();
		}
	}, 30_000);
});
