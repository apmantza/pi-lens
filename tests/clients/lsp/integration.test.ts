// flake-shape: real-process-spawn — launchLSP and the initialize handshake run against the real fake server child; that process boundary is the integration subject
/**
 * LSP Integration Tests
 *
 * Tests createLSPClient against a real JSON-RPC fake server over stdio.
 * Validates the full wire protocol: message framing, initialize handshake,
 * request/response round-trips, and shutdown lifecycle.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vitest";
// SHUTDOWN_REQUEST_TIMEOUT_MS is read at MODULE LOAD in client.ts, so the env
// override must land before the static import below evaluates — vi.hoisted
// runs this ahead of every import in the file. Shrinks the "cold start
// shutdown falls back to process kill" test's real wait for a server that
// never replies to the shutdown request; that fake server's ignore branch
// never replies either way, so there's no race and the assertions are
// magnitude-independent.
vi.hoisted(() => {
	process.env.PI_LENS_LSP_SHUTDOWN_TIMEOUT_MS = "150";
});
import {
	killProcessTree,
	createLSPClient,
} from "../../../clients/lsp/client.js";
import { convertLspDiagnostics } from "../../../clients/dispatch/utils/lsp-diagnostics.js";
import { applyWorkspaceEdit } from "../../../clients/lsp/edits.js";
import { launchLSP } from "../../../clients/lsp/launch.js";
import { spawnFakeLspServer } from "../../support/fake-lsp-server.js";
import { removeTempDirSync } from "../test-utils.js";
import { waitFor } from "../interleaving-kit.js";
import { scaledTestTimeout } from "../../support/test-timeout-scale.js";
import { CacheManager } from "../../../clients/cache-manager.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import { registerMutationBridge } from "../../../clients/mutation-bridge.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { readChangesSince } from "../../../clients/project-changes.js";
import { countFileLines } from "../../../clients/read-guard-tool-lines.js";
import { RuntimeCoordinator } from "../../../clients/runtime-coordinator.js";
import { isRecordableProjectPath } from "../../../clients/file-utils.js";

/**
 * How often the rename-echo grace windows look for the notification (#4865).
 * The window's length is a scaled real-clock deadline; this is only the poll
 * cadence inside it, so a loaded runner never shortens the grace.
 */
const OBSERVE_POLL_MS = 25;

describe("LSP Client Integration", () => {
	let client: Awaited<ReturnType<typeof createLSPClient>> | undefined;
	let proc: Awaited<ReturnType<typeof launchLSP>> | undefined;

	beforeEach(async () => {
		proc = await spawnFakeLspServer({
			cwd: process.cwd(),
		});
		client = await createLSPClient({
			serverId: "fake",
			process: proc,
			root: process.cwd(),
		});
	});

	afterEach(async () => {
		if (client) {
			try {
				await client.shutdown();
			} catch {
				/* ignore */
			}
			client = undefined;
		}
		if (proc) {
			try {
				await killProcessTree(proc.process, proc.pid);
			} catch {
				/* ignore */
			}
			proc = undefined;
		}
	});

	it("detects operation capabilities from initialize result", () => {
		const support = client!.getOperationSupport();
		expect(support.definition).toBe(true);
		expect(support.references).toBe(true);
		expect(support.hover).toBe(true);
		expect(support.documentSymbol).toBe(true);
		expect(support.workspaceSymbol).toBe(true);
		expect(support.codeAction).toBe(true);
		expect(support.codeActionResolve).toBe(true);
		expect(support.willRenameFiles).toBe(false);
		expect(support.callHierarchy).toBe(false);
	});

	it("detects pull diagnostics support from object provider", () => {
		const ws = client!.getWorkspaceDiagnosticsSupport();
		expect(ws.advertised).toBe(true);
		expect(ws.mode).toBe("pull");
	});

	it("sends didOpen and tracks the document", async () => {
		const filePath = path.join(process.cwd(), "test.ts");
		await client!.notify.open(filePath, "const x = 1;", "typescript");
		expect(client!.getDiagnostics(filePath)).toEqual([]);
	});

	it("returns document symbols", async () => {
		const filePath = path.join(process.cwd(), "test.ts");
		await client!.notify.open(filePath, "function greet() {}", "typescript");
		const symbols = await client!.documentSymbol(filePath);
		expect(symbols.length).toBeGreaterThanOrEqual(1);
		expect(symbols[0].name).toBe("greet");
		expect(symbols[0].kind).toBe(12); // Function
	});

	it("strips noisy URL lines from pulled diagnostics", async () => {
		const filePath = path.join(process.cwd(), "test.ts");
		await client!.notify.open(filePath, "oops();", "typescript");
		await client!.waitForDiagnostics(filePath, 1000);

		const diagnostics = client!.getDiagnostics(filePath);
		expect(diagnostics).toHaveLength(1);
		expect(diagnostics[0].message).toBe("actual diagnostic");
	});

	it("returns hover info", async () => {
		const filePath = path.join(process.cwd(), "test.ts");
		await client!.notify.open(filePath, "const message = 'hi';", "typescript");
		const hover = await client!.hover(filePath, 0, 6);
		expect(hover).not.toBeNull();
		expect(hover!.contents).toBeDefined();
	});

	it("returns definition location", async () => {
		const filePath = path.join(process.cwd(), "test.ts");
		await client!.notify.open(filePath, "const x = 1;", "typescript");
		const locations = await client!.definition(filePath, 0, 6);
		expect(locations.length).toBeGreaterThanOrEqual(1);
		expect(locations[0].range).toBeDefined();
	});

	it("returns references", async () => {
		const filePath = path.join(process.cwd(), "test.ts");
		await client!.notify.open(
			filePath,
			"const x = 1; console.log(x);",
			"typescript",
		);
		const refs = await client!.references(filePath, 0, 6);
		expect(refs.length).toBeGreaterThanOrEqual(1);
	});

	it("returns workspace symbols", async () => {
		const symbols = await client!.workspaceSymbol("greet");
		expect(symbols.length).toBeGreaterThanOrEqual(1);
	});

	it("resolves lightweight code actions before returning them", async () => {
		const filePath = path.join(process.cwd(), "test.ts");
		await client!.notify.open(filePath, "greet();", "typescript");
		const actions = await client!.codeAction(filePath, 0, 0, 0, 5);

		expect(actions).toHaveLength(1);
		expect(actions?.[0].title).toBe("Replace greeting");
		expect(actions?.[0].edit).toBeDefined();
	});

	it("finds nested symbol via document symbol children", async () => {
		const filePath = path.join(process.cwd(), "test.ts");
		await client!.notify.open(
			filePath,
			"function greet() { const message = 'hi'; }",
			"typescript",
		);
		const symbols = await client!.documentSymbol(filePath);
		// Fake server returns 'greet' with a child 'message'
		const greet = symbols.find((s) => s.name === "greet");
		expect(greet).toBeDefined();
		expect(greet!.children?.length).toBeGreaterThanOrEqual(1);
		expect(greet!.children![0].name).toBe("message");
	});

	it("advertises executeCommand commands from initialize", () => {
		expect(client!.getAdvertisedCommands().sort()).toEqual([
			"fake.applyEdit",
			"fake.applyEditDeferred",
			"fake.doThing",
			"fake.releaseDeferredApplyEdit",
		]);
	});

	it("runs an advertised command via executeCommand", async () => {
		const res = await client!.executeCommand("fake.doThing");
		expect(res.executed).toBe(true);
		expect(res.result).toEqual({ ran: "fake.doThing" });
	});

	it("refuses an unadvertised command without sending it", async () => {
		const res = await client!.executeCommand("evil.command");
		expect(res.executed).toBe(false);
		expect(res.reason).toContain("not advertised");
	});

	it("applies a server-initiated edit solicited during executeCommand", async () => {
		const file = path.join(
			process.cwd(),
			`.lsp-exec-${process.pid}-${Date.now()}.ts`,
		);
		fs.writeFileSync(file, "hello world", "utf-8");
		try {
			const res = await client!.executeCommand("fake.applyEdit", [
				pathToFileURL(file).href,
			]);
			expect(res.executed).toBe(true);
			expect((res.result as { applied?: boolean }).applied).toBe(true);
			// The gate (serverEditsAllowed) was open during the call, so the edit landed.
			expect(fs.readFileSync(file, "utf-8")).toBe("EDITED world");
		} finally {
			fs.rmSync(file, { force: true });
		}
	});

	it("shuts down gracefully", async () => {
		expect(client!.isAlive()).toBe(true);
		await client!.shutdown();
		expect(client!.isAlive()).toBe(false);
	});
});

