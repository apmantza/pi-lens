import { wireBus } from "../clients/live-bus-emitter.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { takeHandoff } from "../clients/session-scope.js";
import { PI_LENS_TOOL_NAMES, piLensCallReads } from "../clients/tool-config.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const activationToolFactoryOverride = vi.hoisted(() => ({
	enabled: false,
	description: undefined as string | undefined,
}));
const symbolSearchExecution = vi.hoisted(() => ({
	mode: "normal" as "normal" | "reject" | "throw",
}));
const deliveryObservations = vi.hoisted(() => ({
	rows: [] as Array<{ bytes: number; truncated: boolean }>,
}));
/**
 * #2884: which `index.ts` catch site the current test wants to see crash. Each
 * seam below throws only for its own site and otherwise delegates to the real
 * export, so every other test in this file drives the unmodified path.
 */
const handlerCrashInjection = vi.hoisted(() => ({
	site: undefined as
		| undefined
		| "session_start"
		| "session_start_after_reset"
		| "observed_settled_sweep"
		| "observed_ledger_refresh"
		| "deferred_mutation_drain"
		| "quiet_window"
		| "message_end",
}));

vi.mock("../tools/activate-tools.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../tools/activate-tools.js")>();
	return {
		...actual,
		createActivateToolsTool: (
			...args: Parameters<typeof actual.createActivateToolsTool>
		) => {
			const tool = actual.createActivateToolsTool(...args);
			if (!activationToolFactoryOverride.enabled) return tool;
			return {
				...tool,
				description: activationToolFactoryOverride.description,
			};
		},
	};
});

vi.mock("../tools/symbol-search.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../tools/symbol-search.js")>();
	return {
		...actual,
		createSymbolSearchTool: (
			...args: Parameters<typeof actual.createSymbolSearchTool>
		) => {
			const tool = actual.createSymbolSearchTool(...args);
			return {
				...tool,
				execute: async (...executeArgs: Parameters<typeof tool.execute>) => {
					if (symbolSearchExecution.mode === "throw")
						throw new Error("probe sync boom");
					if (symbolSearchExecution.mode === "reject")
						throw new Error("probe boom");
					return tool.execute(...executeArgs);
				},
			};
		},
	};
});

vi.mock("../clients/cache-observability.js", async (importOriginal) => {
	const actual =
		(await importOriginal()) as typeof import("../clients/cache-observability.js");
	return {
		...(await importOriginal()),
		...actual,
		recordToolResultDelivery: (args: { bytes: number; truncated: boolean }) => {
			deliveryObservations.rows.push(args);
			actual.recordToolResultDelivery(args);
		},
		logCacheUsage: (...args: Parameters<typeof actual.logCacheUsage>) => {
			if (handlerCrashInjection.site === "message_end")
				throw new Error("probe: message_end boom");
			return actual.logCacheUsage(...args);
		},
	};
});

vi.mock("../clients/observed-mutation.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../clients/observed-mutation.js")>();
	return {
		...(await importOriginal()),
		runObservedSettledSweep: async (
			...args: Parameters<typeof actual.runObservedSettledSweep>
		) => {
			if (handlerCrashInjection.site === "observed_settled_sweep")
				throw new Error("probe: observed_settled_sweep boom");
			return actual.runObservedSettledSweep(...args);
		},
		refreshObservedMutationLedger: async (
			...args: Parameters<typeof actual.refreshObservedMutationLedger>
		) => {
			if (handlerCrashInjection.site === "observed_ledger_refresh")
				throw new Error("probe: observed_ledger_refresh boom");
			return actual.refreshObservedMutationLedger(...args);
		},
	};
});

vi.mock("../clients/runtime-agent-end.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../clients/runtime-agent-end.js")>();
	return {
		...(await importOriginal()),
		handleAgentEnd: async (
			...args: Parameters<typeof actual.handleAgentEnd>
		) => {
			if (handlerCrashInjection.site === "deferred_mutation_drain")
				throw new Error("probe: deferred_mutation_drain boom");
			return actual.handleAgentEnd(...args);
		},
	};
});

vi.mock("../clients/quiet-window.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../clients/quiet-window.js")>();
	return {
		...(await importOriginal()),
		runQuietWindow: async (
			...args: Parameters<typeof actual.runQuietWindow>
		) => {
			if (handlerCrashInjection.site === "quiet_window")
				throw new Error("probe: quiet_window boom");
			return actual.runQuietWindow(...args);
		},
	};
});

import { getLatencyLogPath } from "../clients/latency-logger.js";
import { LENS_FLAGS } from "../clients/lens-flag-registry.js";
import {
	clearWidgetState,
	getFileDiagnosticSummaries,
	recordDiagnostics,
	recordRunner,
	setRenderCallback,
	STALE_RECONCILE_DEBOUNCE_MS,
	scheduleStaleReconcile,
	setSessionLanguages,
} from "../clients/widget-state.js";
import extension from "../index.js";
import {
	_resetForTests as resetBusPublishForTests,
	publishFilesTouched,
} from "../clients/bus-publish.js";
import {
	getDegradationSummary,
	recordDegradation,
	renderDegradationLines,
	resetDegradationLedger,
} from "../clients/degradation-ledger.js";
import { _resetSessionLifecycleForTests } from "../clients/session-lifecycle.js";
import { _settleRegistryMutationsForTests } from "../clients/instance-registry.js";
import { trustScopedSearchPath } from "../clients/safe-spawn.js";
import {
	getProjectTrustState,
	setProjectTrustState,
} from "../clients/project-trust.js";
import {
	makeContextWithSystemEvent,
	makeSessionStartEvent,
} from "./support/host-event-factory.js";
import { drainRegisteredBackgroundWritesForTests } from "./support/background-write-drains.js";
import { endMockSessions } from "./support/mock-session-teardown.js";
import { createPiMock, makeCtx, makeStaleCtx } from "./support/pi-mock.js";
import { useGlobalConfig } from "./support/global-config.js";
import { shortenTimer } from "./support/shorten-timer.js";
import {
	removeTempDirSync,
	setupTestEnvironment,
} from "./clients/test-utils.js";

// #643: the dynamic-tool-deactivation call now runs inside the session_start
// handler rather than synchronously at registration time (see index.ts), so
// the tests below that need to observe it must actually fire session_start.
// Mock out the two heavy real-work seams the same way
// tests/index-integration.test.ts does, so firing session_start here stays a
// fast, deterministic wiring check rather than a real scan/LSP-bootstrap.
vi.mock("../clients/bootstrap.js", async () => {
	const { bootstrapSeamMock } = await import("./support/bootstrap-mock.js");
	return bootstrapSeamMock(async () => ({
		todoScanner: {},
		biomeClient: { isAvailable: () => false },
		ruffClient: { isAvailable: () => false },
		knipClient: {
			isAvailable: () => false,
			analyze: async () => ({
				success: false,
				summary: "unavailable",
				issues: [],
			}),
		},
		jscpdClient: { isAvailable: () => false },
		depChecker: { isAvailable: () => false },
		testRunnerClient: { detectRunner: () => null },
		goClient: { isGoAvailableAsync: async () => false },
		rustClient: { isAvailableAsync: async () => false },
		agentBehaviorClient: {
			recordToolCall: () => {},
			formatWarnings: () => "",
		},
		complexityClient: {
			isSupportedFile: () => false,
			analyzeFile: () => null,
		},
	}));
});
vi.mock("../clients/runtime-session.js", () => ({
	handleSessionStart: async (deps: {
		runtime: { resetForSession(): void };
	}) => {
		if (handlerCrashInjection.site === "session_start")
			throw new Error("probe: session_start boom");
		// Production-faithful on the session axis (#3612): the real handler
		// resets the runtime, which begins the new session's scope, at every
		// primary start before its first await.
		deps.runtime.resetForSession();
		if (handlerCrashInjection.site === "session_start_after_reset")
			throw new Error("probe: session_start boom after reset");
	},
}));

