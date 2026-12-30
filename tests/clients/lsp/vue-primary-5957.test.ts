// flake-shape: real-process-spawn — #5957 needs the real service acquisition and didOpen wire; only the child process is doubled.
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeLoggedPath } from "../../../clients/path-utils.js";
import { setProjectTrustState } from "../../../clients/project-trust.js";
import * as launchBoundary from "../../../clients/lsp/launch.js";
import { getManagedToolsDir } from "../../../clients/installer/index.js";
import {
	resetDegradationLedger,
	getDegradationSummary,
	getDegradationLedgerGeneration,
} from "../../../clients/degradation-ledger.js";
import {
	flushLatencyLog,
	getLatencyLogPath,
} from "../../../clients/latency-logger.js";
import { readNdjsonRows } from "../../support/ndjson-rows.js";
import { LSPService } from "../../../clients/lsp/index.js";
import { TypeScriptServer, VueServer } from "../../../clients/lsp/server.js";
import type { LSPSpawnResult } from "../../../clients/lsp/server.js";
import {
	setSessionRootConfig,
	registerSessionRoot,
} from "../../../clients/lsp/session-roots.js";
import { registerLSPConfig } from "../../../clients/lsp/config.js";
import { spawnFakeLspServer } from "../../support/fake-lsp-server.js";
import { suspendAt } from "../interleaving-kit.js";
import {
	recordSuccessfulLspSpawn,
	_clearSuccessfulLspSpawnHistoryForTests,
} from "../../../clients/lsp/spawn-history.js";
import { setupTestEnvironment } from "../test-utils.js";