describe("LSP Client Integration — nested capability gates (#1971)", () => {
	const capabilityCases = [
		{ name: "absent", env: {}, supported: false },
		{ name: "false", env: { FAKE_LSP_WILL_RENAME: "false" }, supported: false },
		{
			name: "malformed",
			env: { FAKE_LSP_WILL_RENAME: "malformed" },
			supported: false,
		},
		{
			name: "object without filters",
			env: { FAKE_LSP_WILL_RENAME: "empty-object" },
			supported: false,
		},
		{ name: "present", env: { FAKE_LSP_WILL_RENAME: "true" }, supported: true },
	] as const;

	it.each(capabilityCases)(
		"sends workspace/willRenameFiles only when nested capability is $name",
		async ({ env, supported }) => {
			const proc = await spawnFakeLspServer({
				cwd: process.cwd(),
				env: {
					...process.env,
					...env,
					FAKE_LSP_ECHO_REQUEST_METHODS: "1",
				},
			});
			const client = await createLSPClient({
				serverId: "fake-rename-capability",
				process: proc,
				root: process.cwd(),
			});
			const received: string[] = [];
			client.connection.onNotification(
				"$/test/requestReceived",
				(params: { method: string }) => {
					received.push(params.method);
				},
			);
			try {
				const result = await client.willRenameFiles(
					path.join(process.cwd(), "old.ts"),
					path.join(process.cwd(), "new.ts"),
				);
				await new Promise((resolve) => setImmediate(resolve));
				expect(client.getOperationSupport().willRenameFiles).toBe(supported);
				expect(result).toBeNull();
				expect(received).toEqual(
					supported ? ["workspace/willRenameFiles"] : [],
				);
			} finally {
				await client.shutdown();
				await killProcessTree(proc.process, proc.pid);
			}
		},
	);

	it(
		"sends didRenameFiles only when didRename is registered and filters match",
		async () => {
			const cases: Array<{
				name: string;
				env: Record<string, string>;
				sent: boolean;
			}> = [
				{
					name: "not registered",
					env: {},
					sent: false,
				},
				{
					name: "registered with matching glob",
					env: { FAKE_LSP_DID_RENAME: "true" },
					sent: true,
				},
				{
					name: "registered but glob excludes the paths",
					env: {
						FAKE_LSP_DID_RENAME: "true",
						FAKE_LSP_DID_RENAME_GLOB: "**/*.go",
					},
					sent: false,
				},
			];

			for (const { name, env, sent } of cases) {
				const proc = await spawnFakeLspServer({
					cwd: process.cwd(),
					env: {
						...process.env,
						...env,
						FAKE_LSP_WILL_RENAME: "true",
						FAKE_LSP_ECHO_NOTIFY_METHODS: "1",
					},
				});
				const client = await createLSPClient({
					serverId: "fake-did-rename-capability",
					process: proc,
					root: process.cwd(),
				});
				const notified: string[] = [];
				client.connection.onNotification(
					"$/test/notifyReceived",
					(params: { method: string }) => {
						notified.push(params.method);
					},
				);
				try {
					await client.notify.open(
						path.join(process.cwd(), "doc.ts"),
						"greet();",
						"typescript",
					);
					notified.length = 0;
					await client.didRenameFiles(
						path.join(process.cwd(), "old.ts"),
						path.join(process.cwd(), "new.ts"),
					);
					// A notification has no awaitable reply, so the echo's stdio
					// round-trip needs several event-loop turns — a single
					// setImmediate yield cannot cover it. Poll until the echo
					// arrives; for the negative cases, give the pipe a bounded
					// grace window before asserting nothing was sent.
					const graceMs = sent ? 5000 : 500;
					// Shape 86 (#4865): the grace was counted in `graceMs / 25` sleeps,
					// so the window a loaded runner actually gave the stdio round-trip was
					// whatever those laps cost. The length is now a scaled real-clock
					// deadline; the negative case still waits the whole grace out.
					const graceEndsAt = Date.now() + scaledTestTimeout(graceMs);
					while (
						Date.now() < graceEndsAt &&
						!notified.includes("workspace/didRenameFiles")
					) {
						await new Promise((r) => setTimeout(r, OBSERVE_POLL_MS));
					}
					// Support reflects REGISTRATION at initialize time (a static
					// capability fact); the per-path FILTER decision happens at
					// send time, so the glob case suppresses the send without
					// un-advertising support.
					expect(client.getOperationSupport().didRenameFiles, name).toBe(
						env.FAKE_LSP_DID_RENAME === "true",
					);
					expect(notified.includes("workspace/didRenameFiles"), name).toBe(
						sent,
					);
				} finally {
					await client.shutdown();
					await killProcessTree(proc.process, proc.pid);
				}
			}
		},
		// Three real server launches plus a bounded echo round-trip; generous, and
		// above the scaled grace window (#4983) so a regression fails on an
		// ASSERTION, not this timeout.
		scaledTestTimeout(20_000),
	);

	it(
		"applies willRename filter matching before sending the preflight request",
		async () => {
			const cases = [
				{ glob: undefined as string | undefined, sent: true },
				{ glob: "**/*.ts", sent: true },
				{ glob: "**/*.go", sent: false },
			] as const;

			for (const { glob, sent } of cases) {
				const proc = await spawnFakeLspServer({
					cwd: process.cwd(),
					env: {
						...process.env,
						FAKE_LSP_WILL_RENAME: "true",
						...(glob ? { FAKE_LSP_WILL_RENAME_GLOB: glob } : {}),
						FAKE_LSP_ECHO_REQUEST_METHODS: "1",
					},
				});
				const client = await createLSPClient({
					serverId: "fake-will-rename-filter",
					process: proc,
					root: process.cwd(),
				});
				const received: string[] = [];
				client.connection.onNotification(
					"$/test/requestReceived",
					(params: { method: string }) => {
						received.push(params.method);
					},
				);
				try {
					const result = await client.willRenameFiles(
						path.join(process.cwd(), "old.ts"),
						path.join(process.cwd(), "new.ts"),
					);
					// Same bounded-poll rationale as the didRename matrix above: the
					// echo notification rides the stdio round-trip and can land after
					// one event-loop turn under load.
					const graceMs = sent ? 5000 : 500;
					// Shape 86 (#4865): same conversion as the didRename window above --
					// a scaled real-clock deadline, polled at the same cadence.
					const graceEndsAt = Date.now() + scaledTestTimeout(graceMs);
					while (
						Date.now() < graceEndsAt &&
						!received.includes("workspace/willRenameFiles")
					) {
						await new Promise((r) => setTimeout(r, OBSERVE_POLL_MS));
					}
					expect(result, `glob=${glob ?? "default"}`).toBeNull();
					expect(
						received.includes("workspace/willRenameFiles"),
						`glob=${glob ?? "default"}`,
					).toBe(sent);
				} finally {
					await client.shutdown();
					await killProcessTree(proc.process, proc.pid);
				}
			}
		},
		// Above the scaled grace window (#4983); see the didRename case above.
		scaledTestTimeout(20_000),
	);

	it("honors complete file-operation filters on the protocol wire", async () => {
		const tempRoot = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-pi-lsp-rename-filter-"),
		);
		const oldFile = path.join(tempRoot, "OLD.TS");
		const newFile = path.join(tempRoot, "NEW.TS");
		const oldFolder = path.join(tempRoot, "old-folder");
		const newFolder = path.join(tempRoot, "new-folder");
		const nestedDir = path.join(tempRoot, "a", "b");
		const nestedOldFile = path.join(nestedDir, "old.ts");
		const nestedNewFile = path.join(nestedDir, "new.ts");
		fs.writeFileSync(oldFile, "export {};\n");
		fs.mkdirSync(oldFolder);
		fs.mkdirSync(nestedDir, { recursive: true });
		fs.writeFileSync(nestedOldFile, "export {};\n");

		const filter = (
			glob: unknown,
			extra: Record<string, unknown> = {},
		): Record<string, unknown> => ({
			scheme: "file",
			pattern: { glob, ...extra },
		});
		const cases: Array<{
			name: string;
			filters: unknown;
			oldPath?: string;
			newPath?: string;
			oldUri?: string;
			newUri?: string;
			sent: boolean;
			registered?: boolean;
			/** Default: `will` only. Both operations ask one filter matcher. */
			operations?: ReadonlyArray<"will" | "did">;
		}> = [
			{
				name: "mixed filters match when one complete filter matches",
				filters: [
					filter("**/*.go"),
					filter("**/*.ts", { options: { ignoreCase: true } }),
				],
				sent: true,
				operations: ["will", "did"],
			},
			{
				name: "ignoreCase defaults to false independent of host",
				filters: [filter("**/*.ts")],
				sent: false,
				operations: ["will", "did"],
			},
			{
				name: "basename does not widen a nested path glob",
				filters: [filter("*.ts")],
				oldPath: nestedOldFile,
				newPath: nestedNewFile,
				sent: false,
			},
			{
				name: "folder kind matches a probed folder",
				filters: [filter("**/old-folder", { matches: "folder" })],
				oldPath: oldFolder,
				newPath: newFolder,
				sent: true,
				operations: ["will", "did"],
			},
			{
				name: "file kind rejects a probed folder",
				filters: [filter("**/old-folder", { matches: "file" })],
				oldPath: oldFolder,
				newPath: newFolder,
				sent: false,
			},
			{
				name: "unsupported URI scheme fails closed",
				filters: [{ scheme: "untitled", pattern: { glob: "**/*.ts" } }],
				oldUri: "untitled:///OLD.TS",
				newUri: "untitled:///NEW.TS",
				sent: false,
				operations: ["did"],
			},
			{
				name: "unsupported wire URI scheme fails closed without filter scheme",
				filters: [{ pattern: { glob: "**/*.ts" } }],
				oldUri: "vscode-vfs://host/old.ts",
				newUri: "vscode-vfs://host/new.ts",
				sent: false,
				operations: ["did"],
			},
			{
				name: "omitted scheme matches a supported file URI",
				filters: [{ pattern: { glob: "**/*.TS" } }],
				sent: true,
			},
			{
				name: "empty scheme is malformed",
				filters: [{ scheme: "", pattern: { glob: "**/*.TS" } }],
				sent: false,
				registered: false,
			},
			{
				name: "invalid matches value is malformed",
				filters: [filter("**/*.TS", { matches: "document" })],
				sent: false,
				registered: false,
			},
			{
				name: "invalid options are malformed",
				filters: [filter("**/*.TS", { options: { ignoreCase: "yes" } })],
				sent: false,
				registered: false,
			},
		];
		let symlinkPaths: { oldPath: string; newPath: string } | undefined;
		try {
			const oldLink = path.join(tempRoot, "old-link");
			const newLink = path.join(tempRoot, "new-link");
			fs.symlinkSync(oldFolder, oldLink, "junction");
			symlinkPaths = { oldPath: oldLink, newPath: newLink };
		} catch {
			// Symlink-specific coverage is omitted when the platform denies creation;
			// the non-symlink protocol matrix still runs below.
		}
		if (symlinkPaths) {
			cases.push({
				name: "matches file treats a directory symlink as the renamed entity",
				filters: [filter("**/old-link", { matches: "file" })],
				...symlinkPaths,
				sent: true,
			});
		}

		try {
			for (const operation of ["will", "did"] as const) {
				for (const testCase of cases) {
					if (!(testCase.operations ?? ["will"]).includes(operation)) continue;
					const envKey =
						operation === "will"
							? "FAKE_LSP_WILL_RENAME_FILTERS"
							: "FAKE_LSP_DID_RENAME_FILTERS";
					const launched = await spawnFakeLspServer({
						cwd: tempRoot,
						env: {
							...process.env,
							FAKE_LSP_WILL_RENAME: "true",
							FAKE_LSP_DID_RENAME: "true",
							[envKey]: JSON.stringify(testCase.filters),
							...(operation === "will"
								? { FAKE_LSP_ECHO_REQUEST_METHODS: "1" }
								: { FAKE_LSP_ECHO_NOTIFY_METHODS: "1" }),
						},
					});
					const filteredClient = await createLSPClient({
						serverId: `fake-${operation}-${testCase.name}`,
						process: launched,
						root: tempRoot,
					});
					const received: string[] = [];
					filteredClient.connection.onNotification(
						operation === "will"
							? "$/test/requestReceived"
							: "$/test/notifyReceived",
						(params: { method: string }) => {
							received.push(params.method);
						},
					);
					try {
						expect(
							filteredClient.getOperationSupport()[
								operation === "will" ? "willRenameFiles" : "didRenameFiles"
							],
							`${operation}: ${testCase.name} registration`,
						).toBe(testCase.registered ?? true);
						const oldPath = testCase.oldPath ?? oldFile;
						const newPath = testCase.newPath ?? newFile;
						if (operation === "will") {
							await filteredClient.willRenameFiles(oldPath, newPath);
						} else {
							await filteredClient.didRenameFiles(
								oldPath,
								newPath,
								testCase.oldUri,
								testCase.newUri,
							);
						}
						const method = `workspace/${operation}RenameFiles`;
						const graceMs = testCase.sent ? 5000 : 300;
						// Shape 86 (#4865): same conversion as the two windows above.
						const graceEndsAt = Date.now() + scaledTestTimeout(graceMs);
						while (Date.now() < graceEndsAt && !received.includes(method)) {
							await new Promise((resolve) =>
								setTimeout(resolve, OBSERVE_POLL_MS),
							);
						}
						expect(
							received.includes(method),
							`${operation}: ${testCase.name}`,
						).toBe(testCase.sent);
					} finally {
						await filteredClient.shutdown();
						await killProcessTree(launched.process, launched.pid);
					}
				}
			}
		} finally {
			removeTempDirSync(tempRoot);
		}
	}, 60_000);

	const resolveCases = [
		{
			name: "absent",
			env: { FAKE_LSP_NO_CODE_ACTION_RESOLVE: "1" },
			supported: false,
		},
		{
			name: "false",
			env: { FAKE_LSP_CODE_ACTION_PROVIDER: "false" },
			supported: false,
		},
		{
			name: "malformed",
			env: { FAKE_LSP_CODE_ACTION_PROVIDER: "malformed" },
			supported: false,
		},
		{ name: "present", env: {}, supported: true },
	] as const;

	it.each(resolveCases)(
		"sends codeAction/resolve only when resolveProvider is $name",
		async ({ env, supported }) => {
			const proc = await spawnFakeLspServer({
				cwd: process.cwd(),
				env: {
					...process.env,
					...env,
					FAKE_LSP_ECHO_REQUEST_METHODS: "1",
				},
			});
			const client = await createLSPClient({
				serverId: "fake-code-action-capability",
				process: proc,
				root: process.cwd(),
			});
			const received: string[] = [];
			client.connection.onNotification(
				"$/test/requestReceived",
				(params: { method: string }) => {
					received.push(params.method);
				},
			);
			try {
				const filePath = path.join(process.cwd(), "resolve.ts");
				await client.notify.open(filePath, "greet();", "typescript");
				const actions = await client.codeAction(filePath, 0, 0, 0, 5);
				await new Promise((resolve) => setImmediate(resolve));
				expect(client.getOperationSupport().codeActionResolve).toBe(supported);
				if (supported) expect(actions?.[0]?.edit).toBeDefined();
				else expect(actions?.[0]?.edit).toBeUndefined();
				expect(received).toEqual(
					supported
						? ["textDocument/codeAction", "codeAction/resolve"]
						: ["textDocument/codeAction"],
				);
			} finally {
				await client.shutdown();
				await killProcessTree(proc.process, proc.pid);
			}
		},
	);
});

describe("LSP Client Integration — the pull capability (#6014)", () => {
	// One spawned fake per case, with the shape's env; the client under test
	// is the real one, over the real wire.
	async function startClient(
		env: Record<string, string>,
		serverId = "fake-pull-capability",
	) {
		const proc = await spawnFakeLspServer({
			cwd: process.cwd(),
			env: { ...process.env, ...env },
		});
		const client = await createLSPClient({
			serverId,
			process: proc,
			root: process.cwd(),
		});
		onTestFinished(async () => {
			await client.shutdown().catch(() => undefined);
			await killProcessTree(proc.process, proc.pid).catch(() => undefined);
		});
		return client;
	}

	// Recurrence: #6014. vscode-json-language-server 1.3.4 (and css, html and
	// svelte-language-server) advertise `diagnosticProvider` and answer every
	// pull with -32601 unless the client declares `textDocument.diagnostic`;
	// the edit then waited on a push 500 ms later, or on the deadline.
	it("a server that pulls only for a declared capability answers the wait by pull", async () => {
		const client = await startClient({
			FAKE_LSP_PULL_NEEDS_CLIENT_CAPABILITY: "1",
		});
		const filePath = path.join(process.cwd(), "pull-capability.json");
		await client.notify.open(filePath, '{ "a": }\n', "json");

		const outcome = await client.waitForDiagnostics(filePath, 3_000);

		expect(outcome).toBe("answered");
		expect(client.getWorkspaceDiagnosticsSupport().mode).toBe("pull");
		expect(client.getDiagnostics(filePath).map((d) => d.message)).toEqual([
			"actual diagnostic",
		]);
	});

	// Recurrence: pyright 1.1.414 registers `textDocument/diagnostic` only
	// under `dynamicRegistration`; without it the server stays on its versioned
	// publish 250 ms after the change.
	it("a server that registers pull dynamically does so for the declared capability", async () => {
		const client = await startClient({
			FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
			FAKE_LSP_REGISTER_PULL_DYNAMICALLY: "1",
		});

		const support = await waitFor(
			() => client.getWorkspaceDiagnosticsSupport(),
			(s) => s.mode === "pull",
			{ timeoutMs: 3_000 },
		).catch(() => client.getWorkspaceDiagnosticsSupport());

		expect(support).toMatchObject({
			mode: "pull",
			diagnosticProviderKind: "dynamic",
		});
	});

	// Recurrence: #6073. csharp-ls 0.28.0 registers its pull about 50 ms after
	// `initialize` and never publishes. The case above waits for mode pull
	// first; a wait already armed as a push wait never read the mode again, sent
	// no pull and ran out its whole budget on the first C# check of a session.
	async function waitAcrossRegistration(
		env: Record<string, string>,
		text: string,
	) {
		const client = await startClient({
			FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
			FAKE_LSP_ECHO_REQUEST_METHODS: "1",
			...env,
		});
		const pulls: string[] = [];
		client.connection.onNotification(
			"$/test/requestReceived",
			(params: { method: string }) => {
				if (params.method === "textDocument/diagnostic")
					pulls.push(params.method);
			},
		);
		const filePath = path.join(process.cwd(), "pull-registered-late.cs");
		await client.notify.open(filePath, text, "csharp");
		expect(client.getWorkspaceDiagnosticsSupport().mode).toBe("push-only");
		const wait = client.waitForDiagnostics(filePath, 3_000);
		await client.connection.sendNotification("$/test/registerPull");
		const outcome = await wait;
		return {
			outcome,
			pulls: pulls.length,
			messages: client.getDiagnostics(filePath).map((d) => d.message),
		};
	}

	it("a pull registered after the wait is armed answers that wait", async () => {
		expect(await waitAcrossRegistration({}, "int x = a;\n")).toEqual({
			outcome: "answered",
			pulls: 1,
			messages: ["actual diagnostic"],
		});
	});

	// The false-clean side of #6073: the woken wait takes the pull path's own
	// readiness gate (#5487), so the empty report of a server that announced it
	// is loading is held, and the finding of the loaded server is the answer.
	it("a woken wait holds the empty pull of a server that is still loading", async () => {
		const result = await waitAcrossRegistration(
			{ FAKE_LSP_LOADING_MS: "400" },
			"int x = a;\n",
		);

		expect(result.outcome).toBe("answered");
		expect(result.messages).toEqual(["actual diagnostic"]);
	});

	// Recurrence: #6014. A refusal was dropped without a trace and re-pulled on
	// every edit: the server reads push-only after its first refusal, the next
	// wait sends no pull, and the ledger counts it.
	it("a server that refuses the pull is a push server after its first refusal", async () => {
		resetDegradationLedger();
		const client = await startClient({
			FAKE_LSP_RESPOND_PULL_WITH: "-32601",
			FAKE_LSP_ECHO_REQUEST_METHODS: "1",
		});
		const received: string[] = [];
		client.connection.onNotification(
			"$/test/requestReceived",
			(params: { method: string }) => {
				received.push(params.method);
			},
		);
		const filePath = path.join(process.cwd(), "pull-refused.json");
		await client.notify.open(filePath, '{ "a": 1 }\n', "json");

		const first = await client.waitForDiagnostics(filePath, 400);
		const second = await client.waitForDiagnostics(filePath, 400);

		expect([first, second]).toEqual(["deadline-expired", "deadline-expired"]);
		expect(client.getWorkspaceDiagnosticsSupport()).toMatchObject({
			mode: "push-only",
			diagnosticProviderKind: "refused",
		});
		expect(
			received.filter((method) => method === "textDocument/diagnostic"),
		).toEqual(["textDocument/diagnostic"]);
		expect(
			getDegradationSummary().find((g) => g.kind === "lsp-pull-failed")?.count,
		).toBe(1);
		resetDegradationLedger();
	});

	// Recurrence: #6014 remainder. `characterize-lsp` wrote `pull` for a server
	// whose pulls only ever timed out, because `mode` reads the advertised
	// capability. The outcome field separates a pull that answered from one
	// that was only advertised.
	it("reads no pull outcome before a pull, and answered after one stores a report", async () => {
		const client = await startClient({
			FAKE_LSP_PULL_NEEDS_CLIENT_CAPABILITY: "1",
		});
		expect(client.getWorkspaceDiagnosticsSupport().pullOutcome).toBeUndefined();
		const filePath = path.join(process.cwd(), "pull-outcome-answered.json");
		await client.notify.open(filePath, '{ "a": }\n', "json");

		await client.waitForDiagnostics(filePath, 3_000);

		expect(client.getWorkspaceDiagnosticsSupport()).toMatchObject({
			mode: "pull",
			pullOutcome: "answered",
		});
	});

	// Recurrence: #6014 review r1 F4. A project-wide `workspace/diagnostic`
	// timeout is no document pull: the matrix claims what the document pulls
	// did, so it must not read `failed` for a server that was never asked one.
	it("a timed-out workspace pull leaves the document pull outcome unread", async () => {
		const client = await startClient({
			FAKE_LSP_WORKSPACE_DIAGNOSTICS: "1",
			FAKE_LSP_HANG_METHODS: "workspace/diagnostic",
		});

		const result = await client.requestWorkspaceDiagnostics(600);

		expect(result).toBeUndefined();
		expect(client.getWorkspaceDiagnosticsSupport().pullOutcome).toBeUndefined();
	});

	it("a server whose pulls only time out keeps mode pull and reads failed", async () => {
		const client = await startClient({
			FAKE_LSP_HANG_METHODS: "textDocument/diagnostic",
		});
		const filePath = path.join(process.cwd(), "pull-outcome-timeout.json");
		await client.notify.open(filePath, '{ "a": 1 }\n', "json");

		await client.waitForDiagnostics(filePath, 400);

		expect(client.getWorkspaceDiagnosticsSupport()).toMatchObject({
			mode: "pull",
			pullOutcome: "failed",
		});
	});

	// #6232: a ServerCancelled pull that asks to be retriggered was folded into
	// "empty response", recorded as a pull failure, and never re-asked.
	async function startServerCancelled(
		pulls: string[],
		serverId = "typescript",
	) {
		resetDegradationLedger();
		const client = await startClient(
			{
				FAKE_LSP_WIRE_SCRIPT: JSON.stringify({ pulls }),
				FAKE_LSP_ECHO_REQUEST_METHODS: "1",
			},
			serverId,
		);
		const sent: string[] = [];
		client.connection.onNotification(
			"$/test/requestReceived",
			(params: { method: string }) => {
				if (params.method === "textDocument/diagnostic")
					sent.push(params.method);
			},
		);
		const filePath = path.join(process.cwd(), "pull-retrigger.json");
		await client.notify.open(filePath, '{ "a": }\n', "json");
		return { client, sent, filePath };
	}

	it("re-asks a pull cancelled with retriggerRequest true and stores the report", async () => {
		const { client, sent, filePath } = await startServerCancelled([
			"cancel",
			"finding",
		]);

		const outcome = await client.waitForDiagnostics(filePath, 3_000, {
			pullOnly: true,
		});

		expect(outcome).toBe("answered");
		expect(sent).toHaveLength(2);
		expect(client.getDiagnostics(filePath).map((d) => d.message)).toEqual([
			"scripted finding",
		]);
		expect(
			getDegradationSummary().find((g) => g.kind === "lsp-pull-failed"),
		).toBeUndefined();
	});

	it("ends unavailable with no re-ask or pull-failure record when retriggerRequest is false", async () => {
		const { client, sent, filePath } = await startServerCancelled([
			"cancel-false",
			"finding",
		]);

		const outcome = await client.waitForDiagnostics(filePath, 3_000, {
			pullOnly: true,
		});

		expect(outcome).toBe("deadline-expired");
		expect(sent).toHaveLength(1);
		expect(client.getWorkspaceDiagnosticsSupport().pullOutcome).toBeUndefined();
		expect(
			getDegradationSummary().find((g) => g.kind === "lsp-pull-failed"),
		).toBeUndefined();
	});

	it("a second cancel does not loop", async () => {
		const { client, sent, filePath } = await startServerCancelled([
			"cancel",
			"cancel",
			"finding",
		]);

		const outcome = await client.waitForDiagnostics(filePath, 3_000, {
			pullOnly: true,
		});

		expect(outcome).toBe("deadline-expired");
		expect(sent).toHaveLength(2);
		expect(
			getDegradationSummary().find((g) => g.kind === "lsp-pull-failed")?.count,
		).toBe(1);
	});

	it("defaults retriggerRequest to true when ServerCancelled carries no data", async () => {
		const { client, sent, filePath } = await startServerCancelled([
			"cancel-no-data",
			"finding",
		]);

		const outcome = await client.waitForDiagnostics(filePath, 3_000, {
			pullOnly: true,
		});

		expect(outcome).toBe("answered");
		expect(sent).toHaveLength(2);
		expect(
			getDegradationSummary().find((g) => g.kind === "lsp-pull-failed"),
		).toBeUndefined();
	});

	// #6232 F3: LSP 3.18 DiagnosticServerCancellationData applies to
	// workspace/diagnostic too; one retrigger rule serves both pull sites.
	async function startWorkspaceCancelled(workspacePulls: string[]) {
		resetDegradationLedger();
		const target = path.join(process.cwd(), "workspace-retrigger.ts");
		const client = await startClient(
			{
				FAKE_LSP_WORKSPACE_DIAGNOSTICS: "1",
				FAKE_LSP_WORKSPACE_DIAGNOSTIC_URI: pathToFileURL(target).href,
				FAKE_LSP_ECHO_REQUEST_METHODS: "1",
				FAKE_LSP_WIRE_SCRIPT: JSON.stringify({ workspacePulls }),
			},
			"typescript",
		);
		const sent: string[] = [];
		client.connection.onNotification(
			"$/test/requestReceived",
			(params: { method: string }) => {
				if (params.method === "workspace/diagnostic") sent.push(params.method);
			},
		);
		return { client, sent, target };
	}

	it("re-asks a workspace pull cancelled with retriggerRequest true and stores the report", async () => {
		const { client, sent, target } = await startWorkspaceCancelled([
			"cancel",
			"finding",
		]);

		const result = await client.requestWorkspaceDiagnostics(3_000);

		expect(sent).toHaveLength(2);
		expect(result?.map((entry) => entry.filePath)).toEqual([target]);
		expect(
			getDegradationSummary().find((g) => g.kind === "lsp-pull-failed"),
		).toBeUndefined();
	});
});