// The contract index.ts wires into the host. If a registration is dropped or
// renamed, this catches it — the kind of glue that was previously untested
// (#171) and that the dist-packaging breakage showed we need to guard.
// Flags are DERIVED from the registry rather than restated (#166): the old
// hand-written list had already drifted (it was missing `lens-turn-summary`),
// which is the same drift class the registry exists to make impossible.
const EXPECTED_FLAGS = [...LENS_FLAGS.map((spec) => spec.name), "no-tool"];
const EXPECTED_COMMANDS = [
	"lens-toggle",
	"lens-context-toggle",
	"lens-widget-toggle",
	"lens-tdi",
	"lens-health",
	"lens-perf",
	"lens-tools",
	"lens-allow-edit",
];
const EXPECTED_TOOLS = [
	"ast_grep_search",
	"ast_grep_replace",
	"ast_grep_outline",
	"pi_lens_activate_tools",
	"lens_diagnostics",
	"lsp_navigation",
	"lens_diagnostic_mark",
	"symbol_search",
	"project_report",
	"module_report",
	"read_symbol",
	"read_enclosing",
];
const ALWAYS_ACTIVE_TOOLS = [
	"lens_diagnostics",
	"symbol_search",
	"module_report",
	"read_symbol",
	"read_enclosing",
];
const ACTIVATION_TOOLS = ["pi_lens_activate_tools"];
const LAZY_TOOLS = [
	"effective_config",
	"project_report",
	"ast_grep_search",
	"ast_grep_replace",
	"ast_grep_outline",
	"lsp_navigation",
	"lens_diagnostic_mark",
];
const EXPECTED_HOOKS = [
	"resources_discover",
	"session_start",
	"session_tree",
	"tool_call",
	"tool_result",
	"turn_start",
	"agent_end",
	"turn_end",
	// #4631: pi delivers the full request transcript (system head in place) to
	// this hook and strips system messages from `context`; pi-lens injects from
	// this hook alone.
	"context_with_system",
];

const setGlobalConfig = useGlobalConfig();

// #5146: the file's cases start sessions in many shapes, some with their own
// fixture roots inside the case, so one root hook ends whatever is still open.
afterEach(async () => {
	await endMockSessions();
	// #5794: every session_start primes the global-bin-dir lookup without
	// waiting for it (#5261): a `setImmediate` that imports the package manager
	// and spawns `which` and `npm config get prefix`. A case that only awaits
	// microtasks never reaches the check phase, so the prime started in a LATER
	// case's window, and its owned-child row landed in the degradation ledger
	// as `instance-registry-registration-missing`: the #2515 S3 `/lens-perf`
	// case's exact-list assertion read it (seeds 202 and 8888). Take one
	// macrotask turn so the scheduled prime starts, then join it through the
	// registered drains, here where the case that scheduled it ends. The drain
	// alone is not enough: with no prime running yet it returns settled.
	await new Promise<void>((resolve) => setImmediate(resolve));
	await drainRegisteredBackgroundWritesForTests();
});