describe("Vue primary admission (#5957)", () => {
	let env: ReturnType<typeof setupTestEnvironment>;
	let service: LSPService;
	let file: string;
	let trace: string;
	let vueSpawn: ReturnType<typeof vi.spyOn>;
	beforeEach(() => {
		resetDegradationLedger();
		_clearSuccessfulLspSpawnHistoryForTests();
		setProjectTrustState("trusted");
		env = setupTestEnvironment("pi-lens-vue-5957-");
		file = path.join(env.tmpDir, "App.vue");
		trace = path.join(env.tmpDir, "wire.log");
		fs.writeFileSync(file, "const count: number = 'bad';");
		fs.writeFileSync(
			path.join(env.tmpDir, "package.json"),
			'{"dependencies":{"vue":"3"}}',
		);
		fs.writeFileSync(path.join(env.tmpDir, "tsconfig.json"), "{}");
		service = new LSPService(undefined, env.tmpDir);
		registerSessionRoot(env.tmpDir);
		setSessionRootConfig(
			env.tmpDir,
			registerLSPConfig({
				disabledServers: ["biome", "oxlint", "eslint", "opengrep", "fallow"],
			}),
		);
		vueSpawn = vi.spyOn(VueServer, "spawn").mockResolvedValue(undefined);
	});
	afterEach(async () => {
		await service.shutdown();
		_clearSuccessfulLspSpawnHistoryForTests();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		env.cleanup();
	});
	function launch(
		variant: LSPSpawnResult["launchVariant"] = "classic",
		plugin: boolean | string = true,
	) {
		return vi.spyOn(TypeScriptServer, "spawn").mockImplementation(async () => ({
			process: await fakeServer(trace, {
				FAKE_LSP_TRACE_LANGUAGE_ID: "1",
				FAKE_LSP_DIAGNOSTIC_SOURCE: "typescript",
				FAKE_LSP_DIAGNOSTIC_CODE: "2322",
				FAKE_LSP_DIAGNOSTIC_MESSAGE:
					"Type 'string' is not assignable to type 'number'.",
			}),
			launchVariant: variant,
			initialization: plugin
				? {
						plugins: [
							{
								name:
									typeof plugin === "string"
										? plugin
										: "@vue/typescript-plugin",
								location: env.tmpDir,
								languages: ["vue"],
							},
						],
					}
				: {},
		}));
	}
	const options = {
		collectDiagnostics: true,
		nameUnansweredPrimaries: true,
		maxDiagnosticsWaitMs: 2000,
		maxClientWaitMs: 3000,
	};
	const wire = () =>
		fs.existsSync(trace) ? fs.readFileSync(trace, "utf8") : "";
	// The one child-process double: the fake server, tracing to `traceFile`.
	const fakeServer = (traceFile: string, extra: Record<string, string> = {}) =>
		spawnFakeLspServer({
			cwd: env.tmpDir,
			env: { ...process.env, FAKE_LSP_TRACE_FILE: traceFile, ...extra },
		});
	it("T1 opens Vue on TypeScript and returns its finding", async () => {
		launch();
		const result = await service.touchFile(
			file,
			fs.readFileSync(file, "utf8"),
			options,
		);
		expect(result).toBeDefined();
		expect(result?.inconclusive).not.toBe(true);
		expect(result?.diags).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					source: "typescript",
					serverId: "typescript",
					code: "2322",
				}),
			]),
		);
		expect(wire()).toContain(`language ${pathToFileURL(file).href} vue`);
	});
	it("T2 confirms clean and sees a re-seeded finding", async () => {
		launch();
		const clean = await service.touchFile(file, "// fake-lsp-clean", options);
		expect(clean).toBeDefined();
		expect(clean?.inconclusive).not.toBe(true);
		expect(clean?.diags).toEqual([]);
		const seeded = await service.touchFile(
			file,
			"const count: number = 'bad';",
			options,
		);
		expect(seeded).toBeDefined();
		expect(seeded?.inconclusive).not.toBe(true);
		expect(seeded?.diags.length).toBeGreaterThan(0);
	});
	it("T3 native TS stays live for TS and never opens Vue", async () => {
		launch("native-ts7", false);
		const ts = path.join(env.tmpDir, "main.ts");
		fs.writeFileSync(ts, "const n = 1;");
		await service.touchFile(ts, "const n = 1;", options);
		const result = await service.touchFile(file, "const n = 2;", options);
		expect(result?.inconclusiveServerIds).toContain("typescript");
		expect(result?.inconclusiveReason).toBe("primary-unavailable");
		expect(wire()).not.toContain(
			`recv textDocument/didOpen ${pathToFileURL(file).href}`,
		);
		expect(await service.getWarmClientForFile(ts)).toBeDefined();
	});
	it("T4 plugin-less classic declines Vue on repeated touches", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		launch("classic", false);
		for (let n = 0; n < 3; n++) {
			const result = await service.touchFile(file, `const n = ${n};`, options);
			expect(result?.inconclusiveServerIds).toContain("typescript");
			expect(result?.inconclusiveReason).toBe("primary-unavailable");
		}
		expect(wire()).not.toContain(
			`recv textDocument/didOpen ${pathToFileURL(file).href}`,
		);
		await flushLatencyLog();
		const sink = readNdjsonRows(getLatencyLogPath());
		expect(sink.skipped).toBe(0);
		const rows = sink.rows.filter(
			(row) =>
				row.phase === "degradation_ledger" &&
				(row.metadata as Record<string, unknown>)?.kind ===
					"lsp-registry-decision" &&
				(row.metadata as Record<string, unknown>)?.ledgerGeneration ===
					getDegradationLedgerGeneration() &&
				String((row.metadata as Record<string, unknown>)?.subject).startsWith(
					"document-declined:typescript:",
				),
		);
		expect(rows).toHaveLength(1);
	});
	// #5957 r4: candidacy lowercases the extension (fileMatchKeys), so the served
	// check must too; an `App.VUE` read as non-Vue reached plugin-less TypeScript.
	it.each(["classic", "native-ts7"] as const)(
		"U1 uppercase .VUE is declined by plugin-less %s, never clean",
		async (variant) => {
			launch(variant, false);
			const upper = path.join(env.tmpDir, "App.VUE");
			fs.writeFileSync(upper, "const n = 1;");
			const result = await service.touchFile(upper, "const n = 2;", options);
			expect(result?.inconclusiveServerIds).toContain("typescript");
			expect(result?.inconclusiveReason).toBe("primary-unavailable");
			expect(wire()).not.toContain(
				`recv textDocument/didOpen ${pathToFileURL(upper).href}`,
			);
		},
	);
	it("U2 uppercase .VUE is served by classic TypeScript with the plugin", async () => {
		launch();
		const upper = path.join(env.tmpDir, "App.VUE");
		fs.writeFileSync(upper, "const n = 1;");
		const result = await service.touchFile(upper, "const n = 2;", options);
		expect(result?.inconclusive).not.toBe(true);
		expect(wire()).toContain(
			`recv textDocument/didOpen ${pathToFileURL(upper).href}`,
		);
	});
	// A launch that names a different plugin, or a non-classic launch that
	// carries the Vue plugin, does not run the Vue plugin for this document.
	it.each([
		{ variant: "classic", plugin: "@other/plugin" },
		{ variant: "native-ts7", plugin: true },
	] as const)(
		"A1 $variant launch with plugin $plugin declines Vue",
		async ({ variant, plugin }) => {
			launch(variant, plugin);
			const result = await service.touchFile(file, "const n = 2;", options);
			expect(result?.inconclusiveServerIds).toContain("typescript");
			expect(result?.inconclusiveReason).toBe("primary-unavailable");
			expect(wire()).not.toContain(
				`recv textDocument/didOpen ${pathToFileURL(file).href}`,
			);
		},
	);
	it("T6 aggregate scope suppresses Vue when TypeScript serves", async () => {
		launch();
		const result = await service.touchFile(file, "const n = 1;", {
			...options,
			clientScope: "all",
		});
		expect(result).toBeDefined();
		expect(result?.inconclusive).not.toBe(true);
		expect(vueSpawn).not.toHaveBeenCalled();
	});
	// #5957 r2 F3/F11: a Vue fallback that is acquired and answers clean beside
	// a declined (plugin-less classic) TypeScript must not read as the file's
	// primary answer. Recurrence it prevents: the #5014 stand-in rule
	// (`unansweredPrimaries`) neutered with every other vue case still green.
	it("T6 aggregate fallback cannot answer for declined TypeScript", async () => {
		launch("classic", false);
		const vueTrace = path.join(env.tmpDir, "vue-wire.log");
		vueSpawn.mockImplementation(async () => ({
			process: await fakeServer(vueTrace, { FAKE_LSP_TRACE_LANGUAGE_ID: "1" }),
		}));
		const result = await service.touchFile(file, "// fake-lsp-clean", {
			...options,
			clientScope: "all",
		});
		expect(vueSpawn).toHaveBeenCalled();
		expect(fs.readFileSync(vueTrace, "utf8")).toContain(
			`recv textDocument/didOpen ${pathToFileURL(file).href}`,
		);
		expect(wire()).not.toContain(
			`recv textDocument/didOpen ${pathToFileURL(file).href}`,
		);
		expect(result?.inconclusive).toBe(true);
		expect(result?.inconclusiveReason).toBe("primary-unavailable");
		expect(result?.inconclusiveServerIds).toContain("typescript");
	});
	it("T7 reuses TypeScript started before the first Vue file", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const spawn = launch();
		const ts = path.join(env.tmpDir, "main.ts");
		fs.writeFileSync(ts, "const n = 1;");
		await service.touchFile(ts, "const n = 1;", options);
		const result = await service.touchFile(file, "const n = 2;", options);
		expect(result).toBeDefined();
		expect(result?.inconclusive).not.toBe(true);
		expect(spawn).toHaveBeenCalledTimes(1);
		expect(wire()).toContain(
			`recv textDocument/didOpen ${pathToFileURL(file).href}`,
		);
		await flushLatencyLog();
		const sink = readNdjsonRows(getLatencyLogPath());
		expect(sink.skipped).toBe(0);
		expect(sink.rows).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					phase: "lsp_client_selected",
					filePath: normalizeLoggedPath(file),
					metadata: expect.objectContaining({
						serverId: "typescript",
						outcome: "warm-reuse",
					}),
				}),
			]),
		);
	});
	// The real classic launch (launchClassicTypeScript) against a provisioned
	// project; only the child process is doubled, and it records the
	// initializationOptions the wrapper would have received.
	async function classicInit(opts: {
		trust: "trusted" | "unknown";
		copy: "managed" | "local";
		vueRoot?: boolean;
		userPlugins?: Record<string, unknown>[];
	}) {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		// #4296: the managed plugin can load the project's vueCompilerOptions.plugins.
		const store = getManagedToolsDir();
		const write = (p: string, text: string) => {
			fs.mkdirSync(path.dirname(p), { recursive: true });
			fs.writeFileSync(p, text, { mode: 0o755 });
		};
		write(
			path.join(store, "node_modules/typescript/package.json"),
			'{"version":"5.9.3"}',
		);
		write(
			path.join(store, "node_modules/typescript/lib/tsserver.js"),
			"// managed compiler fixture",
		);
		write(
			path.join(store, "node_modules/.bin/tsc"),
			'#!/usr/bin/env node\nconsole.log("Version 5.9.3");\n',
		);
		// Windows finds a managed bin by its shim (`tsc.cmd`), never the bare name,
		// so without this the compiler read as absent and no classic launch ran
		// (#6122).
		if (process.platform === "win32")
			write(
				path.join(store, "node_modules/.bin/tsc.cmd"),
				"@echo Version 5.9.3\r\n",
			);
		write(
			path.join(store, "node_modules/@vue/typescript-plugin/package.json"),
			"{}",
		);
		write(
			path.join(env.tmpDir, "node_modules/.bin/typescript-language-server"),
			"#!/usr/bin/env node\n",
		);
		if (opts.vueRoot !== false)
			write(
				path.join(env.tmpDir, "node_modules/vue/package.json"),
				'{"version":"3.5.47"}',
			);
		if (opts.copy === "local") {
			fs.unlinkSync(
				path.join(store, "node_modules/@vue/typescript-plugin/package.json"),
			);
			write(
				path.join(
					env.tmpDir,
					"node_modules/@vue/typescript-plugin/package.json",
				),
				"{}",
			);
		} else
			write(
				path.join(
					env.tmpDir,
					"node_modules/@vue/typescript-plugin/package.json",
				),
				"{}",
			);
		if (opts.userPlugins)
			setSessionRootConfig(
				env.tmpDir,
				registerLSPConfig({
					disabledServers: ["biome", "oxlint", "eslint", "opengrep", "fallow"],
					serverOverrides: {
						typescript: {
							initializationOptions: { plugins: opts.userPlugins },
						},
					},
				}),
			);
		setProjectTrustState(opts.trust);
		vi.spyOn(process, "cwd").mockReturnValue(env.tmpDir);
		const original = launchBoundary.launchLSP;
		vi.spyOn(launchBoundary, "launchLSP").mockImplementation(
			async (command, args, o) => {
				if (command === process.execPath) return original(command, args, o);
				return fakeServer(trace, { FAKE_LSP_TRACE_CONFIG: "1" });
			},
		);
		const ts = path.join(env.tmpDir, "main.ts");
		fs.writeFileSync(ts, "const n = 1;");
		const acquired = await service.getClientForFile(ts);
		expect(acquired?.client.getLaunchVariant()).toBe("classic");
		const line = wire()
			.split("\n")
			.find((l) => l.startsWith("init-options "));
		expect(line).toBeDefined();
		return {
			store,
			init: JSON.parse(line!.slice("init-options ".length)),
		};
	}
	it.each([
		{ trust: "trusted", copy: "managed" },
		{ trust: "trusted", copy: "local" },
		{ trust: "unknown", copy: "managed" },
		{ trust: "unknown", copy: "local" },
	] as const)(
		"T5 $trust $copy Vue plugin admission reaches initialize",
		async ({ trust, copy }) => {
			const { store, init } = await classicInit({ trust, copy });
			if (trust === "trusted")
				expect(init.plugins).toEqual([
					expect.objectContaining({
						name: "@vue/typescript-plugin",
						location: path.join(
							copy === "managed" ? store : env.tmpDir,
							"node_modules/@vue/typescript-plugin",
						),
					}),
				]);
			else {
				// A launch with nothing admitted sends no `plugins` key at all, so it
				// cannot override anything the user configured (#5957 r2 F8).
				expect(init).not.toHaveProperty("plugins");
				expect(
					getDegradationSummary().find(
						(group) => group.kind === "lsp-registry-decision",
					)?.latestReasons,
				).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							reason: "Vue plugin not admitted for project code",
						}),
					]),
				);
				await flushLatencyLog();
				const sink = readNdjsonRows(getLatencyLogPath());
				expect(sink.skipped).toBe(0);
				expect(
					sink.rows.filter(
						(row) =>
							row.phase === "degradation_ledger" &&
							(row.metadata as Record<string, unknown>)?.kind ===
								"lsp-registry-decision" &&
							(row.metadata as Record<string, unknown>)?.ledgerGeneration ===
								getDegradationLedgerGeneration() &&
							String(
								(row.metadata as Record<string, unknown>)?.subject,
							).endsWith(":typescript-plugin"),
					),
				).toHaveLength(1);

				const result = await service.touchFile(file, "const n = 1;", options);
				expect(result?.inconclusiveReason).toBe("primary-unavailable");
				expect(result?.inconclusiveServerIds).toContain("typescript");
			}
		},
	);
	// #5957 r2 F1/F7/F8: the classic merge replaces arrays and the launch comes
	// last, so a Vue root's launch `plugins` erased the user's
	// serverOverrides.typescript.initializationOptions.plugins (the not-admitted
	// arm sent `[]`). The Vue plugin appends to the user's list.
	describe("user-configured TypeScript plugins survive the Vue launch", () => {
		const userPlugin = {
			name: "user-plugin",
			location: "/opt/user-plugin",
		};
		it("a Vue root sends the user plugin then the Vue plugin", async () => {
			const { store, init } = await classicInit({
				trust: "trusted",
				copy: "managed",
				userPlugins: [userPlugin],
			});
			expect(init.plugins).toEqual([
				userPlugin,
				expect.objectContaining({
					name: "@vue/typescript-plugin",
					location: path.join(store, "node_modules/@vue/typescript-plugin"),
				}),
			]);
		});
		it("a Vue root whose plugin is not admitted keeps the user plugin", async () => {
			const { init } = await classicInit({
				trust: "unknown",
				copy: "managed",
				userPlugins: [userPlugin],
			});
			expect(init.plugins).toEqual([userPlugin]);
		});
		it("a non-Vue root is unchanged", async () => {
			const { init } = await classicInit({
				trust: "trusted",
				copy: "managed",
				vueRoot: false,
				userPlugins: [userPlugin],
			});
			expect(init.plugins).toEqual([userPlugin]);
		});
		it("a user entry named like the Vue plugin yields to the admitted one", async () => {
			const { store, init } = await classicInit({
				trust: "trusted",
				copy: "managed",
				userPlugins: [
					userPlugin,
					{ name: "@vue/typescript-plugin", location: "/elsewhere" },
				],
			});
			expect(init.plugins).toEqual([
				userPlugin,
				expect.objectContaining({
					name: "@vue/typescript-plugin",
					location: path.join(store, "node_modules/@vue/typescript-plugin"),
				}),
			]);
		});
	});
	// Decision (#5957 r2): a plugin the user lists by that name is their own
	// choice, so a launch that admitted nothing still serves Vue through it.
	it("a user-listed Vue plugin is served when the launch admits none", async () => {
		const { init } = await classicInit({
			trust: "unknown",
			copy: "managed",
			userPlugins: [{ name: "@vue/typescript-plugin", location: "/mine" }],
		});
		expect(init.plugins).toEqual([
			{ name: "@vue/typescript-plugin", location: "/mine" },
		]);
		expect(await service.getWarmClientForFile(file)).toBeDefined();
	});
	// A malformed user entry (JSON `null`) must reach the wrapper as written,
	// not throw inside the merge and fail the whole TypeScript launch.
	it("a malformed user plugin entry does not break the Vue launch", async () => {
		const { store, init } = await classicInit({
			trust: "trusted",
			copy: "managed",
			userPlugins: [null as unknown as Record<string, unknown>],
		});
		expect(init.plugins).toEqual([
			null,
			expect.objectContaining({
				name: "@vue/typescript-plugin",
				location: path.join(store, "node_modules/@vue/typescript-plugin"),
			}),
		]);
	});
	it("unavailable TypeScript is primary-unavailable, never clean", async () => {
		vi.spyOn(TypeScriptServer, "spawn").mockResolvedValue(undefined);
		const result = await service.touchFile(file, "const n = 1;", options);
		expect(result?.inconclusiveReason).toBe("primary-unavailable");
		expect(result?.inconclusiveServerIds).toContain("typescript");
	});
	it("untrusted TypeScript is primary-unavailable, never clean", async () => {
		const spawn = launch();
		setProjectTrustState("untrusted");
		const result = await service.touchFile(file, "const n = 1;", options);
		expect(result?.inconclusiveReason).toBe("primary-unavailable");
		expect(result?.inconclusiveServerIds).toContain("typescript");
		expect(spawn).not.toHaveBeenCalled();
	});
	it("T8 warm lookup refuses native TS for Vue", async () => {
		launch("native-ts7", false);
		const ts = path.join(env.tmpDir, "main.ts");
		fs.writeFileSync(ts, "const n = 1;");
		await service.touchFile(ts, "const n = 1;", options);
		expect(await service.getWarmClientForFile(ts)).toBeDefined();
		expect(await service.getWarmClientForFile(file)).toBeUndefined();
	});
	it.each(["native-ts7", "classic"] as const)(
		"F1 known-slow Vue fallback never opens Vue on warm %s without plugin",
		async (variant) => {
			// #5957 F1: the known-slow shortcut must enforce the same launch admission.
			launch(variant, false);
			const ts = path.join(env.tmpDir, "main.ts");
			fs.writeFileSync(ts, "const n = 1;");
			await service.touchFile(ts, "const n = 1;", options);
			recordSuccessfulLspSpawn("vue", 100_000);
			const stalled = suspendAt(vueSpawn);
			try {
				const touching = service.touchFile(file, "const n = 2;", options);
				await stalled.admitted;
				const result = await touching;
				expect(wire()).not.toContain(
					`recv textDocument/didOpen ${pathToFileURL(file).href}`,
				);
				expect(result?.inconclusiveServerIds).toContain("typescript");
				expect(result?.inconclusiveReason).toBe("primary-unavailable");
			} finally {
				stalled.release();
				await stalled.completed;
				stalled.restore();
			}
		},
	);
});