describe("LSP Client Integration — cold start", () => {
	it("rejects when fake server exits immediately", async () => {
		// Pass invalid args to make the process crash on startup
		await expect(
			launchLSP(process.execPath, ["--nonexistent-flag"], {
				cwd: process.cwd(),
				// Node's own startup plus the bad-flag exit takes ~47ms on this
				// host, racing the 50ms default window under load; match the
				// bad-binary test's explicit 500ms window.
				startupFailureWindowMs: 500,
			}),
		).rejects.toThrow();
	});

	it("shutdown falls back to process kill when server ignores shutdown", async () => {
		const proc = await spawnFakeLspServer({
			cwd: process.cwd(),
			env: { ...process.env, FAKE_LSP_IGNORE_SHUTDOWN: "1" },
		});
		const client = await createLSPClient({
			serverId: "fake",
			process: proc,
			root: process.cwd(),
		});

		await expect(client.shutdown()).resolves.toBeUndefined();
		expect(client.isAlive()).toBe(false);
	});
});

describe("LSP Client Integration — UTF-8 position encoding (#269)", () => {
	const prevEnv = process.env.FAKE_LSP_POSITION_ENCODING;
	let proc: Awaited<ReturnType<typeof launchLSP>> | undefined;
	let client: Awaited<ReturnType<typeof createLSPClient>> | undefined;
	let tmpDir: string;
	let filePath: string;
	// 'value' begins at UTF-16 char 13 but UTF-8 byte 14 (é is 2 bytes).
	const SRC = "const café = value;\n";

	beforeEach(async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-posenc-"));
		filePath = path.join(tmpDir, "a.ts");
		fs.writeFileSync(filePath, SRC); // toWirePosition reads the line from disk
		proc = await spawnFakeLspServer({
			cwd: process.cwd(),
			env: {
				...process.env,
				FAKE_LSP_POSITION_ENCODING: "utf-8",
				// #6351: stamp resolved codeAction and rename edits with the
				// current open document version.
				FAKE_LSP_CODE_ACTION_EDIT_VERSION: "current",
				FAKE_LSP_RENAME: "1",
				FAKE_LSP_RENAME_VERSION: "current",
			},
		});
		client = await createLSPClient({
			serverId: "fake-utf8",
			process: proc,
			root: tmpDir,
		});
	});

	afterEach(async () => {
		try {
			if (client) await client.shutdown();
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
		removeTempDirSync(tmpDir);
		if (prevEnv === undefined) delete process.env.FAKE_LSP_POSITION_ENCODING;
		else process.env.FAKE_LSP_POSITION_ENCODING = prevEnv;
	});

	it("sends a UTF-8 byte offset (not the raw UTF-16 offset) when the server negotiates utf-8", async () => {
		await client!.notify.open(filePath, SRC, "typescript");
		// 'value' is at UTF-16 char 13; the fake echoes back the position it received.
		const locations = await client!.definition(filePath, 0, 13);
		expect(locations.length).toBeGreaterThanOrEqual(1);
		const sentChar = locations[0].range.start.character;
		// The é before the offset costs one extra UTF-8 byte, so 13 → 14.
		expect(sentChar).toBe(Buffer.byteLength("const café = ", "utf8"));
		expect(sentChar).toBe(14);
		expect(sentChar).toBeGreaterThan(13);
	});

	// #6351: a utf-8 server's resolved codeAction edit stamped with the
	// current open version must pass the version preflight and apply.
	it("applies a utf-8 codeAction edit stamped with the open document version", async () => {
		await client!.notify.open(filePath, SRC, "typescript");
		const actions = await client!.codeAction(filePath, 0, 0, 0, 5);
		expect(actions?.[0]?.edit).toBeDefined();
		await applyWorkspaceEdit(actions![0].edit!, tmpDir);
		expect(fs.readFileSync(filePath, "utf-8")).toBe("hello café = value;\n");
	});

	it("applies a utf-8 rename edit stamped with the open document version", async () => {
		const renameSrc = "const value = value;\n";
		fs.writeFileSync(filePath, renameSrc);
		await client!.notify.open(filePath, renameSrc, "typescript");
		const edit = await client!.rename(filePath, 0, 6, "renamed");
		expect(edit).not.toBeNull();
		await applyWorkspaceEdit(edit!, tmpDir);
		expect(fs.readFileSync(filePath, "utf-8")).toBe(
			"const renamed = renamed;\n",
		);
	});
});