describe("index.ts extension wiring", () => {
	it.each(["reject", "throw"])(
		"returns a top-level bounded error result when symbol_search %s",
		async (mode) => {
			symbolSearchExecution.mode = mode as "reject" | "throw";
			deliveryObservations.rows.length = 0;
			try {
				const pi = createPiMock();
				extension(pi.asExtensionAPI());
				const tool = pi.getTool("symbol_search") as any;
				const result = await tool.execute(
					"probe",
					{ query: "x" },
					new AbortController().signal,
					undefined,
					makeCtx({ cwd: process.cwd(), sessionId: "f1" }),
				);
				const text = result.content?.[0]?.text ?? "";
				expect(result.content).toBeDefined();
				expect(result.isError).toBe(true);
				expect(text).toContain("result error");
				expect(text.match(/^result error$/gm) ?? []).toHaveLength(1);
				expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(40 * 1024);
				const footerBytes = Number(
					text.match(/bytes=(\d+)/)?.[1] ?? Number.NaN,
				);
				expect(deliveryObservations.rows).toEqual([
					expect.objectContaining({ bytes: footerBytes, truncated: false }),
				]);
			} finally {
				symbolSearchExecution.mode = "normal";
			}
		},
	);

	it("re-wires a recovered bus on a #473-guarded subagent session_start (#1383)", async () => {
		_resetSessionLifecycleForTests();
		resetBusPublishForTests();
		resetDegradationLedger();
		try {
			const parent = createPiMock();
			const parentApi = parent.asExtensionAPI();
			(
				parentApi as unknown as {
					events: {
						emit: ReturnType<typeof vi.fn>;
						on: () => () => void;
					};
				}
			).events = {
				emit: vi.fn(),
				on: () => () => {},
			};
			extension(parentApi);
			await parent.emit(
				"session_start",
				{ reason: "startup" },
				makeCtx({ cwd: process.cwd(), sessionId: "parent" }),
			);
			// #3623: model the legitimate unrelated producer that can finish
			// during the same real session_start. This uses the production ledger
			// seam, not a fake ledger, and keeps the bus assertion honest about
			// multi-producer lifecycle callbacks.
			recordDegradation({
				kind: "instance-registry-lock-stale-takeover",
				subject: path.join(process.cwd(), ".probe-home", "instances.json"),
				reason: "test fault injection: unrelated registry lock takeover",
			});

			const dbg = vi.fn();
			wireBus(() => () => {
				throw new Error(
					"This extension ctx is stale after session replacement or reload",
				);
			});
			publishFilesTouched({
				reason: "autofix",
				paths: ["/repo/stale.ts"],
				cwd: "/repo",
				dbg,
			});
			expect(dbg).toHaveBeenCalledTimes(1);
			const busStaleRecords = getDegradationSummary().filter(
				(record) => record.kind === "bus-stale",
			);
			expect(busStaleRecords).toHaveLength(1);
			expect(busStaleRecords[0]).toEqual(
				expect.objectContaining({
					kind: "bus-stale",
					count: 1,
					latestReasons: [
						expect.objectContaining({ subject: "pilens:files:touched" }),
					],
				}),
			);

			const recoveredEmit = vi.fn();
			const subagent = createPiMock();
			const subagentApi = subagent.asExtensionAPI();
			(
				subagentApi as unknown as {
					events: { emit: typeof recoveredEmit; on: () => () => void };
				}
			).events = {
				emit: recoveredEmit,
				on: () => () => {},
			};
			extension(subagentApi);
			// Model another activation winning the module singleton after factory
			// load. The guarded session_start itself must reclaim the wiring.
			wireBus(() => () => {
				throw new Error(
					"This extension ctx is stale after session replacement or reload",
				);
			});
			await subagent.emit(
				"session_start",
				{ reason: "startup" },
				makeCtx({ cwd: process.cwd(), sessionId: "subagent" }),
			);
			publishFilesTouched({
				reason: "autofix",
				paths: ["/repo/recovered.ts"],
				cwd: "/repo",
				dbg,
			});

			expect(recoveredEmit).toHaveBeenCalledWith(
				"pilens:files:touched",
				expect.objectContaining({
					paths: [expect.stringContaining("recovered.ts")],
				}),
			);
			expect(dbg).toHaveBeenCalledTimes(1);
		} finally {
			_resetSessionLifecycleForTests();
			resetBusPublishForTests();
			resetDegradationLedger();
		}
	});

	it("probes the ctx owned by the activation whose emitter is selected", async () => {
		_resetSessionLifecycleForTests();
		resetBusPublishForTests();
		try {
			const liveCtx = makeCtx({ cwd: process.cwd(), sessionId: "live-owner" });
			const staleCtx = makeCtx({
				cwd: process.cwd(),
				sessionId: "stale-sibling",
			});
			staleCtx.isIdle = () => {
				throw new Error(
					"This extension ctx is stale after session replacement",
				);
			};

			const ownerEmit = vi.fn();
			const owner = createPiMock();
			const ownerApi = owner.asExtensionAPI();
			(
				ownerApi as unknown as {
					events: { emit: typeof ownerEmit; on: () => () => void };
				}
			).events = {
				emit: ownerEmit,
				on: () => () => {},
			};
			extension(ownerApi);
			await owner.emit("session_start", { reason: "startup" }, liveCtx);

			const sibling = createPiMock();
			extension(sibling.asExtensionAPI());
			// Reclaim the process-global publisher for the owner, then let a stale
			// sibling handler overwrite only the process-global fallback ctx.
			await owner.emit("session_start", { reason: "resume" }, liveCtx);
			await sibling.emit("turn_start", {}, staleCtx);
			publishFilesTouched({
				reason: "autofix",
				paths: ["/repo/live-owner.ts"],
				cwd: "/repo",
			});

			expect(
				ownerEmit.mock.calls.filter(
					([event]) => event === "pilens:files:touched",
				),
			).toHaveLength(1);
		} finally {
			_resetSessionLifecycleForTests();
			resetBusPublishForTests();
		}
	});

	it("skips a stale owning ctx even when the global fallback is fresh", async () => {
		_resetSessionLifecycleForTests();
		resetBusPublishForTests();
		try {
			const staleOwnerCtx = makeCtx({
				cwd: process.cwd(),
				sessionId: "stale-owner",
			});
			staleOwnerCtx.isIdle = () => {
				throw new Error(
					"This extension ctx is stale after session replacement",
				);
			};
			const freshGlobalCtx = makeCtx({
				cwd: process.cwd(),
				sessionId: "fresh-sibling",
			});
			const ownerEmit = vi.fn();
			const owner = createPiMock();
			const ownerApi = owner.asExtensionAPI();
			(
				ownerApi as unknown as {
					events: { emit: typeof ownerEmit; on: () => () => void };
				}
			).events = {
				emit: ownerEmit,
				on: () => () => {},
			};
			extension(ownerApi);
			await owner.emit("session_start", { reason: "startup" }, staleOwnerCtx);

			const sibling = createPiMock();
			extension(sibling.asExtensionAPI());
			await owner.emit("session_start", { reason: "resume" }, staleOwnerCtx);
			await sibling.emit("turn_start", {}, freshGlobalCtx);
			publishFilesTouched({
				reason: "autofix",
				paths: ["/repo/stale-owner.ts"],
				cwd: "/repo",
			});

			expect(
				ownerEmit.mock.calls.filter(
					([event]) => event === "pilens:files:touched",
				),
			).toHaveLength(0);
		} finally {
			_resetSessionLifecycleForTests();
			resetBusPublishForTests();
		}
	});

	it("delivers through its own boot window without borrowing a stale sibling's ctx (H2, #1415)", async () => {
		// Pins the boot-window behavior directly, replacing a test that
		// asserted delivery via `ownEventCtx ?? latestEventCtx` -- the
		// reviewer proved that assertion vacuous, since it passes exactly
		// the same way with the fallback arm removed (an unset ownEventCtx
		// probes as inconclusive and falls through to "ready" either way).
		//
		// This version proves the fallback's ABSENCE actually matters: a
		// sibling activation ("A") sets the process-global latest-ctx to a
		// CONFIRMED-STALE ctx. Under the old `?? latestEventCtx` fallback, a
		// fresh boot activation ("B") with no ctx of its own would have
		// paired its live emitter with A's stale ctx and been silently
		// DROPPED (stale-session). With the fallback removed, B's own unset
		// `ownEventCtx` correctly probes as undefined (inconclusive) rather
		// than confirmed-stale, so delivery is still attempted.
		_resetSessionLifecycleForTests();
		resetBusPublishForTests();
		try {
			const staleSiblingCtx = makeCtx({
				cwd: process.cwd(),
				sessionId: "stale-sibling",
			});
			staleSiblingCtx.isIdle = () => {
				throw new Error(
					"This extension ctx is stale after session replacement",
				);
			};
			const sibling = createPiMock();
			extension(sibling.asExtensionAPI());
			// Sets the process-global `latestEventCtx` to a confirmed-stale ctx
			// belonging to a DIFFERENT activation than the one created below.
			await sibling.emit("turn_start", {}, staleSiblingCtx);

			const bootEmit = vi.fn();
			const boot = createPiMock();
			const bootApi = boot.asExtensionAPI();
			(
				bootApi as unknown as {
					events: { emit: typeof bootEmit; on: () => () => void };
				}
			).events = {
				emit: bootEmit,
				on: () => () => {},
			};
			extension(bootApi);
			// Boot activation never receives an event of its own -- its
			// `ownEventCtx` closure variable stays unset.
			publishFilesTouched({
				reason: "autofix",
				paths: ["/repo/boot.ts"],
				cwd: "/repo",
			});

			expect(
				bootEmit.mock.calls.filter(
					([event]) => event === "pilens:files:touched",
				),
			).toHaveLength(1);
		} finally {
			_resetSessionLifecycleForTests();
			resetBusPublishForTests();
		}
	});

	describe("registration", () => {
		// #1988: validate metadata at the same host boundary that exposed the
		// failure. Keep the matrix across both registration-time feature flags and
		// assert each registration group so a bypassed group cannot hide behind a
		// passing helper-only test.
		it("registers non-empty descriptions through the host seam", () => {
			activationToolFactoryOverride.enabled = true;
			activationToolFactoryOverride.description = undefined;
			try {
				const pi = createPiMock();
				extension(pi.asExtensionAPI());
				expect(
					(pi.getTool("pi_lens_activate_tools") as { description?: unknown })
						.description,
				).toBe("Use the pi_lens_activate_tools tool.");

				for (const [group, names] of Object.entries({
					alwaysActive: ALWAYS_ACTIVE_TOOLS,
					activation: ACTIVATION_TOOLS,
					lazy: LAZY_TOOLS,
				})) {
					for (const name of names) {
						expect(pi.getTool(name), `${group} tool: ${name}`).toBeDefined();
					}
				}

				for (const [name, tool] of pi.tools) {
					const description = (tool as { description?: unknown }).description;
					expect(description, `description: ${name}`).toBeTypeOf("string");
					expect(
						(description as string).trim(),
						`description: ${name}`,
					).not.toBe("");
				}
			} finally {
				activationToolFactoryOverride.enabled = false;
				activationToolFactoryOverride.description = undefined;
			}
		});

		it("registers every expected flag, command, tool, and lifecycle hook", () => {
			const pi = createPiMock();
			extension(pi.asExtensionAPI());

			for (const f of EXPECTED_FLAGS) {
				expect(pi.flags.has(f), `flag: ${f}`).toBe(true);
			}
			for (const c of EXPECTED_COMMANDS) {
				expect(pi.getCommand(c), `command: ${c}`).toBeDefined();
			}
			for (const t of EXPECTED_TOOLS) {
				expect(pi.getTool(t), `tool: ${t}`).toBeDefined();
			}
			for (const h of EXPECTED_HOOKS) {
				expect(pi.getHandlers(h).length, `hook: ${h}`).toBeGreaterThan(0);
			}
		});

		// #166: EXACTLY the registry, in registry order, with each spec's own
		// description and default. A flag registered outside the registry (or a
		// registry entry that never reaches the host) is the drift this closes.
		it("registers exactly the flag registry, description and default included", () => {
			const pi = createPiMock();
			extension(pi.asExtensionAPI());

			// #5905: retired, and kept only because pi refuses to start on a flag
			// that no extension registers. It is no setting, so it has no spec.
			const retired = "lens-retain-injections";
			expect([...pi.flags.keys()].filter((name) => name !== retired)).toEqual(
				EXPECTED_FLAGS,
			);
			expect(pi.flags.has(retired)).toBe(true);
			for (const spec of LENS_FLAGS) {
				expect(pi.flags.get(spec.name), `flag: ${spec.name}`).toEqual({
					description: spec.description,
					type: "boolean",
					default: spec.default,
				});
			}
			expect(pi.flags.get("no-tool")).toEqual({
				description: "Disable a lens tool for this session (repeatable).",
				type: "string",
			});
		});

		it("does not register a tool disabled by project config through the real path", () => {
			setGlobalConfig({ tools: { ast_grep_replace: { enabled: false } } });
			const pi = createPiMock();
			extension(pi.asExtensionAPI());
			expect(pi.getTool("ast_grep_replace")).toBeUndefined();
			expect(pi.getTool("pi_lens_activate_tools")).toBeDefined();
		});

		it("reports the effective tool surface and rejects disabled activation", async () => {
			setGlobalConfig({
				tools: {
					ast_grep_replace: { enabled: false },
					health: { enabled: false },
				},
			});
			const pi = createPiMock();
			extension(pi.asExtensionAPI());
			const ctx = makeCtx();
			await pi.runCommand("lens-health", "", ctx);
			const health = ctx.notifications.map((n) => n.message).join("\n");
			expect(health).toContain("Tools enabled:");
			expect(health).toContain(
				// latency and rebuild are off by default (#4835).
				"Tools disabled: ast_grep_replace, health, latency, rebuild (4 total)",
			);
			expect(health).not.toContain(
				"Tools disabled: ast_grep_replace, health and",
			);
			expect(health).toContain("Skills: managed by pi package filters");

			const activation = pi.getTool("pi_lens_activate_tools") as
				| {
						execute: (
							toolCallId: string,
							params: Record<string, unknown>,
							signal: AbortSignal | undefined,
							onUpdate: unknown,
							ctx: unknown,
						) => Promise<{
							isError?: boolean;
							content?: Array<{ text?: string }>;
						}>;
				  }
				| undefined;
			expect(activation).toBeDefined();
			const result = await activation?.execute(
				"disabled-tool",
				{ tools: ["ast_grep_replace"] },
				undefined,
				undefined,
				ctx,
			);
			expect(result?.isError).toBe(true);
			expect(result?.content?.[0]?.text).toContain("No valid tool names");
		});

		it("bounds a long disabled-tool list on the health surface", async () => {
			const disabledTools = [
				"ast_grep_search",
				"ast_grep_replace",
				"ast_grep_outline",
				"lsp_navigation",
				"lens_diagnostics",
				"lens_diagnostic_mark",
				"symbol_search",
				"module_report",
				"project_report",
				"read_symbol",
				"read_enclosing",
				"effective_config",
				"analyze",
				"health",
				"latency",
				"project_scan",
				"rebuild",
			] as const;
			setGlobalConfig({
				tools: Object.fromEntries(
					disabledTools.map((name) => [name, { enabled: false }]),
				),
			});
			const pi = createPiMock();
			extension(pi.asExtensionAPI());
			const ctx = makeCtx();
			await pi.runCommand("lens-health", "", ctx);
			const health = ctx.notifications.map((n) => n.message).join("\n");
			expect(health).toContain(
				"Tools disabled: ast_grep_search, ast_grep_replace, ast_grep_outline, lsp_navigation, lens_diagnostics, lens_diagnostic_mark, symbol_search, module_report and 9 more (17 total)",
			);
			expect(health).not.toContain("project_report");
		});

		// #771: symbol_search's ergonomics additions (paths/lang filters) must
		// actually be registered on the tool's parameter schema, not just
		// present in the tool's implementation.
		it("registers symbol_search's paths/lang params (#771)", () => {
			const pi = createPiMock();
			extension(pi.asExtensionAPI());

			const tool = pi.getTool("symbol_search") as
				| { parameters?: { properties?: Record<string, unknown> } }
				| undefined;
			expect(tool).toBeDefined();
			const properties = tool?.parameters?.properties ?? {};
			expect(properties).toHaveProperty("paths");
			expect(properties).toHaveProperty("lang");
			expect(properties).toHaveProperty("query");
			expect(properties).toHaveProperty("limit");
		});

		// The recurrence (#4483): a tool that writes was taken for one that reads.
		// A new tool or argument is a red here until someone says what it writes.
		it("knows which arguments of its own tools can write", () => {
			const pi = createPiMock();
			extension(pi.asExtensionAPI());
			const deciding = PI_LENS_TOOL_NAMES.flatMap((name) => {
				const { parameters } = pi.getTool(name) as {
					parameters: { properties: Record<string, unknown> };
				};
				return Object.keys(parameters.properties)
					.filter((argument) => !piLensCallReads(name, { [argument]: "any" }))
					.map((argument) => [name, argument]);
			});
			expect(deciding).toEqual([
				["ast_grep_replace", "apply"],
				["lsp_navigation", "apply"],
				["lens_diagnostic_mark", "disposition"],
			]);
		});

		it("clears remembered posture for the new conversation's current session file", async () => {
			const tmp = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-wiring-fresh-file-"),
			);
			const prevDataDir = process.env.PILENS_DATA_DIR;
			process.env.PILENS_DATA_DIR = path.join(tmp, "data");
			try {
				_resetSessionLifecycleForTests();
				const pi = createPiMock();
				extension(pi.asExtensionAPI());
				const current = makeCtx({
					cwd: tmp,
					sessionId: "fresh-current",
					sessionFile: path.join(tmp, "current.jsonl"),
				});
				const departing = makeCtx({
					cwd: tmp,
					sessionId: "fresh-departing",
					sessionFile: path.join(tmp, "departing.jsonl"),
				});
				await pi.emit("session_start", { reason: "startup" }, current);
				const loader = pi.getTool("pi_lens_activate_tools") as {
					execute: (...args: unknown[]) => Promise<unknown>;
				};
				await loader.execute(
					"activate",
					{ tools: ["ast_grep_search"] },
					undefined,
					undefined,
					current,
				);
				await pi.emit(
					"session_shutdown",
					{ reason: "new", targetSessionFile: path.join(tmp, "current.jsonl") },
					departing,
				);
				for (const name of pi.tools.keys()) pi.activeTools.add(name);
				await pi.emit("session_start", { reason: "new" }, current);

				expect(pi.activeTools.has("ast_grep_search")).toBe(false);
			} finally {
				if (prevDataDir === undefined) delete process.env.PILENS_DATA_DIR;
				else process.env.PILENS_DATA_DIR = prevDataDir;
				removeTempDirSync(tmp);
			}
		});

		// #1327: opt-in compact one-line tool rendering, gated by
		// `lens-compact-tool-line` / `ui.compactToolLine`. Off by default — the
		// off path must register the ORIGINAL tool definitions untouched (no
		// renderCall added to tools that never had one; renderResult is the
		// pre-existing #345 per-tool summarizer, not the #1327 wrapper).
		describe("compact tool line (#1327)", () => {
			it("flag off (default): no renderCall is added; renderResult is the tool's own, unwrapped", () => {
				const pi = createPiMock();
				extension(pi.asExtensionAPI());

				for (const t of ["lens_diagnostics", "module_report"]) {
					const tool = pi.getTool(t) as
						| { renderCall?: unknown; renderResult?: unknown }
						| undefined;
					expect(tool, `tool: ${t}`).toBeDefined();
					expect(
						tool?.renderCall,
						`${t}.renderCall should be absent when off`,
					).toBeUndefined();
					expect(
						tool?.renderResult,
						`${t}.renderResult should still exist`,
					).toBeTypeOf("function");
				}
			});

			it("registers the lens-compact-tool-line flag from the registry (name + description + default false)", () => {
				const pi = createPiMock();
				extension(pi.asExtensionAPI());

				const spec = LENS_FLAGS.find(
					(s) => s.name === "lens-compact-tool-line",
				);
				expect(spec).toBeDefined();
				expect(pi.flags.get("lens-compact-tool-line")).toEqual({
					description: spec?.description,
					type: "boolean",
					default: false,
				});
			});
		});

		// #1416: the `resources_discover` handler must NOT contribute skill
		// paths. pi applies the settings package filters (`packages[].skills`:
		// `[]`, `!pattern`, `-path`) only to the `pi.skills` manifest resources;
		// pi merges a contributed path raw, so the old
		// `skillPaths: [<packageRoot>/skills]` re-added every excluded skill
		// (reported on 4.3.0 against pi 0.99.2 and 1.0.0).
		it("contributes no skillPaths, leaving skill registration to the pi.skills manifest (#1416)", async () => {
			resetDegradationLedger();
			const pi = createPiMock();
			extension(pi.asExtensionAPI());

			const result = (await pi.emit("resources_discover")) as {
				skillPaths?: string[];
			};
			expect(result?.skillPaths ?? []).toEqual([]);

			// #205/#519: the package-root skills/ dir and the four namespaced
			// skill dirs still live there (the manifest's `./skills`), so a
			// manifest path that escaped the package or a rename-back still
			// reds even though the hook no longer resolves it.
			const skillsDir = path.resolve(import.meta.dirname, "..", "skills");
			expect(skillsDir.replace(/\\/g, "/")).toMatch(/\/skills$/);
			expect(skillsDir.replace(/\\/g, "/")).not.toMatch(/\/dist\/skills$/);
			expect(fs.existsSync(skillsDir), `skills dir exists: ${skillsDir}`).toBe(
				true,
			);
			// #519: all bundled skills are namespaced with a `pi-lens-` prefix so
			// they don't collide with independently installed user skills that
			// share a generic name (discovery is by frontmatter `name`, and a
			// collision causes one copy to be silently skipped).
			const NAMESPACED_SKILLS = [
				"pi-lens-ast-grep",
				"pi-lens-lsp-navigation",
				"pi-lens-write-ast-grep-rule",
				"pi-lens-write-tree-sitter-rule",
			];
			const GENERIC_SKILL_NAMES = [
				"ast-grep",
				"lsp-navigation",
				"write-ast-grep-rule",
				"write-tree-sitter-rule",
			];
			for (const name of NAMESPACED_SKILLS) {
				expect(
					fs.existsSync(path.join(skillsDir, name)),
					`namespaced skill dir exists: ${name}`,
				).toBe(true);
			}
			for (const name of GENERIC_SKILL_NAMES) {
				expect(
					fs.existsSync(path.join(skillsDir, name)),
					`generic skill dir must not exist (regression guard against rename-back): ${name}`,
				).toBe(false);
			}
			// #2626: the standard layout (this repo's own skills/ beside
			// package.json) must still produce NO "skills-dir-missing"
			// degradation — the negative case for the silent-zero-skills fix,
			// driven through the real resources_discover handler rather than the
			// resolver in isolation.
			expect(
				getDegradationSummary().find(
					(group) => group.kind === "skills-dir-missing",
				),
			).toBeUndefined();
		});
	});

	describe("/lens-health surfaces event-loop occupancy (#192)", () => {
		it("includes the event-loop line in the health report", async () => {
			const pi = createPiMock();
			extension(pi.asExtensionAPI());
			const ctx = makeCtx();

			await pi.runCommand("lens-health", "", ctx);

			const out = ctx.notifications.map((n) => n.message).join("\n");
			expect(out).toContain("🩺 PI-LENS HEALTH");
			// #1122: the session worst is now the worst *genuine* (non-stall) block,
			// tracked outside the per-turn histogram window.
			expect(out).toContain("Event loop: worst genuine block");
		});
	});

	describe("/lens-health surfaces memory attribution (#1123 item 2)", () => {
		it("includes the memory line (RSS/heap/external + review-graph counts)", async () => {
			const pi = createPiMock();
			extension(pi.asExtensionAPI());
			const ctx = makeCtx();

			await pi.runCommand("lens-health", "", ctx);

			const out = ctx.notifications.map((n) => n.message).join("\n");
			expect(out).toContain("Memory: RSS");
			expect(out).toMatch(/review-graph \d+n\/\d+e/);
		});
	});

	describe("/lens-perf surfaces latency-log phase percentiles (#767)", () => {
		// The command reads getLatencyLogPath() with no seam, so seed that exact
		// file (inside the per-worker PI_LENS_HOME) or the report is empty and the
		// parse/rank path goes untested.
		afterEach(() => {
			fs.rmSync(getLatencyLogPath(), { force: true });
		});

		it("ranks phases read from the latency log", async () => {
			fs.mkdirSync(path.dirname(getLatencyLogPath()), { recursive: true });
			const fixture = [100, 100, 100]
				.map((durationMs) =>
					JSON.stringify({
						type: "phase",
						phase: "wiring-fixture",
						filePath: "fixture.ts",
						durationMs,
						pid: process.pid,
						ts: new Date().toISOString(),
					}),
				)
				.join("\n");
			fs.writeFileSync(getLatencyLogPath(), `${fixture}\n`);
			const pi = createPiMock();
			extension(pi.asExtensionAPI());
			const ctx = makeCtx();

			await pi.runCommand("lens-perf", "", ctx);

			const out = ctx.notifications.map((n) => n.message).join("\n");
			expect(out).toContain("⏱️ PI-LENS PERFORMANCE");
			expect(out).toContain("Current process session");
			expect(out).toContain("Machine-wide active log window");
			expect(out).toContain("wiring-fixture: p50 100ms, p99 100ms, n=3");
		});

		it("renders degradations through the shared renderDegradationLines seam, agreeing with pilens_health (#2515 S3)", async () => {
			// #3498 (PR #3593): an earlier test's session shutdown can leave a
			// queued registry removal or a superseded registration on the
			// registry tail, which records its ledger row after a bare reset.
			// Join the tail first so this test's exact-list assertion only sees
			// what it records itself.
			await _settleRegistryMutationsForTests();
			// #5509: the reset below also clears the ledger's once-keys, so the
			// exact-list assertion is only exact while NOTHING ELSE records in
			// the window between that reset and the `/lens-perf` handler's own
			// `getDegradationSummary()`. What landed in that window on master CI
			// is a `trust-refusal` row from the project-trust arm of the spawn
			// seam: under the default `unknown` trust, `trustScopedSearchPath`
			// (`clients/safe-spawn.ts`) records one for a spawn whose PATH
			// carries the repository's own `node_modules/.bin`. Locally it takes
			// two conditions together, that PATH and a spawn inside this window;
			// which spawn did it on CI is not identified, and the pin does not
			// depend on it. Pin the trust state this test assumes for the whole
			// window rather than loosen the assertion: `trusted` short-circuits
			// `trustScopedSearchPath` and `isUntrustedProjectPath`, the gate in
			// every production caller of `recordProjectCommandRefusal`. The
			// config-core `toSpawnArgs` gate still records under `trusted`, but
			// nothing in production calls it.
			const trustBefore = getProjectTrustState();
			setProjectTrustState("trusted");
			resetDegradationLedger();
			try {
				// `log-sink-rotated` is an INFORMATIONAL kind (see
				// `INFORMATIONAL_DEGRADATION_KINDS` in degradation-ledger.ts): the
				// shared renderer prints it as a bare count with no subject/reason.
				// A hand-rolled renderer that always interpolates
				// `latestReasons.at(-1)` (the pre-fix shape here) would print a
				// fabricated "(subject: reason)" suffix even for this kind — the
				// exact divergence from the MCP `pilens_health` path (which already
				// uses `renderDegradationLines`) that #2515 S3 flags.
				recordDegradation({
					kind: "log-sink-rotated",
					subject: "test.log",
					reason: "rotated",
				});
				// The witness that the pin above is what holds. Scope a search path
				// that names the repository's own `node_modules/.bin`, the entry
				// `npm test` hands every child, through the arm that wrote the CI
				// row. Unpinned, that call records the `trust-refusal` for the
				// entry, so this cell reds with the CI diff instead of waiting for
				// a stray spawn. Its value is asserted after the ledger checks, so
				// the list keeps failing first.
				const projectBin = path.join(process.cwd(), "node_modules", ".bin");
				const scopedWitnessPath = trustScopedSearchPath(
					[projectBin, path.sep].join(path.delimiter),
				);

				const pi = createPiMock();
				extension(pi.asExtensionAPI());
				const ctx = makeCtx();

				await pi.runCommand("lens-perf", "", ctx);

				const out = ctx.notifications.map((n) => n.message).join("\n");
				const expectedLines = renderDegradationLines(getDegradationSummary());
				expect(expectedLines).toEqual([
					"Degradations:",
					"  log-sink-rotated: 1",
				]);
				for (const line of expectedLines) {
					expect(out).toContain(line);
				}
				expect(out).not.toContain("log-sink-rotated: 1 (test.log: rotated)");
				// The isolation itself: the window's rendering carries no row from
				// the spawn, whatever its search-path scoping decided.
				expect(out).not.toContain("trust-refusal");
				// The witness reached the scoping arm with trust pinned: under
				// `unknown` or `untrusted` the project entry is dropped from the
				// scoped path, so this cannot pass with the pin removed.
				expect(scopedWitnessPath).toContain(projectBin);
			} finally {
				resetDegradationLedger();
				setProjectTrustState(trustBefore);
			}
		});
	});
});

