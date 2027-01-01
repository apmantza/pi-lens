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
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	createLSPClient,
	type LSPDiagnostic,
} from "../../../clients/lsp/client.js";
import { configDisabledAuxiliaryLspServerIds } from "../../../clients/dispatch/auxiliary-lsp.js";
import type { StoredDiagnosticBinding } from "../../../clients/lsp/diagnostic-binding.js";
import { _setServersForFileForTests } from "../../../clients/lsp/config.js";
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
		pruneDiagnostics: ({ isGone }: { isGone: (path: string) => boolean }) =>
			[...store.keys()].filter((key) => isGone(key) && store.delete(key))
				.length,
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

const spawnPushOnly = (cwd: string, env: NodeJS.ProcessEnv) =>
	spawnFakeLspServer({
		cwd,
		env: { ...process.env, FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1", ...env },
	});

describe("LSPService.getAllDiagnostics over a real client (#6104)", () => {
	/** A service with one real client, whose server publishes as scripted. */
	async function startClient(published: NodeJS.ProcessEnv) {
		const client = await createLSPClient({
			serverId: "fake",
			process: await spawnPushOnly(dir, published),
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
		const { client, held } = await startClient({
			FAKE_LSP_PUBLISH_SEQUENCE: "dirty",
		});
		try {
			await client.notify.open(existingPath, "x", "typescript");
			await client.waitForDiagnostics(existingPath, 5_000);

			expect(await held()).toEqual([[existingPath, 1]]);
			expect(await held()).toEqual([[existingPath, 1]]);
		} finally {
			await client.shutdown();
		}
	}, 30_000);

	// Recurrence (review of #6107, F1): the prune of an answer past the limit
	// cancelled the publish that was about to replace it, so a new error never
	// showed. The file is one the server reports without being sent it (#6863
	// keeps the answers of the files it was sent).
	it("keeps a new finding that is in its quiet window while the old answer expires", async () => {
		const unsent = normalizeMapKey(join(dir, "unsent.ts"));
		writeFileSync(unsent, "export const b = 1;\n");
		const uri = pathToFileURL(unsent).href;
		const script = join(dir, "publishes.json");
		writeFileSync(
			script,
			JSON.stringify([
				[
					{ atMs: 0, publish: 2, uri },
					{ atMs: 600, publish: 1, uri },
					// Tells the test that the second publish was sent.
					{ atMs: 600, analyzed: true, uri },
				],
			]),
		);
		const { client, held } = await startClient({
			FAKE_LSP_REPLAY_TRACE: script,
		});
		const now = Date.now;
		try {
			const readInWindow = new Promise<void>((resolve, reject) => {
				client.connection.onNotification("fsharp/documentAnalyzed", () => {
					expect(client.getDiagnostics(unsent)).toHaveLength(2);
					// The stored answer is five minutes old for this read.
					const clock = vi
						.spyOn(Date, "now")
						.mockImplementation(() => now() + 300_000);
					held()
						.finally(() => clock.mockRestore())
						.then(() => resolve(), reject);
				});
			});
			await client.notify.open(existingPath, "x", "typescript");
			await readInWindow;

			await waitFor(
				() => client.getDiagnostics(unsent).length,
				(count) => count === 1,
			);
			expect(await held()).toEqual([[unsent, 1]]);
		} finally {
			await client.shutdown();
		}
	}, 30_000);
});

// Recurrence (#6863): the prune dropped an answer older than four minutes and
// kept the record that makes the next touch of the same text skip its send. So
// nobody was asked, the touch waited its whole budget, and the finding was gone
// until the text changed.
describe("an answer the server will not be asked for again (#6863)", () => {
	const AGED_MS = 300_000;
	const BUDGET_MS = 3_000;
	const TEXT = "export const a = 1; // ERROR\n";
	let root: string;
	let trace: string;
	let service: LSPService;
	let caseSeq = 0;

	beforeEach(() => {
		root = realpathSync(dir);
		root = join(root, `held-${++caseSeq}`);
		mkdirSync(root);
		trace = join(root, "trace.log");
		writeFileSync(trace, "");
		vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", String(BUDGET_MS));
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await service.shutdown();
		_setServersForFileForTests(undefined);
	});

	/** A push-only server that publishes one finding for each text it is sent. */
	const server = (
		id: string,
		role: "language" | "auxiliary",
		line: number,
		env: Record<string, string> = {},
	) => ({
		id,
		name: id,
		role,
		extensions: [".ts"],
		idleEviction: "resident" as const,
		root: async () => root,
		spawn: async () => ({
			process: await spawnPushOnly(root, {
				FAKE_LSP_PUSH_DIAGNOSTIC_POSITION: String(line) + ":0",
				FAKE_LSP_TRACE_FILE: trace,
				...env,
			}),
			source: "direct" as const,
		}),
	});
	const primary = server("primary", "language", 0);
	const scanner = server("scanner", "auxiliary", 1);
	const start = (...servers: ReturnType<typeof server>[]) => {
		_setServersForFileForTests(() => servers);
		service = new LSPService();
	};
	const file = (name: string) => {
		const path = join(root, name);
		writeFileSync(path, TEXT);
		return path;
	};
	const ask = async (path: string) => {
		const startedAt = Date.now();
		const result = await service.touchFile(path, TEXT, {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "with-auxiliary",
			auxiliaryServerIds: ["scanner"],
			source: "test-6863",
		});
		return {
			from: (result?.diags ?? []).map((d) => d.serverId).sort(),
			confirmation: result?.confirmation,
			unconfirmed: result?.unconfirmedServerIds,
			waited: Date.now() - startedAt >= BUDGET_MS / 2,
		};
	};
	const age = (ms: number) => {
		const now = Date.now;
		vi.spyOn(Date, "now").mockImplementation(() => now() + ms);
	};
	const sends = (path: string) =>
		readFileSync(trace, "utf8")
			.split("\n")
			.filter(
				(line) =>
					/^recv textDocument\/did(Open|Change) /.test(line) &&
					line.endsWith(pathToFileURL(path).href),
			).length;
	const tracked = () =>
		[
			...(
				service as unknown as {
					state: {
						clients: Map<string, { getTrackedDiagnosticPaths(): string[] }>;
					};
				}
			).state.clients.values(),
		].flatMap((client) => client.getTrackedDiagnosticPaths());

	for (const [name, servers] of [
		["a push-only language server", [primary]],
		["an auxiliary scanner", [primary, scanner]],
	] as const)
		it(`keeps the aged finding of ${name} through the cross-file read`, async () => {
			start(...servers);
			const path = file("a.ts");
			const first = await ask(path);
			expect(first.from).toEqual(servers.map(({ id }) => id));
			const sent = sends(path);
			expect(sent).toBe(servers.length);

			age(AGED_MS);
			// The read itself still reports no row older than its limit.
			expect([...(await service.getAllDiagnostics()).keys()]).toEqual([]);

			expect(await ask(path)).toEqual({ ...first, waited: false });
			expect(sends(path)).toBe(sent);
		}, 30_000);

	it("reports only the fresh client's rows when another client's answer is aged", async () => {
		start(primary, scanner);
		const path = file("a.ts");
		await service.touchFile(path, TEXT, {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			source: "test-6863",
		});
		age(AGED_MS);
		await ask(path);

		const entry = (await service.getAllDiagnostics()).get(
			normalizeMapKey(path),
		);
		expect(entry?.diags.map((d) => d.serverId)).toEqual(["scanner"]);
	}, 30_000);

	it("drops the aged answer of a document the open-document cap closed", async () => {
		vi.stubEnv("PI_LENS_LSP_OPEN_DOCUMENT_CAP", "1");
		start(primary);
		const closed = file("a.ts");
		const open = file("b.ts");
		const first = await ask(closed);
		await ask(open);
		await waitFor(
			() => readFileSync(trace, "utf8").includes("didClose"),
			(seen) => seen,
		);
		expect(tracked()).toHaveLength(2);

		age(AGED_MS);
		await service.getAllDiagnostics();
		expect(tracked()).toEqual([normalizeMapKey(open)]);
		// Its send record went with the close, so the next ask reaches the server.
		expect(await ask(closed)).toEqual(first);
		expect(sends(closed)).toBe(2);
	}, 30_000);

	it("drops the answer of an open document whose file is gone", async () => {
		// This one answers a didChange too, and reports the ERROR in the text.
		start(
			server("primary", "language", 0, {
				FAKE_LSP_PUBLISH_ON_CHANGE: "every",
				FAKE_LSP_PUSH_DIAGNOSTIC_POSITION: "",
			}),
		);
		const path = file("a.ts");
		const first = await ask(path);
		expect(first.from).toEqual(["primary"]);
		rmSync(path);

		await service.getAllDiagnostics();
		expect(tracked()).toEqual([]);

		// A branch switch and back: the same text returns, so it is sent again.
		file("a.ts");
		expect(await ask(path)).toEqual(first);
		expect(sends(path)).toBe(2);
	}, 30_000);
});