describe("LSP Client Integration — inbound diagnostic position encoding (#6233)", () => {
	// 'value' begins at UTF-16 char 13 but UTF-8 byte 14 (é is 2 bytes).
	const SRC = "const café = value;\n";
	let proc: Awaited<ReturnType<typeof launchLSP>> | undefined;
	let client: Awaited<ReturnType<typeof createLSPClient>> | undefined;
	let tmpDir: string;
	let filePath: string;

	async function start(
		env: Record<string, string>,
	): Promise<Awaited<ReturnType<typeof createLSPClient>>> {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6233-"));
		filePath = path.join(tmpDir, "a.ts");
		fs.writeFileSync(filePath, SRC); // the ingest conversion reads the line from disk
		proc = await spawnFakeLspServer({
			cwd: process.cwd(),
			env: { ...process.env, ...env },
		});
		client = await createLSPClient({
			serverId: "fake-6233",
			process: proc,
			root: process.cwd(),
		});
		return client;
	}

	afterEach(async () => {
		try {
			if (client) await client.shutdown();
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
		removeTempDirSync(tmpDir);
	});

	it("stores a UTF-8 server's published range as the UTF-16 column", async () => {
		const c = await start({
			FAKE_LSP_POSITION_ENCODING: "utf-8",
			FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
			// The server's own UTF-8 byte offset of 'value'.
			FAKE_LSP_PUSH_DIAGNOSTIC_POSITION: "0:14",
		});
		await c.notify.open(filePath, SRC, "typescript");
		await c.waitForDiagnostics(filePath, 5000);

		const stored = c.getDiagnostics(filePath);
		expect(stored).toHaveLength(1);
		// The stored range is UTF-16: 'value' sits at UTF-16 offset 13.
		expect(stored[0].range.start.character).toBe(13);
		expect(stored[0].range.end.character).toBe(14);
		// The user-facing column is the UTF-16 column, not the raw wire offset.
		expect(convertLspDiagnostics(stored, filePath)[0].column).toBe(14);
	});

	it("sends the server's UTF-8 offset on codeAction, not a doubly shifted column", async () => {
		const c = await start({
			FAKE_LSP_POSITION_ENCODING: "utf-8",
			FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
			FAKE_LSP_PUSH_DIAGNOSTIC_POSITION: "0:14",
			FAKE_LSP_CODE_ACTION_ECHO_RANGE: "1",
			FAKE_LSP_NO_CODE_ACTION_RESOLVE: "1",
		});
		await c.notify.open(filePath, SRC, "typescript");
		await c.waitForDiagnostics(filePath, 5000);

		// The dispatch runner reads the STORED range and hands it to codeAction;
		// do exactly that here.
		const stored = c.getDiagnostics(filePath)[0];
		const actions = await c.codeAction(
			filePath,
			stored.range.start.line,
			stored.range.start.character,
			stored.range.end.line,
			stored.range.end.character,
		);
		expect(actions).toHaveLength(1);
		const echoed = (actions?.[0] as { data?: { echoRange?: unknown } })?.data
			?.echoRange as { start: { character: number } } | undefined;
		// The request carries the server's UTF-8 offset of 'value' (14), once —
		// not the UTF-16 offset converted a second time (15).
		expect(echoed?.start.character).toBe(14);
		// The context hands the stored diagnostics BACK to the server, which
		// reads them in its own encoding: the stored UTF-16 offset (13)
		// round-trips to the UTF-8 offset the server sent (14), never the
		// stored UTF-16 value itself.
		const echoData = actions?.[0] as {
			data?: { echoContextChars?: unknown };
		};
		expect(echoData.data?.echoContextChars).toEqual([14]);
	});

	it("converts a UTF-8 server's pulled finding at ingest too", async () => {
		const c = await start({
			FAKE_LSP_POSITION_ENCODING: "utf-8",
			FAKE_LSP_PULL_DIAGNOSTIC_POSITION: "0:14",
		});
		await c.notify.open(filePath, SRC, "typescript");
		await c.waitForDiagnostics(filePath, 5000);

		const stored = c.getDiagnostics(filePath);
		expect(stored).toHaveLength(1);
		expect(stored[0].range.start.character).toBe(13);
		expect(stored[0].range.end.character).toBe(14);
	});

	it("leaves a UTF-16 server's positions unchanged", async () => {
		const c = await start({
			FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
			// The UTF-16 offset of 'value'; no FAKE_LSP_POSITION_ENCODING, the
			// historical default.
			FAKE_LSP_PUSH_DIAGNOSTIC_POSITION: "0:13",
			FAKE_LSP_CODE_ACTION_ECHO_RANGE: "1",
			FAKE_LSP_NO_CODE_ACTION_RESOLVE: "1",
		});
		await c.notify.open(filePath, SRC, "typescript");
		await c.waitForDiagnostics(filePath, 5000);

		const stored = c.getDiagnostics(filePath);
		expect(stored).toHaveLength(1);
		expect(stored[0].range.start.character).toBe(13);
		expect(convertLspDiagnostics(stored, filePath)[0].column).toBe(14);
		const actions = await c.codeAction(filePath, 0, 13, 0, 14);
		const echoed = (actions?.[0] as { data?: { echoRange?: unknown } })?.data
			?.echoRange as { start: { character: number } } | undefined;
		expect(echoed?.start.character).toBe(13);
		const echoData = actions?.[0] as {
			data?: { echoContextChars?: unknown };
		};
		expect(echoData.data?.echoContextChars).toEqual([13]);
	});

	it("converts a push against the sent snapshot when disk changes before the answer", async () => {
		const c = await start({
			FAKE_LSP_POSITION_ENCODING: "utf-8",
			FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
			FAKE_LSP_PUSH_DIAGNOSTIC_POSITION: "0:5",
			FAKE_LSP_PUSH_DIAGNOSTIC_DELAY_MS: "150",
		});
		const sent = "cafe x\n";
		fs.writeFileSync(filePath, sent);
		await c.notify.open(filePath, sent, "typescript");
		// The server analysed the SENT bytes (all ASCII: wire 5 == UTF-16 5);
		// the disk now holds a multibyte glyph that would move wire 5 to 4.
		fs.writeFileSync(filePath, "café x\n");
		await c.waitForDiagnostics(filePath, 5000);

		const stored = c.getDiagnostics(filePath);
		expect(stored).toHaveLength(1);
		expect(stored[0].range.start.character).toBe(5);
	});

	it("keeps a raw wire range and records a degradation when no sent snapshot exists", async () => {
		const c = await start({
			FAKE_LSP_POSITION_ENCODING: "utf-8",
			FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
			FAKE_LSP_PUSH_DIAGNOSTIC_POSITION: "0:7",
			FAKE_LSP_PUSH_DIAGNOSTIC_UNOPENED_SUFFIX: ".other",
			FAKE_LSP_CODE_ACTION_ECHO_RANGE: "1",
			FAKE_LSP_NO_CODE_ACTION_RESOLVE: "1",
		});
		// The server publishes for a path this client never sent content for.
		const unopenedPath = `${filePath}.other`;
		await c.notify.open(filePath, SRC, "typescript");
		await c.waitForDiagnostics(unopenedPath, 5000);
		// A readable file on disk must not be consulted for the conversion.
		fs.writeFileSync(unopenedPath, "café xy\n");

		const stored = c.getDiagnostics(unopenedPath);
		expect(stored).toHaveLength(1);
		expect(stored[0].range.start.character).toBe(7);
		expect(stored[0].range.end.character).toBe(8);
		const actions = await c.codeAction(
			unopenedPath,
			stored[0].range.start.line,
			stored[0].range.start.character,
			stored[0].range.end.line,
			stored[0].range.end.character,
		);
		const data = actions?.[0]?.data as
			| {
					echoRange?: {
						start: { character: number };
						end: { character: number };
					};
					echoContextChars?: number[];
			  }
			| undefined;
		expect(data?.echoRange?.start.character).toBe(7);
		expect(data?.echoRange?.end.character).toBe(8);
		expect(data?.echoContextChars).toEqual([7]);
		const group = getDegradationSummary().find(
			(g) => g.kind === "lsp-position-content-missing",
		);
		expect(group?.count).toBeGreaterThanOrEqual(1);
	});

	it("clamps a past-EOL CRLF range against the line without its terminator", async () => {
		const crlf = "const café = value;\r\n";
		const c = await start({
			FAKE_LSP_POSITION_ENCODING: "utf-8",
			FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
			FAKE_LSP_PUSH_DIAGNOSTIC_POSITION: "0:999",
		});
		fs.writeFileSync(filePath, crlf);
		await c.notify.open(filePath, crlf, "typescript");
		await c.waitForDiagnostics(filePath, 5000);

		const stored = c.getDiagnostics(filePath);
		expect(stored).toHaveLength(1);
		expect(stored[0].range.start.character).toBe("const café = value;".length);
		expect(stored[0].range.end.character).toBe("const café = value;".length);
	});

	it("reads bare-CR lines when converting inbound positions", async () => {
		const cr = "aaa\rbbb\r";
		const c = await start({
			FAKE_LSP_POSITION_ENCODING: "utf-8",
			FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
			FAKE_LSP_PUSH_DIAGNOSTIC_POSITION: "1:2",
		});
		fs.writeFileSync(filePath, cr);
		await c.notify.open(filePath, cr, "typescript");
		await c.waitForDiagnostics(filePath, 5000);

		const stored = c.getDiagnostics(filePath);
		expect(stored).toHaveLength(1);
		expect(stored[0].range.start.line).toBe(1);
		expect(stored[0].range.start.character).toBe(2);
	});

	it("converts hover.range and relatedInformation locations at ingest", async () => {
		const c = await start({
			FAKE_LSP_POSITION_ENCODING: "utf-8",
			FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
			FAKE_LSP_PUSH_DIAGNOSTIC_POSITION: "0:14",
			FAKE_LSP_PUSH_DIAGNOSTIC_RELATED: "1",
			FAKE_LSP_HOVER_POSITION: "0:14",
		});
		await c.notify.open(filePath, SRC, "typescript");
		await c.waitForDiagnostics(filePath, 5000);

		const stored = c.getDiagnostics(filePath);
		expect(
			stored[0].relatedInformation?.[0].location.range.start.character,
		).toBe(13);
		const hover = await c.hover(filePath, 0, 13);
		expect(hover?.range?.start.character).toBe(13);
		expect(hover?.range?.end.character).toBe(14);
	});

	it("clamps an outbound CRLF past-EOL request against the line without its terminator", async () => {
		const crlf = "abc\r\n";
		const c = await start({
			FAKE_LSP_POSITION_ENCODING: "utf-8",
			FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
		});
		fs.writeFileSync(filePath, crlf);
		await c.notify.open(filePath, crlf, "typescript");

		const locations = await c.definition(filePath, 0, 999);
		// The line text is 'abc' (3 bytes), not 'abc\r' (4).
		expect(locations[0].range.start.character).toBe(3);
	});

	it("sends the bare-CR line's UTF-8 offset on outbound requests", async () => {
		const cr = "aaa\rbbb\r";
		const c = await start({
			FAKE_LSP_POSITION_ENCODING: "utf-8",
			FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
		});
		fs.writeFileSync(filePath, cr);
		await c.notify.open(filePath, cr, "typescript");

		const locations = await c.definition(filePath, 1, 2);
		expect(locations[0].range.start.character).toBe(2);
	});

	it("clamps an outbound utf-32 past-EOL request against the line without its terminator", async () => {
		const utf32 = "a\u{1F600}b\r\n";
		const c = await start({
			FAKE_LSP_POSITION_ENCODING: "utf-32",
			FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
		});
		fs.writeFileSync(filePath, utf32);
		await c.notify.open(filePath, utf32, "typescript");

		const locations = await c.definition(filePath, 0, 999);
		// 'a😀b' is three Unicode code points; the CR must not count as a fourth.
		expect(locations[0].range.start.character).toBe(3);
	});

	it("converts an outbound navigation request against the sent snapshot, not disk", async () => {
		const sent = "const cafe = value;\n";
		const c = await start({
			FAKE_LSP_POSITION_ENCODING: "utf-8",
			FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
		});
		fs.writeFileSync(filePath, sent);
		await c.notify.open(filePath, sent, "typescript");
		// A later disk write with a multibyte glyph would shift UTF-16 13 to
		// UTF-8 14; the server analysed the sent ASCII bytes, so the wire offset
		// stays 13.
		fs.writeFileSync(filePath, "const café = value;\n");

		const locations = await c.definition(filePath, 0, 13);
		expect(locations[0].range.start.character).toBe(13);
	});

	it("keeps the raw outbound offset and records when the sent snapshot was evicted", async () => {
		resetDegradationLedger();
		const c = await start({
			FAKE_LSP_POSITION_ENCODING: "utf-8",
			FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
			FAKE_LSP_PUSH_DIAGNOSTIC_POSITION: "0:14",
			FAKE_LSP_CODE_ACTION_ECHO_RANGE: "1",
			FAKE_LSP_NO_CODE_ACTION_RESOLVE: "1",
		});
		await c.notify.open(filePath, SRC, "typescript");
		await c.waitForDiagnostics(filePath, 5000);
		const stored = c.getDiagnostics(filePath)[0];
		expect(stored.range.start.character).toBe(13);

		// Push filePath's snapshot out of the retained-text cap with 128 other
		// open documents; the stored row must not retain the text on its own.
		for (let index = 0; index < 128; index++) {
			const other = path.join(tmpDir, `other-${index}.ts`);
			fs.writeFileSync(other, SRC);
			await c.notify.open(other, SRC, "typescript");
		}

		const actions = await c.codeAction(
			filePath,
			stored.range.start.line,
			stored.range.start.character,
			stored.range.end.line,
			stored.range.end.character,
		);
		const data = actions?.[0]?.data as
			| {
					echoRange?: {
						start: { character: number };
						end: { character: number };
					};
					echoContextChars?: number[];
			  }
			| undefined;
		// The evicted snapshot keeps the raw stored offsets (13), not the
		// UTF-8 wire offset (14).
		expect(data?.echoRange?.start.character).toBe(13);
		expect(data?.echoContextChars).toEqual([13]);
		expect(
			getDegradationSummary().find(
				(group) => group.kind === "lsp-position-content-missing",
			)?.count,
		).toBeGreaterThanOrEqual(1);
		resetDegradationLedger();
	});
});

describe("LSP Client Integration — stale navigation drop (#276)", () => {
	const prevDelay = process.env.FAKE_LSP_DEFINITION_DELAY_MS;
	const prevFlag = process.env.PI_LENS_LSP_NAV_STALE_DROP;
	let proc: Awaited<ReturnType<typeof launchLSP>> | undefined;
	let client: Awaited<ReturnType<typeof createLSPClient>> | undefined;
	let filePath: string;
	// Let the in-flight request's version get captured before we bump it. The
	// nav method yields at `await toWirePosition` before navRequest reads the
	// version, so a change issued too eagerly would be seen as the request's own
	// version. This gap (≪ the reply delay) makes the ordering deterministic.
	const settle = () => new Promise((r) => setTimeout(r, 40));

	beforeEach(async () => {
		filePath = path.join(process.cwd(), "stale-nav.ts");
		// The fake holds its definition reply for 300ms so we can land a
		// notify.change (which bumps the client's documentVersions) mid-request.
		proc = await spawnFakeLspServer({
			cwd: process.cwd(),
			env: { ...process.env, FAKE_LSP_DEFINITION_DELAY_MS: "300" },
		});
		client = await createLSPClient({
			serverId: "fake-stale",
			process: proc,
			root: process.cwd(),
		});
	});

	afterEach(async () => {
		try {
			if (client) await client.shutdown();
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
		if (prevDelay === undefined)
			delete process.env.FAKE_LSP_DEFINITION_DELAY_MS;
		else process.env.FAKE_LSP_DEFINITION_DELAY_MS = prevDelay;
		if (prevFlag === undefined) delete process.env.PI_LENS_LSP_NAV_STALE_DROP;
		else process.env.PI_LENS_LSP_NAV_STALE_DROP = prevFlag;
	});

	it("drops a nav result when the document is edited mid-request", async () => {
		await client!.notify.open(filePath, "const x = 1;", "typescript");
		// Fire the (delayed) request, let it send, then bump the version before
		// it replies.
		const pending = client!.definition(filePath, 0, 6);
		await settle();
		await client!.notify.change(filePath, "const x = 2;\nconst y = 3;");
		const locations = await pending;
		// The in-flight result referred to the pre-edit document → dropped.
		expect(locations).toEqual([]);
	});

	it("returns a nav result when the document is not edited mid-request", async () => {
		await client!.notify.open(filePath, "const x = 1;", "typescript");
		// Same delay, but no edit lands → result is returned unchanged.
		const locations = await client!.definition(filePath, 0, 6);
		expect(locations.length).toBeGreaterThanOrEqual(1);
	});

	it("returns the stale result when the drop is disabled via env", async () => {
		process.env.PI_LENS_LSP_NAV_STALE_DROP = "0";
		await client!.notify.open(filePath, "const x = 1;", "typescript");
		const pending = client!.definition(filePath, 0, 6);
		await settle();
		await client!.notify.change(filePath, "const x = 2;\nconst y = 3;");
		const locations = await pending;
		// Kill-switch off → the (now-stale) result is still returned.
		expect(locations.length).toBeGreaterThanOrEqual(1);
	});
});

describe("LSP Client Integration — batched watched-files (#271)", () => {
	const prev = process.env.FAKE_LSP_ECHO_WATCHED_FILES;
	let proc: Awaited<ReturnType<typeof launchLSP>> | undefined;
	let client: Awaited<ReturnType<typeof createLSPClient>> | undefined;
	// Frames the fake SERVER actually received over the wire (one entry = one
	// didChangeWatchedFiles notification), echoed back via $/test/watchedFilesReceived.
	let received: Array<Array<{ uri: string; type: number }>> = [];

	beforeEach(async () => {
		received = [];
		proc = await spawnFakeLspServer({
			cwd: process.cwd(),
			env: { ...process.env, FAKE_LSP_ECHO_WATCHED_FILES: "1" },
		});
		client = await createLSPClient({
			serverId: "fake-watch",
			process: proc,
			root: process.cwd(),
		});
		client.connection.onNotification(
			"$/test/watchedFilesReceived",
			(params: { changes: Array<{ uri: string; type: number }> }) => {
				received.push(params.changes);
			},
		);
	});

	afterEach(async () => {
		try {
			if (client) await client.shutdown();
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
		if (prev === undefined) delete process.env.FAKE_LSP_ECHO_WATCHED_FILES;
		else process.env.FAKE_LSP_ECHO_WATCHED_FILES = prev;
	});

	// Poll until the server has echoed at least one frame (the flush is on a
	// ~100ms debounce + a stdio round-trip), with a generous ceiling. The 4,000 ms
	// budget scales with `PI_LENS_TEST_TIMEOUT_SCALE` (12,000 ms on the Windows
	// leg), so the caller passes `scaledTestTimeout(20_000)`: Vitest's deadline
	// must outlast the wait, or an un-echoed frame reports `Test timed out`
	// instead of the wait's diagnostic (#4983).
	const waitForEcho = async () => {
		await waitFor(
			() => received.length,
			(n) => n > 0,
			{ timeoutMs: 4_000 },
		);
	};

	it(
		"coalesces N rapid file opens into ONE wire frame with N changes",
		async () => {
			const files = ["wf-a.ts", "wf-b.ts", "wf-c.ts"].map((f) =>
				path.join(process.cwd(), f),
			);
			// Open three distinct files within the debounce window.
			for (const f of files) {
				await client!.notify.open(f, "const x = 1;", "typescript");
			}

			await waitForEcho();

			// Exactly one notification reached the server for the whole burst…
			expect(received).toHaveLength(1);
			// …carrying all three URIs (deduped, insertion order).
			expect(received[0]).toHaveLength(3);
			const uris = received[0].map((c) => c.uri);
			for (const f of files) {
				expect(uris).toContain(pathToFileURL(f).href);
			}
		},
		scaledTestTimeout(20_000),
	);

	it("does not emit a frame for a silent open (cascade read)", async () => {
		await client!.notify.open(
			path.join(process.cwd(), "wf-silent.ts"),
			"const x = 1;",
			"typescript",
			false,
			true, // silent
		);
		// Wait out the debounce window — nothing should have been enqueued/sent.
		await new Promise((r) => setTimeout(r, 200));
		expect(received).toHaveLength(0);
	});
});

describe("LSP Client Integration — mutation-bridge fallback for server-initiated edits (#2450)", () => {
	// `workspace/applyEdit`'s fallback `LspMutationContext` (clients/lsp/client.ts)
	// is reached whenever `state.activeMutationDepth !== 1` at request time —
	// review round 2 (F5) corrected the round-1 citation, which claimed
	// `clients/lsp/tsserver-sync.ts` was the production caller reaching this
	// path. It is not: both of that module's `executeCommand` calls request
	// `TSSERVER_REQUEST_COMMAND`, a read-only diagnostics pull, never a
	// mutating command. `tools/lsp-navigation.ts` — the one production caller
	// that solicits a MUTATING `executeCommand` — always threads a real
	// `mutationContext`. The actually-reachable no-context shape is nested/
	// re-entrant `executeCommand`: `runServerCommand` (clients/lsp/client.ts)
	// clears `state.activeMutationContext` to `undefined` for the ENTIRE
	// duration any call is not the outermost one (`activeMutationDepth !== 1`),
	// even though the outer call's own context is still live. Before #2450,
	// `bookkeepLspMutation` skipped every bookkeeping step for a write that
	// reached disk this way — no read-guard stamp, no turn-state entry, no
	// change-log receipt. This proves the mutation bridge fallback
	// (clients/lsp-mutation.ts `bookkeepLspMutation`) closes that gap using the
	// SAME seam every other LSP-applied edit bookkeeps through, not a parallel
	// one. The dedicated nested-case test below pins the corrected shape; the
	// first test here pins the simpler "no mutationContext argument at all"
	// client-level contract (still a real, if narrower, way to reach the same
	// fallback).
	let proc: Awaited<ReturnType<typeof launchLSP>> | undefined;
	let client: Awaited<ReturnType<typeof createLSPClient>> | undefined;
	let tmpDir: string;
	let filePath: string;
	let prevDataDir: string | undefined;

	// The mutation-bridge slot is process-wide and first-wins
	// (clients/mutation-bridge.ts), so the first mount in this file freezes
	// its getters. Mount once and read each case's runtime through a holder
	// (the readDeps shape io-bridge.test.ts uses), so every case sees its own
	// runtime whatever order shuffle runs them in (#4561 L3).
	const bridgeHolder: { runtime?: unknown; cacheManager?: CacheManager } = {};
	let bridgeMounted = false;
	function bindMutationBridge(
		runtime: unknown,
		cacheManager: CacheManager,
	): void {
		bridgeHolder.runtime = runtime;
		bridgeHolder.cacheManager = cacheManager;
		if (bridgeMounted) return;
		bridgeMounted = true;
		registerMutationBridge({
			getRuntime: () => bridgeHolder.runtime as never,
			getCacheManager: () => bridgeHolder.cacheManager as never,
			getProjectRoot: () => tmpDir,
			getDispatchCwd: () => tmpDir,
			countFileLines,
			isRecordable: () => true,
			dbg: () => {},
		});
	}

	// #2450 review round 2 (F2): 8 lines, with the edit target on line 7
	// (1-based) — never line 1 — so the real recorded range ({7,7}) cannot
	// collide with the {1,1} resource-op/whole-file-fallback default. A test
	// that edits line 1 stays green even if every range-plumbing step between
	// the fake server's response and the turn-state entry is neutered.
	const FIXTURE_LINES = [
		"const a = 1;",
		"const b = 2;",
		"const c = 3;",
		"const d = 4;",
		"const e = 5;",
		"const f = 6;",
		"hello world;",
		"const h = 8;",
	];
	const EDIT_LINE_0BASED = 6; // "hello world;" — 1-based line 7.

	beforeEach(async () => {
		tmpDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-bridge-fallback-"),
		);
		filePath = path.join(tmpDir, "target.ts");
		fs.writeFileSync(filePath, `${FIXTURE_LINES.join("\n")}\n`, "utf-8");
		prevDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(tmpDir, "data");
		proc = await spawnFakeLspServer({ cwd: tmpDir });
		client = await createLSPClient({
			serverId: "fake-bridge-fallback",
			process: proc,
			root: tmpDir,
		});
	});

	afterEach(async () => {
		try {
			if (client) await client.shutdown();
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
		if (prevDataDir === undefined) delete process.env.PILENS_DATA_DIR;
		else process.env.PILENS_DATA_DIR = prevDataDir;
		removeTempDirSync(tmpDir);
	});

	it("records turn-state and a change-log receipt for a server-initiated applyEdit with no mutationContext threaded through executeCommand", async () => {
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = tmpDir;
		runtime.setTelemetryIdentity({ sessionId: "s-2450-fallback" });
		runtime.beginTurn();
		const cacheManager = new CacheManager(false);
		bindMutationBridge(runtime, cacheManager);

		// Same call shape as "applies a server-initiated edit solicited during
		// executeCommand" above: no mutationContext argument. The edit lands on
		// line 7 (1-based), not line 1, so the recorded range can't collide with
		// the {1,1} default (#2450 review round 2, F2).
		const res = await client!.executeCommand("fake.applyEdit", [
			pathToFileURL(filePath).href,
			{ line: EDIT_LINE_0BASED, startCharacter: 0, endCharacter: 5 },
		]);
		expect(res.executed).toBe(true);
		const expectedLines = [...FIXTURE_LINES];
		expectedLines[EDIT_LINE_0BASED] = "EDITED world;";
		expect(fs.readFileSync(filePath, "utf-8")).toBe(
			`${expectedLines.join("\n")}\n`,
		);

		const receipts = runtime.getMutationsSince(0);
		expect(receipts.map((r) => r.filePath)).toEqual([
			normalizeMapKey(filePath),
		]);
		// The bridge names the LSP handler that recorded it — not a generic
		// "settled sweep"/unattributed tag, and not silently absent.
		expect(receipts[0].source).toBe("agent-tool:lsp-workspace-applyEdit");

		// The durable change-log entry carries the REAL range the edit touched
		// (line 7, 1-based), not the {1,1} resource-op/whole-file default.
		const changes = readChangesSince(tmpDir, 0);
		expect(changes).toHaveLength(1);
		expect(changes[0].source).toBe("agent-tool:lsp-workspace-applyEdit");
		expect(changes[0].changedRange).toEqual({ start: 7, end: 7 });

		const turnFiles = cacheManager.readTurnState(tmpDir).files ?? {};
		const keys = Object.keys(turnFiles);
		expect(keys).toHaveLength(1);
		expect(keys[0]).toContain("target.ts");
		expect(turnFiles[keys[0]].modifiedRanges).toEqual([{ start: 7, end: 7 }]);
	});

	// #2450 review round 2 (F5)/round 3 (F3). The reachable production shape
	// is nested executeCommand, not "a caller that never threads a context"
	// — see the describe-level comment above. Two `executeCommand` calls fire
	// back to back with NO `await` between them, so both calls' synchronous
	// prefix (the `activeMutationDepth` bump in `runServerCommand`, before
	// its first `await`) runs before either awaits a server round-trip: the
	// outer call bumps depth 0→1 and stores ITS OWN (fully-threaded) mutation
	// context; the inner call then bumps depth 1→2, which — per
	// `runServerCommand` — clears `activeMutationContext` to `undefined` for
	// the window, even though BOTH calls' context objects are still very much
	// alive. Round 3 (F3): the inner call below now threads its OWN
	// fully-threaded context too (own runtime/cacheManager/cwd), not
	// `undefined` — the round-2 version passed no context at all, which made
	// a test asserting "the outer call's context isn't used" pass even with
	// the `workspace/applyEdit` handler's now-deleted `depth === 1` re-check
	// removed, because there was never a second context in play for that
	// removal to accidentally let through. With the inner call threading its
	// own context, the fallback must still fire — proving nesting clears
	// `activeMutationContext` for ANY inner context, not merely "no context
	// was ever passed for the inner call".
	it("falls back to the mutation bridge for a nested executeCommand's server-initiated edit, using neither the outer nor the inner call's own context", async () => {
		// SEPARATE cwds for the outer and inner calls' own bookkeeping,
		// deliberately distinct from `tmpDir` (the real edit target's
		// directory, and the bridge's `getProjectRoot`) and from each other.
		// `cacheManager.addModifiedRange`/`readTurnState` and
		// `readChangesSince` are FILE-scoped by `cwd` — any two
		// `CacheManager`/`readChangesSince` calls sharing the same `cwd`
		// observe the SAME on-disk store regardless of which JS instance made
		// them. Reusing `tmpDir` for either call's own context would make
		// that call's turn-state/change-log indistinguishable from the
		// bridge's, defeating the "never touched by either call's own
		// context" assertions below.
		const outerCwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-bridge-fallback-outer-"),
		);
		const innerCwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-bridge-fallback-inner-"),
		);
		try {
			const outerRuntime = new RuntimeCoordinator();
			outerRuntime.projectRoot = outerCwd;
			outerRuntime.setTelemetryIdentity({ sessionId: "s-2450-outer" });
			outerRuntime.beginTurn();
			const outerCacheManager = new CacheManager(false);

			const innerRuntime = new RuntimeCoordinator();
			innerRuntime.projectRoot = innerCwd;
			innerRuntime.setTelemetryIdentity({ sessionId: "s-2450-inner" });
			innerRuntime.beginTurn();
			const innerCacheManager = new CacheManager(false);

			const bridgeRuntime = new RuntimeCoordinator();
			bridgeRuntime.projectRoot = tmpDir;
			bridgeRuntime.setTelemetryIdentity({
				sessionId: "s-2450-nested-fallback",
			});
			bridgeRuntime.beginTurn();
			const bridgeCacheManager = new CacheManager(false);
			bindMutationBridge(bridgeRuntime, bridgeCacheManager);

			const outerContext = {
				cwd: outerCwd,
				correlationId: "nested-outer",
				tool: "lsp_navigation:executeCommand",
				source: "lsp-execute-command" as const,
				runtime: outerRuntime as never,
				cacheManager: outerCacheManager,
				emitSummary: false,
			};
			// Round 3 (F3): the inner call's OWN fully-threaded context — a
			// distinct runtime/cacheManager/cwd from the outer call's, so a
			// bug that let the applyEdit handler read `state.activeMutationContext`
			// as the INNER call's own context (instead of falling back to the
			// bridge) would show up as a write landing in `innerCacheManager`/
			// `innerRuntime`, not just "the outer call's stores stayed empty".
			const innerContext = {
				cwd: innerCwd,
				correlationId: "nested-inner",
				tool: "lsp_navigation:executeCommand",
				source: "lsp-execute-command" as const,
				runtime: innerRuntime as never,
				cacheManager: innerCacheManager,
				emitSummary: false,
			};

			// Fired back to back, deliberately not awaited individually — see the
			// comment above for why this ordering is what makes depth 1→2 happen
			// before either request round-trips.
			const outerPromise = client!.executeCommand(
				"fake.doThing",
				undefined,
				outerContext,
			);
			const innerPromise = client!.executeCommand(
				"fake.applyEdit",
				[
					pathToFileURL(filePath).href,
					{ line: EDIT_LINE_0BASED, startCharacter: 0, endCharacter: 5 },
				],
				innerContext,
			);

			const [outerRes, innerRes] = await Promise.all([
				outerPromise,
				innerPromise,
			]);

			expect(outerRes.executed).toBe(true);
			expect(innerRes.executed).toBe(true);
			const expectedLines = [...FIXTURE_LINES];
			expectedLines[EDIT_LINE_0BASED] = "EDITED world;";
			expect(fs.readFileSync(filePath, "utf-8")).toBe(
				`${expectedLines.join("\n")}\n`,
			);

			// The inner write landed through the bridge fallback, not either
			// call's directly-threaded runtime/cacheManager.
			const bridgeChanges = readChangesSince(tmpDir, 0);
			expect(bridgeChanges).toHaveLength(1);
			expect(bridgeChanges[0].source).toBe(
				"agent-tool:lsp-workspace-applyEdit",
			);
			expect(bridgeChanges[0].changedRange).toEqual({ start: 7, end: 7 });
			const bridgeTurnFiles =
				bridgeCacheManager.readTurnState(tmpDir).files ?? {};
			expect(Object.keys(bridgeTurnFiles)).toHaveLength(1);

			// Neither call's OWN context (and its own, differently-scoped
			// turn-state/change-log/receipt store) was used for the inner
			// write — proof the fallback fired because nesting clears the
			// active context for ANY inner context, not merely because the
			// inner call happened to pass none.
			expect(
				Object.keys(outerCacheManager.readTurnState(outerCwd).files ?? {}),
			).toHaveLength(0);
			expect(readChangesSince(outerCwd, 0)).toEqual([]);
			expect(outerRuntime.getMutationsSince(0)).toEqual([]);

			expect(
				Object.keys(innerCacheManager.readTurnState(innerCwd).files ?? {}),
			).toHaveLength(0);
			expect(readChangesSince(innerCwd, 0)).toEqual([]);
			expect(innerRuntime.getMutationsSince(0)).toEqual([]);
		} finally {
			removeTempDirSync(outerCwd);
			removeTempDirSync(innerCwd);
		}
	});

	// #2450 fix round 3 (F4): a single (non-nested) executeCommand's
	// server-initiated edit is confined to `state.root` — the LSP CLIENT's
	// launch root (`tmpDir` here, matching a monorepo-wide server) — not to
	// the calling tool's `cwd`. `tools/lsp-navigation.ts` threads a
	// `cwd`-scoped `LspMutationContext` for a call issued from a sub-package
	// directory, so an edit landing on a SIBLING package (still inside
	// `state.root`, just outside the sub-package `cwd`) must still be judged
	// recordable against the PROJECT root (`runtime.projectRoot`), not the
	// narrower `cwd` — mirroring exactly how `tools/lsp-navigation.ts` builds
	// `isRecordable` post-fix.
	it("records a server-initiated edit on a sibling package when the mutation context's isRecordable judges against the project root, not cwd", async () => {
		const subPkgCwd = path.join(tmpDir, "packages", "a");
		const siblingPkgDir = path.join(tmpDir, "packages", "b");
		fs.mkdirSync(subPkgCwd, { recursive: true });
		fs.mkdirSync(siblingPkgDir, { recursive: true });
		const siblingFile = path.join(siblingPkgDir, "index.ts");
		fs.writeFileSync(siblingFile, `${FIXTURE_LINES.join("\n")}\n`, "utf-8");

		const runtime = new RuntimeCoordinator();
		// The REAL project root spans both sibling packages; the call below
		// is issued with the sub-package directory as its `cwd`.
		runtime.projectRoot = tmpDir;
		runtime.setTelemetryIdentity({ sessionId: "s-2450-subpkg" });
		runtime.beginTurn();
		const cacheManager = new CacheManager(false);

		// Mirrors `tools/lsp-navigation.ts`'s post-fix `isRecordable` closure
		// exactly: judge against `runtime.projectRoot`, falling back to `cwd`
		// only when no runtime is threaded.
		const context = {
			cwd: subPkgCwd,
			correlationId: "subpkg-direct",
			tool: "lsp_navigation:executeCommand",
			source: "lsp-execute-command" as const,
			runtime: runtime as never,
			cacheManager,
			isRecordable: (fp: string): boolean =>
				isRecordableProjectPath(fp, runtime.projectRoot ?? subPkgCwd),
			emitSummary: false,
		};

		const res = await client!.executeCommand(
			"fake.applyEdit",
			[
				pathToFileURL(siblingFile).href,
				{ line: EDIT_LINE_0BASED, startCharacter: 0, endCharacter: 5 },
			],
			context,
		);
		expect(res.executed).toBe(true);
		const expectedLines = [...FIXTURE_LINES];
		expectedLines[EDIT_LINE_0BASED] = "EDITED world;";
		expect(fs.readFileSync(siblingFile, "utf-8")).toBe(
			`${expectedLines.join("\n")}\n`,
		);

		const receipts = runtime.getMutationsSince(0);
		expect(receipts.map((r) => r.filePath)).toEqual([
			normalizeMapKey(siblingFile),
		]);

		const changes = readChangesSince(subPkgCwd, 0);
		expect(changes).toHaveLength(1);
		expect(changes[0].filePath).toBe(path.resolve(siblingFile));

		const turnFiles = cacheManager.readTurnState(subPkgCwd).files ?? {};
		expect(Object.keys(turnFiles)).toHaveLength(1);
	});

	// #2479. `runServerCommand` (clients/lsp/client.ts) restored
	// `activeMutationContext` only when `activeMutationDepth` returned to 0 —
	// never back to the OUTER call's own context when a nested
	// `executeCommand` unwound from depth 2 to depth 1. Every server-initiated
	// applyEdit the outer call solicited AFTER that unwind therefore read
	// `undefined`, fell to the mutation-bridge fallback, and carried the
	// generic `agent-tool:lsp-workspace-applyEdit` receipt instead of the outer
	// operation's own (`lsp-execute-command`, or `lsp-rename` for a rename) for
	// the entire remaining life of its window.
	//
	// The ordering is made deterministic by the fixture's
	// "fake.applyEditDeferred" / "fake.releaseDeferredApplyEdit" pair rather
	// than by message-arrival timing: the outer call's edit is HELD server-side
	// until the test has AWAITED the nested call (so the depth 2 to 1 unwind,
	// which runs in `runServerCommand`'s `finally` before its promise settles,
	// has definitely completed), and only then released into the outer call's
	// still-open `serverEditsAllowed` window. The release rides
	// `executeReadOnlyCommand` — the #1412 read-only sibling that never touches
	// `serverEditsAllowed`/`activeMutationDepth`/`activeMutationContext` — so
	// what the applyEdit handler reads is the RESTORED outer context, not a
	// third mutating frame's own.
	it("keeps the outer call's own mutation context for an applyEdit solicited after a nested executeCommand unwinds (#2479)", async () => {
		// Separate cwds for the outer and inner calls' own bookkeeping, distinct
		// from `tmpDir` (the edit target's directory and the bridge's
		// `getProjectRoot`) and from each other — `readTurnState`/
		// `readChangesSince` are cwd-scoped on-disk stores, so sharing a cwd
		// would make "whose context recorded this" unanswerable.
		const outerCwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-nested-restore-outer-"),
		);
		const innerCwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-lsp-nested-restore-inner-"),
		);
		try {
			// Both calls' runtimes carry the REAL project root (`tmpDir`, the
			// LSP client's launch root), exactly as `tools/lsp-navigation.ts`
			// threads it — their `cwd` is the narrower calling directory. So
			// each context's `isRecordable` is built the way production builds
			// it, and neither call is exempted from that gate by construction.
			const outerRuntime = new RuntimeCoordinator();
			outerRuntime.projectRoot = tmpDir;
			outerRuntime.setTelemetryIdentity({ sessionId: "s-2479-outer" });
			outerRuntime.beginTurn();
			const outerCacheManager = new CacheManager(false);

			const innerRuntime = new RuntimeCoordinator();
			innerRuntime.projectRoot = tmpDir;
			innerRuntime.setTelemetryIdentity({ sessionId: "s-2479-inner" });
			innerRuntime.beginTurn();
			const innerCacheManager = new CacheManager(false);

			const bridgeRuntime = new RuntimeCoordinator();
			bridgeRuntime.projectRoot = tmpDir;
			bridgeRuntime.setTelemetryIdentity({ sessionId: "s-2479-bridge" });
			bridgeRuntime.beginTurn();
			const bridgeCacheManager = new CacheManager(false);
			bindMutationBridge(bridgeRuntime, bridgeCacheManager);

			const outerContext = {
				cwd: outerCwd,
				correlationId: "restore-outer",
				tool: "lsp_navigation:executeCommand",
				source: "lsp-execute-command" as const,
				runtime: outerRuntime as never,
				cacheManager: outerCacheManager,
				isRecordable: (fp: string): boolean =>
					isRecordableProjectPath(fp, outerRuntime.projectRoot ?? outerCwd),
				emitSummary: false,
			};
			const innerContext = {
				cwd: innerCwd,
				correlationId: "restore-inner",
				tool: "lsp_navigation:executeCommand",
				source: "lsp-execute-command" as const,
				runtime: innerRuntime as never,
				cacheManager: innerCacheManager,
				isRecordable: (fp: string): boolean =>
					isRecordableProjectPath(fp, innerRuntime.projectRoot ?? innerCwd),
				emitSummary: false,
			};

			// Depth 0 to 1, context = the outer call's. The server holds the
			// edit back rather than sending it during this window's first leg.
			const outerPromise = client!.executeCommand(
				"fake.applyEditDeferred",
				[
					pathToFileURL(filePath).href,
					{ line: EDIT_LINE_0BASED, startCharacter: 0, endCharacter: 5 },
				],
				outerContext,
			);
			// Depth 1 to 2, context cleared for the nested frame — then awaited
			// to completion, so the 2 to 1 unwind has run before anything below.
			const innerRes = await client!.executeCommand(
				"fake.doThing",
				undefined,
				innerContext,
			);
			expect(innerRes.executed).toBe(true);

			// Release the held edit into the outer call's still-open window.
			const released = await client!.executeReadOnlyCommand(
				"fake.releaseDeferredApplyEdit",
			);
			expect(released.executed).toBe(true);
			expect((released.result as { released?: boolean }).released).toBe(true);

			const outerRes = await outerPromise;
			expect(outerRes.executed).toBe(true);
			const expectedLines = [...FIXTURE_LINES];
			expectedLines[EDIT_LINE_0BASED] = "EDITED world;";
			expect(fs.readFileSync(filePath, "utf-8")).toBe(
				`${expectedLines.join("\n")}\n`,
			);

			// The receipt carries the OUTER operation's own provenance, through
			// the outer call's own directly-threaded runtime/cacheManager.
			const outerReceipts = outerRuntime.getMutationsSince(0);
			expect(outerReceipts.map((r) => r.filePath)).toEqual([
				normalizeMapKey(filePath),
			]);
			expect(outerReceipts[0].source).toBe("lsp-execute-command");

			const outerChanges = readChangesSince(outerCwd, 0);
			expect(outerChanges).toHaveLength(1);
			expect(outerChanges[0].source).toBe("lsp-execute-command");
			expect(outerChanges[0].changedRange).toEqual({ start: 7, end: 7 });

			const outerTurnFiles =
				outerCacheManager.readTurnState(outerCwd).files ?? {};
			const outerKeys = Object.keys(outerTurnFiles);
			expect(outerKeys).toHaveLength(1);
			expect(outerKeys[0]).toContain("target.ts");
			expect(outerTurnFiles[outerKeys[0]].modifiedRanges).toEqual([
				{ start: 7, end: 7 },
			]);

			// Nothing reached the mutation-bridge fallback: the generic
			// `agent-tool:lsp-workspace-applyEdit` receipt is exactly the lost
			// provenance this test exists to catch.
			expect(readChangesSince(tmpDir, 0)).toEqual([]);
			expect(bridgeRuntime.getMutationsSince(0)).toEqual([]);
			expect(
				Object.keys(bridgeCacheManager.readTurnState(tmpDir).files ?? {}),
			).toHaveLength(0);

			// And what was restored is the OUTER call's context, not the
			// already-unwound inner frame's.
			expect(readChangesSince(innerCwd, 0)).toEqual([]);
			expect(innerRuntime.getMutationsSince(0)).toEqual([]);
			expect(
				Object.keys(innerCacheManager.readTurnState(innerCwd).files ?? {}),
			).toHaveLength(0);
		} finally {
			removeTempDirSync(outerCwd);
			removeTempDirSync(innerCwd);
		}
	});

	// #6247 slice 3, the edit family: each case drives the real
	// `workspace/applyEdit` handler over stdio with the edit the fake server
	// sends verbatim, and reads the bytes on disk and the answer the server
	// got. Recurrence: the slice-2 probe wrote `CDhello` for an edit carrying
	// both shapes, and ruff 0.17.3 refused every edit command because the
	// client never declared `workspace.applyEdit`.
	describe("the edit family's spec rules (#6247)", () => {
		type Answer = {
			applied?: boolean;
			failureReason?: string;
			failedChange?: number;
		};
		const at0 = {
			start: { line: 0, character: 0 },
			end: { line: 0, character: 0 },
		};
		const insert = (newText: string) => ({ range: at0, newText });
		const fileIn = (name: string, text: string): string => {
			const file = path.join(tmpDir, name);
			fs.writeFileSync(file, text, "utf-8");
			return file;
		};
		const uriOf = (file: string) => pathToFileURL(file).href;
		async function serverSends(
			edit: unknown,
			mutationContext?: Parameters<
				NonNullable<typeof client>["executeCommand"]
			>[2],
		): Promise<Answer> {
			const res = await client!.executeCommand(
				"fake.applyEdit",
				["", { edit }],
				mutationContext,
			);
			expect(res.executed).toBe(true);
			return (res.result as { answer: Answer }).answer;
		}

		it("WORKSPACE_EDIT_SHAPE: applies documentChanges and ignores changes when an edit carries both", async () => {
			const file = fileIn("both.ts", "hello");
			const answer = await serverSends({
				changes: { [uriOf(file)]: [insert("C")] },
				documentChanges: [
					{
						textDocument: { uri: uriOf(file), version: null },
						edits: [insert("D")],
					},
				],
			});
			expect(fs.readFileSync(file, "utf-8")).toBe("Dhello");
			expect(answer).toEqual({ applied: true });
		});

		it("WORKSPACE_EDIT_SHAPE: applies either shape alone, and answers an empty edit as applied", async () => {
			const a = fileIn("only-changes.ts", "hello");
			const b = fileIn("only-document-changes.ts", "hello");
			expect(
				await serverSends({ changes: { [uriOf(a)]: [insert("C-")] } }),
			).toEqual({ applied: true });
			expect(
				await serverSends({
					documentChanges: [
						{
							textDocument: { uri: uriOf(b), version: null },
							edits: [insert("D")],
						},
					],
				}),
			).toEqual({ applied: true });
			expect(fs.readFileSync(a, "utf-8")).toBe("C-hello");
			expect(fs.readFileSync(b, "utf-8")).toBe("Dhello");
			expect(await serverSends({})).toEqual({ applied: true });
		});

		it("APPLY_EDIT_ANSWER: declares workspace.applyEdit, so a server that checks it (ruff 0.17.3) sends its edit", async () => {
			const file = fileIn("gated.ts", "hello world");
			const res = await client!.executeCommand("fake.applyEdit", [
				uriOf(file),
				{ gated: true },
			]);
			expect(res.executed).toBe(true);
			const result = res.result as { answer: Answer; sentShape: string };
			expect(result.answer).toEqual({ applied: true });
			// It also read `workspaceEdit.documentChanges`, so it chose that shape.
			expect(result.sentShape).toBe("documentChanges");
			expect(fs.readFileSync(file, "utf-8")).toBe("EDITED world");
		});

		it("VERSIONED_EDIT_STALE: refuses a stale versioned edit before any write, and names it in failedChange", async () => {
			const other = fileIn("other.ts", "hello");
			const open = fileIn("open.ts", "hello");
			await client!.notify.open(open, "hello", "typescript");
			const answer = await serverSends({
				documentChanges: [
					{
						textDocument: { uri: uriOf(other), version: null },
						edits: [insert("X")],
					},
					{
						textDocument: { uri: uriOf(open), version: 41 },
						edits: [insert("Y")],
					},
				],
			});
			expect(answer.applied).toBe(false);
			expect(answer.failureReason).toContain("stale text document version");
			expect(answer.failedChange).toBe(1);
			// Refused in preflight: the change before it is not written either.
			expect(fs.readFileSync(other, "utf-8")).toBe("hello");
			expect(fs.readFileSync(open, "utf-8")).toBe("hello");
		});

		it("APPLY_EDIT_ANSWER: names a refused resource operation by its documentChanges index", async () => {
			const edited = fileIn("edited.ts", "hello");
			const existing = fileIn("existing.ts", "kept");
			const answer = await serverSends({
				documentChanges: [
					{
						textDocument: { uri: uriOf(edited), version: null },
						edits: [insert("X")],
					},
					{ kind: "create", uri: uriOf(existing) },
				],
			});
			expect(answer.applied).toBe(false);
			expect(answer.failureReason).toContain("create target already exists");
			expect(answer.failedChange).toBe(1);
			expect(fs.readFileSync(edited, "utf-8")).toBe("hello");
			expect(fs.readFileSync(existing, "utf-8")).toBe("kept");
		});

		it("VERSIONED_EDIT_STALE: applies a versioned edit at the version the client sent", async () => {
			const open = fileIn("current.ts", "hello");
			await client!.notify.open(open, "hello", "typescript");
			const answer = await serverSends({
				documentChanges: [
					{
						textDocument: { uri: uriOf(open), version: 0 },
						edits: [insert("Y")],
					},
				],
			});
			expect(answer).toEqual({ applied: true });
			expect(fs.readFileSync(open, "utf-8")).toBe("Yhello");
		});

		it("RESOURCE_OPERATION_ORDER: executes the create, rename and delete operations it declares, in order", async () => {
			const created = path.join(tmpDir, "created.ts");
			const renamed = path.join(tmpDir, "renamed.ts");
			const doomed = fileIn("doomed.ts", "bye");
			const answer = await serverSends({
				documentChanges: [
					{ kind: "create", uri: uriOf(created) },
					{
						textDocument: { uri: uriOf(created), version: null },
						edits: [insert("made")],
					},
					{ kind: "rename", oldUri: uriOf(created), newUri: uriOf(renamed) },
					{ kind: "delete", uri: uriOf(doomed) },
				],
			});
			expect(answer).toEqual({ applied: true });
			expect(fs.existsSync(created)).toBe(false);
			expect(fs.readFileSync(renamed, "utf-8")).toBe("made");
			expect(fs.existsSync(doomed)).toBe(false);
		});

		it("RESOURCE_OPERATION_ORDER: lets overwrite win over ignoreIfExists, as 3.18 says (#6276 r1 F3)", async () => {
			// Recurrence: the parser refused the pair outright, so a server
			// sending both options got no create or rename at all.
			const both = { overwrite: true, ignoreIfExists: true };
			const created = fileIn("create-both.ts", "old");
			const from = fileIn("rename-from.ts", "moved");
			const onto = fileIn("rename-onto.ts", "replaced");
			const answer = await serverSends({
				documentChanges: [
					{ kind: "create", uri: uriOf(created), options: both },
					{
						kind: "rename",
						oldUri: uriOf(from),
						newUri: uriOf(onto),
						options: both,
					},
				],
			});
			expect(answer).toEqual({ applied: true });
			expect(fs.readFileSync(created, "utf-8")).toBe("");
			expect(fs.existsSync(from)).toBe(false);
			expect(fs.readFileSync(onto, "utf-8")).toBe("moved");
		});

		it("RESOURCE_OPERATION_ORDER: an overwriting rename onto its own file through a directory link keeps the bytes (#6276 r1 C3)", async () => {
			// Recurrence: the preflight read the alias as a case-only rename,
			// then the apply removed the destination name, which was the source.
			const real = path.join(tmpDir, "real");
			fs.mkdirSync(real);
			const file = path.join(real, "a.txt");
			fs.writeFileSync(file, "PRECIOUS");
			const link = path.join(tmpDir, "link");
			fs.symlinkSync(real, link, "junction");
			const answer = await serverSends({
				documentChanges: [
					{
						kind: "rename",
						oldUri: uriOf(file),
						newUri: uriOf(path.join(link, "a.txt")),
						options: { overwrite: true },
					},
				],
			});
			expect(fs.readFileSync(file, "utf-8")).toBe("PRECIOUS");
			expect(answer).toEqual({ applied: true });
		});

		it("VERSIONED_EDIT_STALE: names the change whose version was stale when two entries for one document merge (#6276 r1 C4)", async () => {
			// Recurrence: the merged op kept the first entry's index, so the
			// answer blamed the unversioned change 0 for change 1's version.
			const open = fileIn("merged.ts", "hello");
			await client!.notify.open(open, "hello", "typescript");
			const answer = await serverSends({
				documentChanges: [
					{
						textDocument: { uri: uriOf(open), version: null },
						edits: [insert("X")],
					},
					{
						textDocument: { uri: uriOf(open), version: 41 },
						edits: [insert("Y")],
					},
				],
			});
			expect(answer.failureReason).toContain("stale text document version");
			expect(answer.failedChange).toBe(1);
			expect(fs.readFileSync(open, "utf-8")).toBe("hello");
		});

		it.skipIf(process.getuid?.() === 0)(
			"APPLY_EDIT_ANSWER: answers a partial failure with the change that failed, keeping the ones before it (abort)",
			async () => {
				// The same failure in each shape: `failedChange` is the
				// documentChanges index, or the key's position in `changes`.
				const shapes = {
					documentChanges: (a: string, b: string) => ({
						documentChanges: [
							{
								textDocument: { uri: uriOf(a), version: null },
								edits: [insert("A")],
							},
							{
								textDocument: { uri: uriOf(b), version: null },
								edits: [insert("B")],
							},
						],
					}),
					changes: (a: string, b: string) => ({
						changes: {
							[uriOf(a)]: [insert("A")],
							[uriOf(b)]: [insert("B")],
						},
					}),
				};
				for (const [name, edit] of Object.entries(shapes)) {
					const first = fileIn(`first-${name}.ts`, "hello");
					const locked = fileIn(`locked-${name}.ts`, "hello");
					fs.chmodSync(locked, 0o444);
					try {
						const answer = await serverSends(edit(first, locked));
						expect(answer.applied, name).toBe(false);
						expect(answer.failedChange, name).toBe(1);
						expect(answer.failureReason, name).toContain("already written");
						expect(fs.readFileSync(first, "utf-8"), name).toBe("Ahello");
						expect(fs.readFileSync(locked, "utf-8"), name).toBe("hello");
					} finally {
						// Windows refuses to remove a read-only file with its directory.
						fs.chmodSync(locked, 0o644);
					}
				}
			},
		);

		it("APPLY_EDIT_ANSWER: names no change for a failure that belongs to none (the whole edit outside the session's writable roots)", async () => {
			const elsewhere = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-6247-session-"),
			);
			onTestFinished(() => removeTempDirSync(elsewhere));
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = elsewhere;
			const first = fileIn("refused-a.ts", "hello");
			const second = fileIn("refused-b.ts", "hello");
			const answer = await serverSends(
				{
					documentChanges: [
						{
							textDocument: { uri: uriOf(first), version: null },
							edits: [insert("A")],
						},
						{
							textDocument: { uri: uriOf(second), version: null },
							edits: [insert("B")],
						},
					],
				},
				{
					cwd: elsewhere,
					correlationId: "6247-refused",
					tool: "lsp_navigation:executeCommand",
					source: "lsp-execute-command",
					runtime: runtime as never,
					cacheManager: new CacheManager(false),
					emitSummary: false,
				},
			);
			expect(answer.applied).toBe(false);
			expect(answer.failureReason).toContain(
				"outside the session's writable roots",
			);
			expect(answer).not.toHaveProperty("failedChange");
			expect(fs.readFileSync(first, "utf-8")).toBe("hello");
		});

		it("APPLY_EDIT_ANSWER: names no change for a malformed edit", async () => {
			const answer = await serverSends({
				documentChanges: [{ kind: "explode", uri: "file:///nowhere" }],
			});
			expect(answer.applied).toBe(false);
			expect(answer.failureReason).toContain(
				"unsupported workspace resource operation",
			);
			expect(answer).not.toHaveProperty("failedChange");
		});

		// #6247 RESOURCE_OPERATION_ORDER (#6276 r1 F2/C2): under the declared
		// `abort`, the changes before `failedChange` are on disk and none
		// after it. Recurrence: the planner deferred and merged text edits, so
		// a write refused after a clean preflight left a later change applied
		// (or an earlier one unwritten) while the answer named another index.
		it.skipIf(process.getuid?.() === 0)(
			"RESOURCE_OPERATION_ORDER: a write refused at change i leaves exactly the changes before i on disk (#6276 r1 F2/C2)",
			async () => {
				const cases = {
					// A text edit deferred past a later create.
					reorder: () => {
						const locked = fileIn("reorder-locked.ts", "bbb");
						const created = path.join(tmpDir, "reorder-created.ts");
						return {
							locked,
							edit: {
								documentChanges: [
									{
										textDocument: { uri: uriOf(locked), version: null },
										edits: [insert("X")],
									},
									{ kind: "create", uri: uriOf(created) },
								],
							},
							failedChange: 0,
							disk: () => ({ created: fs.existsSync(created) }),
							expected: { created: false },
						};
					},
					// Two entries for one file merged around a failing one.
					coalesce: () => {
						const a = fileIn("coalesce-a.ts", "aaa");
						const locked = fileIn("coalesce-locked.ts", "bbb");
						return {
							locked,
							edit: {
								documentChanges: [
									{
										textDocument: { uri: uriOf(a), version: null },
										edits: [insert("X")],
									},
									{
										textDocument: { uri: uriOf(locked), version: null },
										edits: [insert("Y")],
									},
									{
										textDocument: { uri: uriOf(a), version: null },
										edits: [
											{
												range: {
													start: { line: 0, character: 3 },
													end: { line: 0, character: 3 },
												},
												newText: "Z",
											},
										],
									},
								],
							},
							failedChange: 1,
							disk: () => ({ a: fs.readFileSync(a, "utf-8") }),
							expected: { a: "Xaaa" },
						};
					},
					// Two consecutive entries for one file are one write, which fails
					// at the first of them: nothing of change 0 is on disk.
					run: () => {
						const other = fileIn("run-other.ts", "ooo");
						const locked = fileIn("run-locked.ts", "bbb");
						return {
							locked,
							edit: {
								documentChanges: [
									{
										textDocument: { uri: uriOf(locked), version: null },
										edits: [insert("X")],
									},
									{
										textDocument: { uri: uriOf(locked), version: null },
										edits: [insert("Y")],
									},
									{
										textDocument: { uri: uriOf(other), version: null },
										edits: [insert("Z")],
									},
								],
							},
							failedChange: 0,
							disk: () => ({ other: fs.readFileSync(other, "utf-8") }),
							expected: { other: "ooo" },
						};
					},
					// A text edit deferred past a later rename (CodeRabbit's variant).
					rename: () => {
						const locked = fileIn("rename-locked.ts", "aaa");
						const from = fileIn("rename-b.ts", "bbb");
						const to = path.join(tmpDir, "rename-c.ts");
						return {
							locked,
							edit: {
								documentChanges: [
									{
										textDocument: { uri: uriOf(locked), version: null },
										edits: [insert("X")],
									},
									{
										kind: "rename",
										oldUri: uriOf(from),
										newUri: uriOf(to),
									},
								],
							},
							failedChange: 0,
							disk: () => ({
								from: fs.existsSync(from)
									? fs.readFileSync(from, "utf-8")
									: null,
								to: fs.existsSync(to),
							}),
							expected: { from: "bbb", to: false },
						};
					},
				};
				for (const [name, build] of Object.entries(cases)) {
					const c = build();
					const before = fs.readFileSync(c.locked, "utf-8");
					fs.chmodSync(c.locked, 0o444);
					try {
						const answer = await serverSends(c.edit);
						expect(answer.applied, name).toBe(false);
						expect(answer.failedChange, name).toBe(c.failedChange);
						expect(c.disk(), name).toEqual(c.expected);
						expect(fs.readFileSync(c.locked, "utf-8"), name).toBe(before);
					} finally {
						fs.chmodSync(c.locked, 0o644);
					}
				}
			},
		);

		it("RESOURCE_OPERATION_ORDER: entries for one file around a resource op all apply against the file as the edit found it", async () => {
			// Recurrence guard for the fix above: writing in document order must
			// not change the positions. Both entries were computed against the
			// same bytes, so the second does not shift by the first's insert.
			const a = fileIn("positions-a.ts", "aaa");
			const created = path.join(tmpDir, "positions-created.ts");
			const answer = await serverSends({
				documentChanges: [
					{
						textDocument: { uri: uriOf(a), version: null },
						edits: [insert("X")],
					},
					{ kind: "create", uri: uriOf(created) },
					{
						textDocument: { uri: uriOf(a), version: null },
						edits: [
							{
								range: {
									start: { line: 0, character: 3 },
									end: { line: 0, character: 3 },
								},
								newText: "Z",
							},
						],
					},
				],
			});
			expect(answer).toEqual({ applied: true });
			expect(fs.readFileSync(a, "utf-8")).toBe("XaaaZ");
			expect(fs.readFileSync(created, "utf-8")).toBe("");
		});

		it.skipIf(process.platform === "win32")(
			"RESOURCE_OPERATION_ORDER: refuses an overwriting rename of a symlink onto the file it points at (#6276 r2 V2)",
			async () => {
				// Recurrence: the apply cleared the destination, then moved the link
				// onto its own target's name, leaving a dangling self-link and no
				// bytes. GNU mv refuses the same pair ("are the same file").
				const target = fileIn("v2-target.ts", "TARGET");
				const link = path.join(tmpDir, "v2-link.ts");
				fs.symlinkSync("v2-target.ts", link);
				const answer = await serverSends({
					documentChanges: [
						{
							kind: "rename",
							oldUri: uriOf(link),
							newUri: uriOf(target),
							options: { overwrite: true },
						},
					],
				});
				expect(answer.applied).toBe(false);
				expect(answer.failureReason).toContain("is a link to its destination");
				expect(answer.failedChange).toBe(0);
				expect(fs.lstatSync(target).isSymbolicLink()).toBe(false);
				expect(fs.readFileSync(target, "utf-8")).toBe("TARGET");
				expect(fs.readlinkSync(link)).toBe("v2-target.ts");
			},
		);

		it.skipIf(process.platform === "win32")(
			"RESOURCE_OPERATION_ORDER: an overwriting rename of a symlink onto another entry applies, even a hard link of its target (#6285 r1 CR-1, R1)",
			async () => {
				// Recurrence: the V2 refusal compared inodes, so a link onto a hard
				// link of its target was refused although the target name stays
				// and the link stays valid; and nothing pinned the compare at all.
				const rename = (from: string, to: string) =>
					serverSends({
						documentChanges: [
							{
								kind: "rename",
								oldUri: uriOf(from),
								newUri: uriOf(to),
								options: { overwrite: true },
							},
						],
					});
				const target = fileIn("cr1-target.ts", "TARGET");
				const hard = path.join(tmpDir, "cr1-hard.ts");
				fs.linkSync(target, hard);
				const link = path.join(tmpDir, "cr1-link.ts");
				fs.symlinkSync("cr1-target.ts", link);
				expect(await rename(link, hard)).toEqual({ applied: true });
				expect(fs.readlinkSync(hard)).toBe("cr1-target.ts");
				expect(fs.readFileSync(target, "utf-8")).toBe("TARGET");

				const other = fileIn("r1-other.ts", "OTHER");
				const link2 = path.join(tmpDir, "r1-link.ts");
				fs.symlinkSync("cr1-target.ts", link2);
				expect(await rename(link2, other)).toEqual({ applied: true });
				expect(fs.readlinkSync(other)).toBe("cr1-target.ts");
				expect(fs.readFileSync(target, "utf-8")).toBe("TARGET");

				// #6285 r2 N1: a destination that is itself a link to the target is
				// its own entry; the compare must not follow its final component.
				const link3 = path.join(tmpDir, "n1-link.ts");
				const link4 = path.join(tmpDir, "n1-other-link.ts");
				fs.symlinkSync("cr1-target.ts", link3);
				fs.symlinkSync("cr1-target.ts", link4);
				expect(await rename(link3, link4)).toEqual({ applied: true });
				expect(fs.readlinkSync(link4)).toBe("cr1-target.ts");
				expect(fs.existsSync(link3)).toBe(false);
				expect(fs.readFileSync(target, "utf-8")).toBe("TARGET");
			},
		);

		it.skipIf(process.platform === "win32")(
			"RESOURCE_OPERATION_ORDER: refuses a symlink renamed onto any entry its chain passes through, or onto a target recreated earlier in the edit (#6285 r2 N1 case I, J)",
			async () => {
				// Recurrence: master moved L onto M of its own chain L -> M -> T
				// (a self-link at M), and onto a target the same edit recreated
				// (T -> T, the bytes gone).
				const overwrite = { overwrite: true };
				const target = fileIn("ci-target.ts", "TARGET");
				const middle = path.join(tmpDir, "ci-middle.ts");
				const link = path.join(tmpDir, "ci-link.ts");
				fs.symlinkSync("ci-target.ts", middle);
				fs.symlinkSync("ci-middle.ts", link);
				for (const onto of [middle, target]) {
					const answer = await serverSends({
						documentChanges: [
							{
								kind: "rename",
								oldUri: uriOf(link),
								newUri: uriOf(onto),
								options: overwrite,
							},
						],
					});
					expect(answer.failureReason).toContain(
						"is a link to its destination",
					);
				}
				expect(fs.readlinkSync(middle)).toBe("ci-target.ts");
				expect(fs.readlinkSync(link)).toBe("ci-middle.ts");

				// A link spelled through a directory link reaches the same entry.
				const real = path.join(tmpDir, "ci-real");
				fs.mkdirSync(real);
				const inReal = path.join(real, "t.ts");
				fs.writeFileSync(inReal, "TARGET");
				fs.symlinkSync("ci-real", path.join(tmpDir, "ci-dirlink"));
				const through = path.join(tmpDir, "ci-through.ts");
				fs.symlinkSync(path.join("ci-dirlink", "t.ts"), through);
				const throughAnswer = await serverSends({
					documentChanges: [
						{
							kind: "rename",
							oldUri: uriOf(through),
							newUri: uriOf(inReal),
							options: overwrite,
						},
					],
				});
				expect(throughAnswer.failureReason).toContain(
					"is a link to its destination",
				);
				expect(fs.readFileSync(inReal, "utf-8")).toBe("TARGET");

				const renameOnto = (from: string, to: string) =>
					serverSends({
						documentChanges: [
							{
								kind: "rename",
								oldUri: uriOf(from),
								newUri: uriOf(to),
								options: overwrite,
							},
						],
					});

				// An absolute link text names the same entry as a relative one.
				const absLink = path.join(tmpDir, "ci-abs.ts");
				fs.symlinkSync(target, absLink);
				expect((await renameOnto(absLink, target)).failureReason).toContain(
					"is a link to its destination",
				);

				// #6285 r3 M1: `..` after a directory link climbs from the link's
				// target, not from its spelling. The kernel resolves this link to
				// ci-target.ts; a lexical fold named a parent of tmpDir instead,
				// and the rename deleted the target.
				fs.mkdirSync(path.join(tmpDir, "ci-sub", "deep"), { recursive: true });
				fs.symlinkSync(
					path.join("ci-sub", "deep"),
					path.join(tmpDir, "ci-deeplink"),
				);
				const dotdot = path.join(tmpDir, "ci-dotdot.ts");
				// Spelled by hand: path.join would fold the `..` this cell needs.
				fs.symlinkSync("ci-deeplink/../../ci-target.ts", dotdot);
				// The JS realpathSync folds `..` lexically too; the kernel does not.
				expect(fs.realpathSync.native(dotdot)).toBe(
					fs.realpathSync.native(target),
				);
				const dotdotAnswer = await renameOnto(dotdot, target);
				expect(dotdotAnswer.applied).toBe(false);
				expect(dotdotAnswer.failureReason).toContain(
					"is a link to its destination",
				);
				expect(fs.readFileSync(target, "utf-8")).toBe("TARGET");

				// A loop never resolves; the preflight refuses it before the guard.
				const loopA = path.join(tmpDir, "ci-loop-a.ts");
				const loopB = path.join(tmpDir, "ci-loop-b.ts");
				fs.symlinkSync("ci-loop-b.ts", loopA);
				fs.symlinkSync("ci-loop-a.ts", loopB);
				expect((await renameOnto(loopA, loopB)).applied).toBe(false);
				expect(fs.readlinkSync(loopA)).toBe("ci-loop-b.ts");
				expect(fs.readlinkSync(loopB)).toBe("ci-loop-a.ts");

				const jTarget = fileIn("j-target.ts", "TARGET");
				const jLink = path.join(tmpDir, "j-link.ts");
				fs.symlinkSync("j-target.ts", jLink);
				const answer = await serverSends({
					documentChanges: [
						{ kind: "delete", uri: uriOf(jTarget) },
						{ kind: "create", uri: uriOf(jTarget) },
						{
							kind: "rename",
							oldUri: uriOf(jLink),
							newUri: uriOf(jTarget),
							options: overwrite,
						},
					],
				});
				expect(answer.applied).toBe(false);
				expect(answer.failedChange).toBe(2);
				expect(answer.failureReason).toContain("is a link to its destination");
				expect(fs.readFileSync(jTarget, "utf-8")).toBe("TARGET");
				expect(fs.readlinkSync(jLink)).toBe("j-target.ts");
			},
		);

		it("RESOURCE_OPERATION_ORDER: a rename onto a hard link of its source follows the destination options (#6276 r2 V1)", async () => {
			// Recurrence: one inode under two names in one directory read as a
			// case-only alias or as nothing at all, so a rename without options
			// answered applied and moved nothing, and with overwrite left the
			// source name behind. Two exact names in the listing are two entries.
			const rename = (
				from: string,
				to: string,
				options?: Record<string, unknown>,
			) =>
				serverSends({
					documentChanges: [
						{
							kind: "rename",
							oldUri: uriOf(from),
							newUri: uriOf(to),
							...(options ? { options } : {}),
						},
					],
				});
			const pair = (name: string, other: string) => {
				const from = fileIn(name, "PRECIOUS");
				const to = path.join(tmpDir, other);
				fs.linkSync(from, to);
				return { from, to };
			};
			const none = pair("v1-none.ts", "v1-none-b.ts");
			const refused = await rename(none.from, none.to);
			expect(refused.applied).toBe(false);
			expect(refused.failureReason).toContain(
				"rename destination already exists",
			);
			expect(fs.readFileSync(none.from, "utf-8")).toBe("PRECIOUS");
			expect(fs.readFileSync(none.to, "utf-8")).toBe("PRECIOUS");

			fs.mkdirSync(path.join(tmpDir, "v1-sub"));
			const across = pair("v1-across.ts", path.join("v1-sub", "b.ts"));
			const acrossAnswer = await rename(across.from, across.to);
			expect(acrossAnswer.failureReason).toContain(
				"rename destination already exists",
			);
			expect(fs.existsSync(across.from)).toBe(true);

			const ignore = pair("v1-ignore.ts", "v1-ignore-b.ts");
			expect(
				await rename(ignore.from, ignore.to, { ignoreIfExists: true }),
			).toEqual({ applied: true });
			expect(fs.existsSync(ignore.from)).toBe(true);

			const over = pair("v1-over.ts", "v1-over-b.ts");
			expect(await rename(over.from, over.to, { overwrite: true })).toEqual({
				applied: true,
			});
			expect(fs.existsSync(over.from)).toBe(false);
			expect(fs.readFileSync(over.to, "utf-8")).toBe("PRECIOUS");

			// Linux only: a case-sensitive filesystem holds both spellings as two
			// entries, which the case-only rule read as one.
			if (process.platform === "linux") {
				const cased = pair("v1-case.ts", "V1-CASE.ts");
				expect(await rename(cased.from, cased.to, { overwrite: true })).toEqual(
					{ applied: true },
				);
				expect(fs.existsSync(cased.from)).toBe(false);
				expect(fs.readFileSync(cased.to, "utf-8")).toBe("PRECIOUS");
			}

			// A listing the client cannot read decides nothing: the edit is
			// refused, never guessed as an alias (which left the source name).
			if (process.platform !== "win32" && process.getuid?.() !== 0) {
				const dir = path.join(tmpDir, "v1-unlisted");
				fs.mkdirSync(dir);
				const from = path.join(dir, "a.ts");
				const to = path.join(dir, "b.ts");
				fs.writeFileSync(from, "PRECIOUS");
				fs.linkSync(from, to);
				fs.chmodSync(dir, 0o311);
				try {
					const answer = await rename(from, to, { overwrite: true });
					expect(answer.applied).toBe(false);
					expect(answer.failureReason).toContain("EACCES");
				} finally {
					fs.chmodSync(dir, 0o755);
				}
				expect(fs.readFileSync(from, "utf-8")).toBe("PRECIOUS");
				expect(fs.readFileSync(to, "utf-8")).toBe("PRECIOUS");
			}
		});

		it("RESOURCE_OPERATION_ORDER: refuses text edits that name one file under two paths (#6285 r1 CR-2)", async () => {
			// Recurrence: hard links A and B of one file, changes listed A, B, A.
			// The second run for A rewrote from A's cached base over B's write,
			// so B's insertion was lost while the edit answered applied.
			const a = fileIn("cr2-a.ts", "a");
			const b = path.join(tmpDir, "cr2-b.ts");
			fs.linkSync(a, b);
			const at1 = {
				start: { line: 0, character: 1 },
				end: { line: 0, character: 1 },
			};
			const answer = await serverSends({
				documentChanges: [
					{
						textDocument: { uri: uriOf(a), version: null },
						edits: [insert("A1-")],
					},
					{
						textDocument: { uri: uriOf(b), version: null },
						edits: [{ range: at1, newText: "-B2" }],
					},
					{
						textDocument: { uri: uriOf(a), version: null },
						edits: [{ range: at1, newText: "-A3" }],
					},
				],
			});
			expect(answer.applied).toBe(false);
			expect(answer.failureReason).toContain("one file under two paths");
			expect(answer.failedChange).toBe(1);
			expect(fs.readFileSync(a, "utf-8")).toBe("a");

			// One file under one path at a time is not two paths: a file edited,
			// renamed, then edited under its new name keeps both edits.
			const c = fileIn("cr2-c.ts", "c");
			const d = path.join(tmpDir, "cr2-d.ts");
			const moved = await serverSends({
				documentChanges: [
					{
						textDocument: { uri: uriOf(c), version: null },
						edits: [insert("C1-")],
					},
					{ kind: "rename", oldUri: uriOf(c), newUri: uriOf(d) },
					{
						// Positions read against the renamed file, C1- included.
						textDocument: { uri: uriOf(d), version: null },
						edits: [
							{
								range: {
									start: { line: 0, character: 4 },
									end: { line: 0, character: 4 },
								},
								newText: "-D2",
							},
						],
					},
				],
			});
			expect(moved).toEqual({ applied: true });
			expect(fs.readFileSync(d, "utf-8")).toBe("C1-c-D2");

			// A hard link renamed away and its name created anew is a new file:
			// editing it and the old file's other link is two files.
			const e = fileIn("cr2-e.ts", "e");
			const f = path.join(tmpDir, "cr2-f.ts");
			fs.linkSync(e, f);
			const away = path.join(tmpDir, "cr2-away.ts");
			const fresh = await serverSends({
				documentChanges: [
					{ kind: "rename", oldUri: uriOf(e), newUri: uriOf(away) },
					{ kind: "create", uri: uriOf(e) },
					{
						textDocument: { uri: uriOf(e), version: null },
						edits: [insert("NEW")],
					},
					{
						textDocument: { uri: uriOf(f), version: null },
						edits: [insert("F-")],
					},
				],
			});
			expect(fresh).toEqual({ applied: true });
			expect(fs.readFileSync(e, "utf-8")).toBe("NEW");
			expect(fs.readFileSync(away, "utf-8")).toBe("F-e");
		});
	});
});