/**
 * #1925 — class siblings of the `agent_settled` stale-ctx crash (#1924/PR
 * #1921).
 *
 * pi invalidates a captured event ctx when the session is replaced
 * (`newSession`/`fork`/`switchSession`/`reload`). An event already queued when
 * that happens still reaches pi-lens, carrying the DEAD ctx. Four handlers read
 * a ctx property before any guard, so the SDK's `assertActive()` throw escaped
 * into the host.
 *
 * Each test below drives one real registration through `createPiMock` with a
 * ctx whose every accessor throws the SDK message, and asserts two things: the
 * handler resolves rather than rejecting, and the skip is VISIBLE in the
 * degradation ledger. Together they prove the shared wrapper
 * (`clients/session-event-guard.ts`) is actually applied to each `pi.on` site —
 * an unwrapped registration reds its own case. The ledger half is what keeps
 * each guard mutation-proof: a guard that swallowed the throw silently would
 * still pass the "does not reject" half.
 */
describe("stale extension ctx tolerance in event handlers (#1925)", () => {
	beforeEach(() => {
		_resetSessionLifecycleForTests();
		resetBusPublishForTests();
		resetDegradationLedger();
	});
	afterEach(() => {
		_resetSessionLifecycleForTests();
		resetBusPublishForTests();
		resetDegradationLedger();
	});

	/** The ledger entry a stale-ctx skip must leave behind, for one handler. */
	function expectStaleSkipRecorded(handler: string): void {
		const group = getDegradationSummary().find(
			(entry) => entry.kind === "extension-ctx-stale",
		);
		expect(
			group,
			`${handler} skipped a stale ctx without recording it in the degradation ledger`,
		).toBeDefined();
		expect(group?.latestReasons.map((reason) => reason.subject)).toContain(
			handler,
		);
	}

	const CASES: Array<{ event: string; payload: unknown }> = [
		{
			event: "tool_result",
			payload: { toolName: "edit", input: { path: "a.ts" } },
		},
		{ event: "turn_start", payload: {} },
		{ event: "agent_end", payload: { messages: [] } },
		{ event: "turn_end", payload: {} },
		{ event: "agent_settled", payload: {} },
		// #1929: both of these already SURVIVED a stale ctx before the fix — each
		// had a total try/catch — so the "resolves" half passes either way. The
		// ledger half is the whole test. Without the wrapper the skip is logged as
		// `session_start crashed: …` / `context event error: …` and counted
		// nowhere, so `expectStaleSkipRecorded` is what reds on pre-fix code.
		{ event: "session_start", payload: makeSessionStartEvent() },
		// #4631: the INJECTING hook, which sees the full transcript.
		{ event: "context_with_system", payload: makeContextWithSystemEvent() },
	];

	for (const { event, payload } of CASES) {
		it(`tolerates and records a stale ctx delivered to ${event}`, async () => {
			const pi = createPiMock();
			extension(pi.asExtensionAPI());

			await expect(
				pi.emit(event, payload, makeStaleCtx()),
			).resolves.not.toThrow();

			expectStaleSkipRecorded(event);
		});
	}

	/**
	 * A ctx that PASSES the pre-dispatch probe and dies afterwards (#1929).
	 *
	 * `makeStaleCtx` is dead on arrival, so the wrapper's probe catches it and
	 * the handler never runs. The other half of the race is a swap that lands
	 * while the handler is already inside its own body. `session_start` and the
	 * `context_with_system` request hook each wrap their body in a total catch,
	 * so without an explicit rethrow that catch eats the stale throw and the
	 * wrapper never sees it.
	 */
	function makeCtxThatDiesMidHandler() {
		const ctx = makeCtx({ sessionId: "dies-mid-handler" });
		ctx.isIdle = () => true;
		Object.defineProperty(ctx, "cwd", {
			configurable: true,
			get() {
				throw new Error(
					"This extension ctx is stale after session replacement or reload",
				);
			},
		});
		return ctx;
	}

	for (const { event, payload } of [
		{ event: "session_start", payload: makeSessionStartEvent() },
		// #4631: the hook that reads ctx to build an injection.
		{ event: "context_with_system", payload: makeContextWithSystemEvent() },
	]) {
		it(`hands a MID-handler stale throw to the wrapper from ${event} (#1929)`, async () => {
			const pi = createPiMock();
			extension(pi.asExtensionAPI());

			await expect(
				pi.emit(event, payload, makeCtxThatDiesMidHandler()),
			).resolves.not.toThrow();

			// Without the rethrow this passes the "resolves" half and records
			// nothing: the handler's own catch logs `… crashed` / `… event error`
			// and the class stays invisible.
			expectStaleSkipRecorded(event);
			expect(
				getDegradationSummary().find(
					(entry) => entry.kind === "extension-ctx-stale",
				)?.latestReasons[0]?.reason,
			).toContain("mid-handler");
		});
	}

	it("keeps a NON-stale handler failure loud instead of absorbing it", async () => {
		// The guard classifies by message. An unrelated throw must still escape,
		// and must never be counted as a stale-ctx skip — that would turn every
		// handler bug into silence.
		const pi = createPiMock();
		extension(pi.asExtensionAPI());
		const ctx = makeCtx();
		Object.defineProperty(ctx, "signal", {
			configurable: true,
			get() {
				throw new Error("boom: not a stale ctx");
			},
		});

		await expect(
			pi.emit("tool_result", { toolName: "edit" }, ctx),
		).rejects.toThrow("boom: not a stale ctx");
		expect(
			getDegradationSummary().find(
				(entry) => entry.kind === "extension-ctx-stale",
			),
		).toBeUndefined();
	});
});

