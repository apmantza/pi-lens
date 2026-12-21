/**
 * #6418: the write-time LSP runner resolves the auxiliary switch for its
 * target file, so a nested project re-enabling ast-grep starts it there while
 * the root's own file stays switched off.
 */
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import lspRunner from "../../../../clients/dispatch/runners/lsp.js";
import { hashDiagnosticContent } from "../../../../clients/lsp/diagnostic-binding.js";
import { INFERRED_PROJECT_MARKER } from "../../../../clients/lsp/inferred-project.js";
import { loadPiLensProjectConfig } from "../../../../clients/project-lens-config.js";
import { resolvePiLensFlag } from "../../../../clients/lens-config.js";
import {
	boundUnixSocketPath,
	diagnosticsIpcPathForCwd,
	WARM_DIAGNOSTICS_SCHEMA_VERSION,
} from "../../../../clients/mcp/ipc.js";
import { normalizeFilePath } from "../../../../clients/path-utils.js";
import {
	configureWarmAttach,
	_warmAttachServerForTests,
	_resetWarmAttachForTests,
	_setWarmAttachForTests,
} from "../../../../clients/warm-attach.js";
import { setupTestEnvironment } from "../../../clients/test-utils.js";
import { ambientSocketNameIsShared } from "../../../support/socket-identity.js";
import { makeLspServiceDouble } from "../../../support/lsp-service-double.js";
import { installLspService } from "../../../support/lsp-service-seam.js";

import {
	markPendingAuxiliaryCoverage,
	pendingAuxiliaryCoverageSize,
	resetPendingAuxiliaryCoverage,
	drainPendingAuxiliaryCoverage,
} from "../../../../clients/lsp/pending-aux-coverage.js";
import { once } from "node:events";