// #4801: `runReadOnlyServerCommand` raced `safeSendRequest` against a timer and
// passed no signal. A server that accepted the command and never answered left
// the request pending for good: no `$/cancelRequest` went out and the
// connection's busy count never dropped, so `ClientRegistry` (which declines to
// evict `isBusy()` clients, client-registry.ts) could never retire the client.
// The warm-attach membership probe takes this route, so each attached read
// could add one more pending request. The commands that share this timeout
// are `executeReadOnlyCommand` callers only: the tsserver `projectInfo`
// membership probe (`fetchTsserverProjectIdentity`) and the didOpen
// project-identity probe (`probeTsserverProjectIdentity`).
// "1": the server ignores the cancel and never answers (the wedged server the
// issue names). "cancel": it answers the cancel with RequestCancelled after
// the client already released the request, a late rejection that must not
// surface as an unhandled one.
async function expectTimedOutProjectInfoReleased(
	mode: "1" | "cancel",
): Promise<void> {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-ro-cancel-"));
	const trace = path.join(tmp, "trace.log");
	const proc = await spawnFakeLspServer({
		cwd: tmp,
		env: {
			...process.env,
			FAKE_LSP_HANG_PROJECT_INFO: mode,
			FAKE_LSP_TRACE_FILE: trace,
		},
	});
	const client = await createLSPClient({
		serverId: "fake",
		process: proc,
		root: tmp,
	});
	try {
		expect(client.isBusy?.()).toBe(false);

		// The request `fetchTsserverProjectIdentity` sends for the warm-attach
		// membership probe, which the server never answers.
		const res = await client.executeReadOnlyCommand(
			"typescript.tsserverRequest",
			[
				"projectInfo",
				{ file: path.join(tmp, "a.ts"), needFileNameList: false },
			],
		);

		expect(res.executed).toBe(false);
		expect(res.reason).toContain("timed out");
		// The client no longer counts the abandoned request, so the registry's
		// eviction predicate reads it as idle. The server never answered the
		// cancel, so this is a local release, not a reply. `runReadOnlyServerCommand`
		// awaits the released request before it returns, so the count is already
		// down when this promise resolves — no polling, and no dependence on how
		// many `async` hops sit between the release and the caller (review F1).
		expect(client.isBusy?.()).toBe(false);
		// #4801: the release is a production-visible fact, not only a test one.
		// Its own record is once per server per session, so a wedged server
		// cannot storm it; a regression of the release leaves this row absent.
		const released = getDegradationSummary().find(
			(group) => group.kind === "lsp-readonly-command-released",
		);
		expect(released?.latestReasons.map((row) => row.subject)).toContain("fake");
		// The connection is still usable after the local release. Its answer
		// also orders the trace: the server reads stdio in order, so it has
		// read the cancel before it answers a request sent after it.
		const next = await client.executeReadOnlyCommand(
			"typescript.tsserverRequest",
			["version"],
		);
		expect(next.executed).toBe(true);
		expect(client.isBusy?.()).toBe(false);
		// The server saw the cancel on the wire, and an answered command is
		// never cancelled: exactly one cancel.
		expect(
			fs
				.readFileSync(trace, "utf-8")
				.split("\n")
				.filter((line) => line === "recv $/cancelRequest"),
		).toHaveLength(1);
	} finally {
		try {
			await client.shutdown();
		} catch {
			/* ignore */
		}
		try {
			await killProcessTree(proc.process, proc.pid);
		} catch {
			/* ignore */
		}
		removeTempDirSync(tmp);
	}
}