/**
 * #2884 — a crashed hook handler must not be invisible under the test runner.
 *
 * Recurrence this guards: #2859. `index.ts` swallows a crashed handler into
 * `dbg(...)` so a pi-lens bug can never take down the host's session, and `dbg`
 * writes nothing under vitest — so fourteen `session_start` awaits in
 * `tests/index-integration.test.ts` rejected into that catch, every assertion
 * after them was vacuous, and the file stayed green. #2866 closed the hole for
 * `session_start` alone; seven sibling catches still swallowed silently, and
 * `turn_end`'s swallow had already hidden a partial `read-guard` mock in a live
 * test. Each case below drives ONE real registration through `createPiMock`
 * with a crash injected into the seam that catch site wraps, and asserts two
 * independent effects: the crash reaches the caller under the runner, and
 * production's swallow leaves one bounded `hook-handler-crash` ledger row that
 * names the handler.
 */
describe("hook handler crash surfacing (#2884)", () => {
	let tmp: string;

	beforeEach(() => {
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-crash-surface-"));
		handlerCrashInjection.site = undefined;
		_resetSessionLifecycleForTests();
		resetBusPublishForTests();
		resetDegradationLedger();
	});
	afterEach(() => {
		handlerCrashInjection.site = undefined;
		_resetSessionLifecycleForTests();
		resetBusPublishForTests();
		resetDegradationLedger();
		removeTempDirSync(tmp);
	});

	/** The bounded production record every swallowed crash must leave. */
	function crashLedgerGroup() {
		return getDegradationSummary().find(
			(entry) => entry.kind === "hook-handler-crash",
		);
	}

	function expectCrashRecorded(handler: string): void {
		const group = crashLedgerGroup();
		expect(
			group,
			`${handler} crashed without a hook-handler-crash ledger record`,
		).toBeDefined();
		expect(group?.latestReasons.map((reason) => reason.subject)).toContain(
			handler,
		);
	}

	/** A live ctx whose `signal` read throws something that is NOT a stale ctx. */
	function makeCtxWhoseSignalCrashes(sessionId: string) {
		const ctx = makeCtx({ cwd: tmp, sessionId });
		Object.defineProperty(ctx, "signal", {
			configurable: true,
			get() {
				throw new Error(`probe: ${sessionId} boom`);
			},
		});
		return ctx;
	}

	it("surfaces a crashed session_start under the test runner and records it", async () => {
		handlerCrashInjection.site = "session_start";
		const pi = createPiMock();
		extension(pi.asExtensionAPI());

		await expect(
			pi.emit("session_start", makeSessionStartEvent(), makeCtx({ cwd: tmp })),
		).rejects.toThrow("probe: session_start boom");

		expectCrashRecorded("session_start");
	});

	// #3612 (scope note on #3612 from the #3757 review): the activation's
	// scope is the one handleSessionStart's reset began, even when a later step
	// of that handler throws. The recurrence: `scope` was assigned only after
	// the awaited handler returned, so a crash left it unset, and the session's
	// activations (and its advisories, #3757) had no scope to live in.
	it("keeps the scope a crashed session_start began, so an activation survives /reload", async () => {
		handlerCrashInjection.site = "session_start_after_reset";
		const pi = createPiMock();
		extension(pi.asExtensionAPI());
		const ctx = makeCtx({ cwd: tmp });
		await expect(
			pi.emit("session_start", { reason: "startup" }, ctx),
		).rejects.toThrow("probe: session_start boom after reset");
		handlerCrashInjection.site = undefined;
		const loader = pi.getTool("pi_lens_activate_tools") as {
			execute: (...args: unknown[]) => Promise<unknown>;
		};
		await loader.execute(
			"activate",
			{ tools: ["ast_grep_search"] },
			undefined,
			undefined,
			ctx,
		);

		// pi-mock bound: this lifecycle assertion does not re-run the factory or reproduce host ordering.
		await pi.simulateSessionShutdownAndRebuild("reload", ctx);

		expect(pi.activeTools.has("ast_grep_search")).toBe(true);
		expect(pi.activeTools.has("ast_grep_replace")).toBe(false);
	});

	// #3612: an activation whose session_start never ran (a stale ctx skips
	// the whole handler) has no scope to hand off. The recurrence: the
	// shutdown snapshotting an undefined scope, which throws into pi's
	// teardown.
	it("hands nothing off from a reload shutdown before any session_start", async () => {
		const pi = createPiMock();
		extension(pi.asExtensionAPI());

		await expect(
			pi.emit("session_shutdown", { reason: "reload" }, makeCtx({ cwd: tmp })),
		).resolves.toBeUndefined();
		expect(takeHandoff("reload", undefined)).toBeUndefined();
	});

	// #3819: the primary shutdown reads the session manager that a
	// file-less slot's ticket is bound to. The recurrence: that read,
	// unguarded, throwing a stale ctx's error into pi's teardown.
	it("tears down a primary reload whose ctx went stale before the slot's session manager was read", async () => {
		const pi = createPiMock();
		extension(pi.asExtensionAPI());
		await pi.emit(
			"session_start",
			makeSessionStartEvent(),
			makeCtx({ cwd: tmp }),
		);
		const stale = makeCtx({ cwd: tmp });
		Object.defineProperty(stale, "sessionManager", {
			configurable: true,
			get() {
				throw new Error(
					"This extension ctx is stale after session replacement or reload",
				);
			},
		});

		await expect(
			pi.emit("session_shutdown", { reason: "reload" }, stale),
		).resolves.toBeUndefined();
	});

	it("surfaces a crashed observed_settled_sweep under the test runner and records it", async () => {
		handlerCrashInjection.site = "observed_settled_sweep";
		const pi = createPiMock();
		extension(pi.asExtensionAPI());

		await expect(
			pi.emit("agent_settled", {}, makeCtx({ cwd: tmp, sessionId: "sweep" })),
		).rejects.toThrow("probe: observed_settled_sweep boom");

		expectCrashRecorded("observed_settled_sweep");
	});

	it("surfaces a crashed observed_ledger_refresh under the test runner and records it", async () => {
		handlerCrashInjection.site = "observed_ledger_refresh";
		const pi = createPiMock();
		extension(pi.asExtensionAPI());

		await expect(
			pi.emit("agent_settled", {}, makeCtx({ cwd: tmp, sessionId: "refresh" })),
		).rejects.toThrow("probe: observed_ledger_refresh boom");

		expectCrashRecorded("observed_ledger_refresh");
	});

	it("surfaces a crashed agent_settled deferred_mutation_drain under the test runner and records it", async () => {
		handlerCrashInjection.site = "deferred_mutation_drain";
		const pi = createPiMock();
		extension(pi.asExtensionAPI());

		await expect(
			pi.emit("agent_settled", {}, makeCtx({ cwd: tmp, sessionId: "drain" })),
		).rejects.toThrow("probe: deferred_mutation_drain boom");

		expectCrashRecorded("agent_settled deferred_mutation_drain");
	});

	it("surfaces a crashed agent_end under the test runner and records it", async () => {
		const pi = createPiMock();
		extension(pi.asExtensionAPI());

		// `agent_end` reads no `signal`; its guarded read is `ui`.
		const ctx = makeCtx({ cwd: tmp, sessionId: "ae" });
		Object.defineProperty(ctx, "ui", {
			configurable: true,
			get() {
				throw new Error("probe: ae boom");
			},
		});

		await expect(pi.emit("agent_end", { messages: [] }, ctx)).rejects.toThrow(
			"probe: ae boom",
		);

		expectCrashRecorded("agent_end");
	});

	it("surfaces a crashed turn_end under the test runner and records it", async () => {
		const pi = createPiMock();
		extension(pi.asExtensionAPI());

		await expect(
			pi.emit("turn_end", {}, makeCtxWhoseSignalCrashes("te")),
		).rejects.toThrow("probe: te boom");

		expectCrashRecorded("turn_end");
	});

	it("surfaces a crashed message_end under the test runner and records it", async () => {
		// The ninth member, found by this PR's class sweep and absent from the
		// issue's table: its catch says `handler error`, not `… crashed`, so the
		// issue's grep never saw it.
		handlerCrashInjection.site = "message_end";
		const pi = createPiMock();
		extension(pi.asExtensionAPI());

		await expect(
			pi.emit("message_end", { message: {} }, makeCtx({ cwd: tmp })),
		).rejects.toThrow("probe: message_end boom");

		expectCrashRecorded("message_end");
	});

	it("records a crashed quiet_window while the fire-and-forget host survives", async () => {
		handlerCrashInjection.site = "quiet_window";
		const pi = createPiMock();
		extension(pi.asExtensionAPI());

		await expect(
			pi.emit("agent_settled", {}, makeCtx({ cwd: tmp, sessionId: "quiet" })),
		).resolves.toBeUndefined();
		await new Promise<void>((resolve) => setImmediate(resolve));

		expectCrashRecorded("quiet_window");
	});

	it("classifies a stale observed-ledger refresh without recording a handler crash", async () => {
		const savedVitest = process.env.VITEST;
		delete process.env.VITEST;
		try {
			const pi = createPiMock();
			extension(pi.asExtensionAPI());
			const staleCtx = makeCtx({ cwd: tmp, sessionId: "refresh-stale" });
			Object.defineProperty(staleCtx, "signal", {
				configurable: true,
				get() {
					// Keep the ctx live through dispatch, ambient-signal setup, and the
					// observed sweep. The stale swap lands only at the refresh read.
					if (new Error().stack?.includes("refreshObservedLedgerSafely"))
						throw new Error(
							"This extension ctx is stale after session replacement or reload",
						);
					return undefined;
				},
			});

			await expect(
				pi.emit("agent_settled", {}, staleCtx),
			).resolves.toBeUndefined();

			expect(getDegradationSummary()).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ kind: "extension-ctx-stale" }),
				]),
			);
			expect(crashLedgerGroup()).toBeUndefined();
		} finally {
			if (savedVitest === undefined) delete process.env.VITEST;
			else process.env.VITEST = savedVitest;
		}
	});

	it("keeps swallowing a crashed turn_end off the test runner, with one bounded record", async () => {
		// The production direction, and the only one the `if (process.env.VITEST)`
		// guard's `if (true)` mutation can red: with no runner present the host's
		// turn must still resolve, and the crash must still be counted exactly
		// once per handler per session however many turns crash.
		const savedVitest = process.env.VITEST;
		process.env.VITEST = undefined as unknown as string;
		delete process.env.VITEST;
		try {
			const pi = createPiMock();
			extension(pi.asExtensionAPI());

			await expect(
				pi.emit("turn_end", {}, makeCtxWhoseSignalCrashes("te")),
			).resolves.toBeUndefined();
			await expect(
				pi.emit("turn_end", {}, makeCtxWhoseSignalCrashes("te")),
			).resolves.toBeUndefined();
		} finally {
			if (savedVitest === undefined) delete process.env.VITEST;
			else process.env.VITEST = savedVitest;
		}

		expectCrashRecorded("turn_end");
		expect(crashLedgerGroup()?.count).toBe(1);
	});
});