describe("LSP dispatch runner per-file auxiliary switch (#6418)", () => {
	let workspace: string;
	let cleanup: () => void;
	let touchFile: ReturnType<typeof vi.fn>;
	let membershipProbe: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		const env = setupTestEnvironment("pi-lens-lsp-runner-nested-6418-");
		workspace = fs.realpathSync(env.tmpDir);
		cleanup = () => env.cleanup();
		const pkg = path.join(workspace, "pkg");
		fs.mkdirSync(pkg, { recursive: true });
		fs.writeFileSync(
			path.join(workspace, ".pi-lens.json"),
			JSON.stringify({ astGrep: { enabled: false } }),
		);
		fs.writeFileSync(
			path.join(pkg, ".pi-lens.json"),
			JSON.stringify({ astGrep: { enabled: true } }),
		);
		for (const file of [
			path.join(workspace, "root.ts"),
			path.join(pkg, "nested.ts"),
		]) {
			fs.writeFileSync(file, "export const x = 1;\n");
		}
		touchFile = vi.fn(async (_file: string, content: string) => ({
			diags: [],
			confirmation: "confirmed",
			primaryAnswered: true,
			binding: {
				contentHash: hashDiagnosticContent(content),
				boundToCurrentDisk: true,
			},
		}));
		membershipProbe = vi.fn(async () => ({
			executed: true,
			result: {
				success: true,
				body: { configFileName: "/dev/null/inferredProject1*" },
			},
		}));
		installLspService(
			makeLspServiceDouble({
				supportsLSP: vi.fn(() => true),
				touchFile,
				getDiagnosticsHealth: vi.fn(() => undefined),
				executeReadOnlyCommandOnLiveClient: membershipProbe,
			}) as never,
		);
	});

	afterEach(() => {
		cleanup();
	});

	function getFlag(
		name: string,
		filePath?: string,
	): boolean | string | undefined {
		return resolvePiLensFlag(
			name,
			undefined,
			undefined,
			loadPiLensProjectConfig(workspace),
			filePath,
			workspace,
		);
	}

	it("starts a nested-enabled auxiliary and leaves the root-disabled file without it", async () => {
		const nested = path.join(workspace, "pkg", "nested.ts");
		const rootFile = path.join(workspace, "root.ts");
		await lspRunner.run({
			filePath: nested,
			cwd: workspace,
			fileRole: "source",
			pi: { getFlag },
		} as never);
		const nestedOptions = touchFile.mock.calls[0]?.[2] as {
			auxiliaryServerIds?: readonly string[];
		};
		expect(nestedOptions.auxiliaryServerIds).toContain("ast-grep");

		touchFile.mockClear();
		await lspRunner.run({
			filePath: rootFile,
			cwd: workspace,
			fileRole: "source",
			pi: { getFlag },
		} as never);
		const rootOptions = touchFile.mock.calls[0]?.[2] as {
			auxiliaryServerIds?: readonly string[];
		};
		expect(rootOptions.auxiliaryServerIds).not.toContain("ast-grep");
	});

	// #6418: the write-time runner's warm-attach call must carry the target's
	// enabled auxiliaries, or an incumbent answers primary-only and the runner
	// records that as covering scanners the requester asked for. The stub
	// incumbent records the request that reaches it.
	it.skipIf(ambientSocketNameIsShared(process.ppid))(
		"passes the target's auxiliary ids on the warm-attach request (#6418)",
		async () => {
			const homeEnv = setupTestEnvironment(
				"pi-lens-lsp-runner-warm-home-6418-",
			);
			const savedHome = process.env.PI_LENS_HOME;
			process.env.PI_LENS_HOME = homeEnv.tmpDir;
			const now = new Date().toISOString();
			fs.writeFileSync(
				path.join(homeEnv.tmpDir, "instances.json"),
				JSON.stringify({
					instances: [
						{
							pid: process.ppid,
							startedAt: now,
							projectRoot: normalizeFilePath(workspace),
							lspChildren: [],
							lspChildCount: 0,
							rssBytes: 1,
							heartbeatAt: now,
						},
					],
				}),
			);
			_setWarmAttachForTests(workspace, process.ppid);
			let seen:
				| { auxiliaryServerIds?: string[]; sessionId?: string }
				| undefined;
			const server = net.createServer((socket) => {
				socket.setEncoding("utf8");
				let buffer = "";
				socket.on("data", (chunk: string) => {
					buffer += chunk;
					const nl = buffer.indexOf("\n");
					if (nl === -1) return;
					const request = JSON.parse(buffer.slice(0, nl)) as {
						contentHash: string;
						auxiliaryServerIds?: string[];
						sessionId?: string;
					};
					seen = request;
					socket.end(
						`${JSON.stringify({
							result: {
								route: "diagnostics",
								version: WARM_DIAGNOSTICS_SCHEMA_VERSION,
								diagnostics: [],
								contentHash: request.contentHash,
								servedAt: Date.now(),
								fresh: true,
								inconclusive: false,
								confirmation: "confirmed",
								primaryAnswered: true,
								binding: { boundToCurrentDisk: true },
							},
						})}\n`,
					);
				});
			});
			const bound = boundUnixSocketPath(
				diagnosticsIpcPathForCwd(workspace, process.ppid),
			);
			await new Promise<void>((resolve) => server.listen(bound, resolve));
			try {
				const nested = path.join(workspace, "pkg", "nested.ts");
				await lspRunner.run({
					filePath: nested,
					cwd: workspace,
					fileRole: "source",
					sessionId: "requester-session",
					pi: { getFlag },
				} as never);
				expect(seen?.auxiliaryServerIds).toContain("ast-grep");
				expect(seen?.sessionId).toBe("requester-session");
			} finally {
				(
					server as net.Server & { closeAllConnections?: () => void }
				).closeAllConnections?.();
				await new Promise<void>((resolve) => server.close(() => resolve()));
				if (process.platform !== "win32") fs.rmSync(bound, { force: true });
				_resetWarmAttachForTests();
				if (savedHome === undefined) delete process.env.PI_LENS_HOME;
				else process.env.PI_LENS_HOME = savedHome;
				homeEnv.cleanup();
			}
		},
	);
	// Real startServer/serveRequest and IPC client; only the LSP process boundary
	// is doubled. Rebind the production listener to the live parent’s endpoint
	// for this unique fixture root so peer selection never needs a fabricated pid.
	it
		.skipIf(ambientSocketNameIsShared(process.ppid))
		.each(["deferred", "answered", "finding", "crashed"])(
		"owns late auxiliary delivery after a warm %s answer (#6427 C2.1)",
		async (outcome) => {
			const homeEnv = setupTestEnvironment("pi-lens-warm-deferred-6427-");
			vi.stubEnv("PI_LENS_HOME", homeEnv.tmpDir);
			vi.stubEnv("PI_LENS_WARM_ATTACH", "1");
			resetPendingAuxiliaryCoverage();
			let incumbentPairs = 0;
			const row = {
				serverId: "ast-grep",
				source: "ast-grep",
				severity: 1,
				message: "warm finding",
				range: {
					start: { line: 0, character: 0 },
					end: { line: 0, character: 1 },
				},
			};
			touchFile.mockImplementation(
				async (file: string, content: string, options: { source?: string }) => {
					const incumbent = options.source === "warm-attach-incumbent";
					if (outcome === "deferred") {
						markPendingAuxiliaryCoverage(file, ["ast-grep"], Date.now());
						if (incumbent) {
							incumbentPairs = pendingAuxiliaryCoverageSize();
							// Separate process stores: remove the incumbent's pairs from this
							// in-process fixture before the requester resumes.
							drainPendingAuxiliaryCoverage();
						}
					}
					return {
						diags: outcome === "finding" ? [row] : [],
						primaryAnswered: true,
						confirmation:
							outcome === "deferred" || outcome === "crashed"
								? "partial"
								: "confirmed",
						unconfirmedServerIds:
							outcome === "deferred" || outcome === "crashed"
								? ["ast-grep"]
								: [],
						deferredServerIds: outcome === "deferred" ? ["ast-grep"] : [],
						answeredServerIds:
							outcome === "answered" || outcome === "finding"
								? ["ast-grep"]
								: [],
						binding: {
							contentHash: hashDiagnosticContent(content),
							boundToCurrentDisk: true,
						},
					};
				},
			);
			await configureWarmAttach(workspace);
			const server = _warmAttachServerForTests()!;
			try {
				expect(server).toBeDefined();
				if (!server.listening) await once(server, "listening");
				await new Promise<void>((resolve) => server.close(() => resolve()));
				await new Promise<void>((resolve) =>
					server.listen(
						boundUnixSocketPath(
							diagnosticsIpcPathForCwd(workspace, process.ppid),
						),
						resolve,
					),
				);
				const now = new Date().toISOString();
				fs.writeFileSync(
					path.join(homeEnv.tmpDir, "instances.json"),
					JSON.stringify({
						instances: [
							{
								pid: process.ppid,
								startedAt: now,
								heartbeatAt: now,
								projectRoot: normalizeFilePath(workspace),
								lspChildren: [],
								lspChildCount: 0,
								rssBytes: 1,
							},
						],
					}),
				);
				_setWarmAttachForTests(workspace, process.ppid);
				const result = await lspRunner.run({
					filePath: path.join(workspace, "pkg", "nested.ts"),
					cwd: workspace,
					fileRole: "source",
					pi: { getFlag },
				} as never);
				expect(
					touchFile.mock.calls.filter(
						(call) => call[2]?.source === "warm-attach-incumbent",
					),
				).toHaveLength(1);
				const local = touchFile.mock.calls.filter(
					(call) => call[2]?.source === "dispatch-lsp-runner",
				);
				if (outcome === "deferred") {
					expect(incumbentPairs).toBe(1);
					expect(local).toHaveLength(1);
					expect(local[0]?.[2]).toMatchObject({
						clientScope: "with-auxiliary",
						auxiliaryServerIds: expect.arrayContaining(["ast-grep"]),
						saved: true,
					});
					expect(pendingAuxiliaryCoverageSize()).toBe(1);
					expect(result.deferredServerIds).toEqual(["ast-grep"]);
					expect(result.unconfirmedServerIds).toContain("ast-grep");
				} else {
					expect(local).toHaveLength(0);
					expect(pendingAuxiliaryCoverageSize()).toBe(0);
					if (outcome === "crashed")
						expect(result.unconfirmedServerIds).toContain("ast-grep");
					if (outcome === "finding")
						expect(
							result.diagnostics.some((d) => d.message === "warm finding"),
						).toBe(true);
				}
			} finally {
				await new Promise<void>((resolve) => server.close(() => resolve()));
				_resetWarmAttachForTests();
				resetPendingAuxiliaryCoverage();
				vi.unstubAllEnvs();
				homeEnv.cleanup();
			}
		},
	);
	it
		.skipIf(ambientSocketNameIsShared(process.ppid))
		.each([
			"undefined",
			"undefined-no-identity",
			"outside-project-root",
			"inconclusive-warm-finding",
		])(
		"keeps the warm primary finding when deferred local collection fails (%s) (#6427 C1.1)",
		async (failure) => {
			const homeEnv = setupTestEnvironment("pi-lens-warm-fallback-6427-");
			vi.stubEnv("PI_LENS_HOME", homeEnv.tmpDir);
			vi.stubEnv("PI_LENS_WARM_ATTACH", "1");
			resetPendingAuxiliaryCoverage();
			if (failure === "undefined-no-identity") {
				membershipProbe.mockResolvedValue({ executed: false });
			}
			const warmRow = {
				serverId: "typescript",
				source: "typescript",
				severity: 1,
				message: "warm primary finding",
				range: {
					start: { line: 0, character: 0 },
					end: { line: 0, character: 1 },
				},
			};
			const incumbentOptions: Array<{
				source?: string;
				sessionId?: string;
			}> = [];
			touchFile.mockImplementation(
				async (
					_file: string,
					content: string,
					options: { source?: string; sessionId?: string },
				) => {
					const incumbent = options.source === "warm-attach-incumbent";
					if (incumbent) {
						incumbentOptions.push({
							source: options.source,
							sessionId: options.sessionId,
						});
						return {
							diags: [warmRow],
							primaryAnswered: true,
							confirmation: "partial",
							unconfirmedServerIds: ["ast-grep"],
							deferredServerIds: ["ast-grep"],
							answeredServerIds: ["opengrep"],
							projectIdentity: {
								projectKind: "inferred" as const,
								association: "associated" as const,
							},
							binding: {
								contentHash: hashDiagnosticContent(content),
								boundToCurrentDisk: true,
							},
						};
					}
					if (failure === "undefined" || failure === "undefined-no-identity") {
						return undefined;
					}
					if (failure === "outside-project-root") {
						return { diags: [], skipReason: "outside-project-root" as const };
					}
					return {
						diags: [],
						inconclusive: true,
						inconclusiveReason: "diagnostics-timeout" as const,
					};
				},
			);
			await configureWarmAttach(workspace);
			const server = _warmAttachServerForTests()!;
			try {
				expect(server).toBeDefined();
				if (!server.listening) await once(server, "listening");
				await new Promise<void>((resolve) => server.close(() => resolve()));
				await new Promise<void>((resolve) =>
					server.listen(
						boundUnixSocketPath(
							diagnosticsIpcPathForCwd(workspace, process.ppid),
						),
						resolve,
					),
				);
				const now = new Date().toISOString();
				fs.writeFileSync(
					path.join(homeEnv.tmpDir, "instances.json"),
					JSON.stringify({
						instances: [
							{
								pid: process.ppid,
								startedAt: now,
								heartbeatAt: now,
								projectRoot: normalizeFilePath(workspace),
								lspChildren: [],
								lspChildCount: 0,
								rssBytes: 1,
							},
						],
					}),
				);
				_setWarmAttachForTests(workspace, process.ppid);
				const result = await lspRunner.run({
					filePath: path.join(workspace, "pkg", "nested.ts"),
					cwd: workspace,
					fileRole: "source",
					sessionId: "requester-session",
					pi: { getFlag },
				} as never);
				const local = touchFile.mock.calls.filter(
					(call) => call[2]?.source === "dispatch-lsp-runner",
				);
				expect(local).toHaveLength(1);
				expect(local[0]?.[2]).toMatchObject({
					clientScope: "with-auxiliary",
					saved: true,
				});
				const primary = result.diagnostics.find((d) =>
					d.message.includes("warm primary finding"),
				);
				expect(primary).toBeDefined();
				expect(primary?.message.includes(INFERRED_PROJECT_MARKER)).toBe(
					failure !== "undefined-no-identity",
				);
				expect(result.status).not.toBe("skipped");
				expect(result.unconfirmedServerIds).toContain("ast-grep");
				expect(result.deferredServerIds ?? []).not.toContain("ast-grep");
				expect(result.answeredServerIds).toContain("opengrep");
				expect(membershipProbe).toHaveBeenCalledTimes(1);
				expect(incumbentOptions).toEqual([
					{
						source: "warm-attach-incumbent",
						sessionId: "requester-session",
					},
				]);
			} finally {
				await new Promise<void>((resolve) => server.close(() => resolve()));
				_resetWarmAttachForTests();
				resetPendingAuxiliaryCoverage();
				vi.unstubAllEnvs();
				homeEnv.cleanup();
			}
		},
	);

	it.skipIf(ambientSocketNameIsShared(process.ppid))(
		"skips with the local reason and names the deferred gap when warm and local have no primary findings (#6427 C1.1)",
		async () => {
			const homeEnv = setupTestEnvironment("pi-lens-warm-skip-6427-");
			vi.stubEnv("PI_LENS_HOME", homeEnv.tmpDir);
			vi.stubEnv("PI_LENS_WARM_ATTACH", "1");
			resetPendingAuxiliaryCoverage();
			touchFile.mockImplementation(
				async (
					_file: string,
					content: string,
					options: { source?: string },
				) => {
					if (options.source === "warm-attach-incumbent") {
						return {
							diags: [],
							primaryAnswered: true,
							confirmation: "partial",
							unconfirmedServerIds: ["ast-grep"],
							deferredServerIds: ["ast-grep"],
							binding: {
								contentHash: hashDiagnosticContent(content),
								boundToCurrentDisk: true,
							},
						};
					}
					return {
						diags: [],
						inconclusive: true,
						inconclusiveReason: "diagnostics-timeout" as const,
					};
				},
			);
			await configureWarmAttach(workspace);
			const server = _warmAttachServerForTests()!;
			try {
				expect(server).toBeDefined();
				if (!server.listening) await once(server, "listening");
				await new Promise<void>((resolve) => server.close(() => resolve()));
				await new Promise<void>((resolve) =>
					server.listen(
						boundUnixSocketPath(
							diagnosticsIpcPathForCwd(workspace, process.ppid),
						),
						resolve,
					),
				);
				const now = new Date().toISOString();
				fs.writeFileSync(
					path.join(homeEnv.tmpDir, "instances.json"),
					JSON.stringify({
						instances: [
							{
								pid: process.ppid,
								startedAt: now,
								heartbeatAt: now,
								projectRoot: normalizeFilePath(workspace),
								lspChildren: [],
								lspChildCount: 0,
								rssBytes: 1,
							},
						],
					}),
				);
				_setWarmAttachForTests(workspace, process.ppid);
				const result = await lspRunner.run({
					filePath: path.join(workspace, "pkg", "nested.ts"),
					cwd: workspace,
					fileRole: "source",
					pi: { getFlag },
				} as never);
				expect(result.status).toBe("skipped");
				expect(result.inconclusiveReason).toBe("diagnostics-timeout");
				expect(result.unconfirmedServerIds ?? []).toContain("ast-grep");
			} finally {
				await new Promise<void>((resolve) => server.close(() => resolve()));
				_resetWarmAttachForTests();
				resetPendingAuxiliaryCoverage();
				vi.unstubAllEnvs();
				homeEnv.cleanup();
			}
		},
	);
});