describe("LSP Client Integration — a timed-out read-only command is cancelled and released (#4801)", () => {
	it(
		"sends $/cancelRequest and drops the busy count for a projectInfo the server never answers",
		() => expectTimedOutProjectInfoReleased("1"),
		15_000,
	);

	it(
		"sends $/cancelRequest and drops the busy count for a projectInfo the server answers with RequestCancelled",
		() => expectTimedOutProjectInfoReleased("cancel"),
		15_000,
	);
});

/**
 * #5970: a Windows-shaped root or file reaches the wire as a Windows file URI
 * on every host. Before #5970 these builders called `pathToFileURL`, which on
 * Linux reads `C:\repo` as a relative name and sends a URI under the process
 * cwd (`file:///<cwd>/C:%5Crepo`), so the class failed only on a Windows host
 * (#5943, #5954). The expected URIs are written out by hand, not derived from
 * `pathToUri`, so the cells read the wire, not the helper.
 */
describe("LSP Client Integration — Windows-shaped paths reach the wire as Windows file URIs (#5970)", () => {
	const shapes = [
		{
			name: "a drive path",
			root: "C:\\Users\\dev\\repo",
			rootUri: "file:///C:/Users/dev/repo",
			glob: "C:/Users/dev/repo/**",
		},
		{
			name: "a UNC path",
			root: "\\\\server\\share\\repo",
			rootUri: "file://server/share/repo",
			glob: "//server/share/repo/**",
		},
		{
			name: "an 8.3 short name",
			root: "C:\\Users\\RUNNER~1\\repo",
			rootUri: "file:///C:/Users/RUNNER%7E1/repo",
			glob: "C:/Users/RUNNER~1/repo/**",
		},
	] as const;

	// Each rename filter is anchored at the root as the host spells it, so a
	// rename reaches the wire only when the filter match reads the URI as that
	// Windows path (`fileOperationUriCandidates`), not as `/C:/...`.
	it.each(shapes)(
		"initialize, workspaceFolders, willRenameFiles and didRenameFiles carry $name as a Windows URI",
		async ({ root, rootUri, glob }) => {
			const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-win-uri-"));
			const trace = path.join(tmp, "trace.log");
			const proc = await spawnFakeLspServer({
				cwd: tmp,
				env: {
					...process.env,
					FAKE_LSP_TRACE_FILE: trace,
					FAKE_LSP_TRACE_URIS: "1",
					FAKE_LSP_ASK_WORKSPACE_FOLDERS: "1",
					FAKE_LSP_WILL_RENAME: "true",
					FAKE_LSP_DID_RENAME: "true",
					FAKE_LSP_WILL_RENAME_GLOB: glob,
					FAKE_LSP_DID_RENAME_GLOB: glob,
				},
			});
			const client = await createLSPClient({
				serverId: "fake-win-uri",
				process: proc,
				root,
			});
			const oldFile = `${root}\\old.ts`;
			const newFile = `${root}\\new.ts`;
			const traced = (): string[] =>
				fs.existsSync(trace)
					? fs
							.readFileSync(trace, "utf-8")
							.split("\n")
							.filter((line) => line.startsWith("uri "))
					: [];
			try {
				await client.willRenameFiles(oldFile, newFile);
				await client.didRenameFiles(oldFile, newFile);
				const expected = [
					`uri initialize rootUri ${rootUri}`,
					`uri initialize workspaceFolders[0].uri ${rootUri}`,
					`uri workspace/workspaceFolders:result result[0].uri ${rootUri}`,
					`uri workspace/willRenameFiles files[0].oldUri ${rootUri}/old.ts`,
					`uri workspace/willRenameFiles files[0].newUri ${rootUri}/new.ts`,
					`uri workspace/didRenameFiles files[0].oldUri ${rootUri}/old.ts`,
					`uri workspace/didRenameFiles files[0].newUri ${rootUri}/new.ts`,
				];
				// didRenameFiles is a notification and the workspaceFolders answer
				// races the requests, so wait on the trace itself, under a
				// real-clock deadline, until it holds as many lines as expected.
				const lines = await waitFor(
					traced,
					(read) => read.length >= expected.length,
					{ timeoutMs: 5_000 },
				).catch(traced);
				expect([...lines].sort()).toEqual([...expected].sort());
			} finally {
				try {
					await client.shutdown();
				} catch {
					/* ignore */
				}
				try {
					await killProcessTree(proc.process, proc.pid);
				} catch {
					/* ignore */
				}
				removeTempDirSync(tmp);
			}
		},
		15_000,
	);
});