// #3959: mount-seam witness — ui.compactWidget must travel from the flag through
// the setWidget factory to component.render. The renderWidget unit tests cannot
// kill a mutation that hardcodes { compact: ... } to true/false (review 2).
describe("ui.compactWidget mount seam (#3959)", () => {
	let mountSeq = 0;

	function seedSummaryFixture(): string {
		clearWidgetState();
		const filePath = path.join(process.cwd(), "compact-widget-mount.ts");
		setSessionLanguages(["css", "html", "json", "jsts", "markdown", "shell"]);
		recordRunner(filePath, "type-safety", "failed", 1);
		recordDiagnostics(filePath, [
			{
				severity: "error",
				semantic: "blocking",
				message: "blocking detail",
				line: 2278,
				rule: "typescript:2451",
			},
			{
				severity: "warning",
				message: "warning detail",
				line: 497,
				rule: "ts-react-antipatterns",
			},
		]);
		return filePath;
	}

	// Walk the real extension → session_start → setWidget path to grab the
	// factory and instantiate the component it returns.
	async function mountWidget(
		config: Record<string, unknown>,
		flags: Record<string, boolean> = {},
	) {
		// Earlier tests leave a primary registration behind; without a reset this
		// session_start is classified concurrent-secondary and skips mounting.
		_resetSessionLifecycleForTests();
		const { tmpDir, cleanup } = setupTestEnvironment("pi-lens-compact-widget-");
		const savedHome = process.env.PI_LENS_HOME;
		// Isolate the real ~/.pi-lens config: the widget defaults to visible and
		// the flag is decided by the mock alone.
		process.env.PI_LENS_HOME = tmpDir;
		try {
			setGlobalConfig(config);
			const pi = createPiMock();
			extension(pi.asExtensionAPI());
			for (const [name, value] of Object.entries(flags))
				pi.setFlag(name, value);
			const ctx = makeCtx({
				cwd: process.cwd(),
				sessionId: `compact-widget-mount-${++mountSeq}`,
			});
			await pi.emit("session_start", { reason: "startup" }, ctx);

			const mount = ctx.widgetCalls.find((call) => call.key === "pi-lens");
			expect(mount?.content).toBeTypeOf("function");
			const factory = mount!.content as (
				tui: { requestRender: () => void },
				theme: { fg: (color: string, s: string) => string },
			) => { render: (width: number) => string[] };
			return factory(
				{ requestRender: () => {} },
				{ fg: (_color: string, s: string) => s },
			);
		} finally {
			if (savedHome === undefined) delete process.env.PI_LENS_HOME;
			else process.env.PI_LENS_HOME = savedHome;
			cleanup();
		}
	}

	it("renders one compact line when lens-compact-widget is enabled", async () => {
		try {
			const component = await mountWidget({ ui: { compactWidget: true } });
			// The session_start store restore during mounting clears widget state,
			// so seed the fixture only after mounting.
			seedSummaryFixture();
			const lines = component.render(120);
			expect(lines).toHaveLength(1);
			expect(lines[0]).toContain("1E");
			expect(lines[0]).toContain("1W");
		} finally {
			clearWidgetState();
		}
	});

	// Recurrence (#6536): a sweep scheduled without the host's flags keeps the
	// changed row of a scanner the user switched off.
	it.each(["a store change", "a drawn frame"])(
		"hands the host's flags to the stale sweep on %s",
		async (trigger) => {
			shortenTimer(STALE_RECONCILE_DEBOUNCE_MS, 20);
			const { tmpDir, cleanup } = setupTestEnvironment("pi-lens-sweep-flags-");
			const file = path.join(tmpDir, "a.ts");
			fs.writeFileSync(file, "export const value = 1;\n");
			const later = new Date(Date.now() + 60_000);
			fs.utimesSync(file, later, later);
			const row = {
				severity: "error",
				message: "sqli",
				line: 1,
				serverId: "opengrep",
			};
			// Resolves on the store write of the sweep `act` leaves pending.
			const swept = (act: () => void) =>
				new Promise<void>((resolve) => {
					act();
					setRenderCallback(resolve);
				});
			// A sweep pending from an earlier mount carries that mount's flags.
			const spendPending = () =>
				swept(() => {
					setRenderCallback(() => {});
					recordDiagnostics(path.join(tmpDir, "gone.ts"), [row]);
					scheduleStaleReconcile();
				});
			const mount = () => mountWidget({}, { "no-opengrep": true });
			try {
				if (trigger === "a store change") {
					await spendPending();
					await mount();
					await swept(() => recordDiagnostics(file, [row]));
				} else {
					const component = await mount();
					// Only the draw can ask: the store's own callback is replaced.
					await spendPending();
					setRenderCallback(() => {});
					recordDiagnostics(file, [row]);
					await swept(() => component.render(120));
				}
				expect(getFileDiagnosticSummaries()).toMatchObject([
					{ hasFinalSnapshot: false, diagnostics: [] },
				]);
			} finally {
				vi.mocked(globalThis.setTimeout).mockRestore();
				clearWidgetState();
				cleanup();
			}
		},
	);

	it("keeps the multi-line widget when the flag is not set", async () => {
		try {
			const component = await mountWidget({});
			const filePath = seedSummaryFixture();
			const lines = component.render(120);
			expect(lines.length).toBeGreaterThan(1);
			expect(lines.join("\n")).toContain(path.basename(filePath));
		} finally {
			clearWidgetState();
		}
	});

	it("ends with a blank separator line when widget.position is aboveEditor", async () => {
		try {
			const component = await mountWidget({
				widget: { position: "aboveEditor" },
			});
			seedSummaryFixture();
			const lines = component.render(120);
			expect(lines.length).toBeGreaterThan(1);
			expect(lines.at(-1)).toBe("");
			expect(lines.at(-2)).not.toBe("");
		} finally {
			clearWidgetState();
		}
	});

	it("adds no blank separator line below the editor", async () => {
		try {
			const component = await mountWidget({
				widget: { position: "belowEditor" },
			});
			seedSummaryFixture();
			const lines = component.render(120);
			expect(lines.at(-1)).not.toBe("");
		} finally {
			clearWidgetState();
		}
	});

	it("adds no blank line above the editor when the widget renders nothing", async () => {
		try {
			const component = await mountWidget({
				widget: { position: "aboveEditor", hideWhenClean: true },
			});
			clearWidgetState();
			expect(component.render(120)).toEqual([]);
		} finally {
			clearWidgetState();
		}
	});
});
