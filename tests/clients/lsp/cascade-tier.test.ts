/**
 * Tests for clients/lsp/cascade-tier.ts (#458, re-scope №2) — the tier
 * classifier and the kill switch. The actual "skip the in-lane wait" call site lives in
 * clients/dispatch/integration.ts and is covered by cascade-compute.test.ts;
 * this file unit-tests the standalone policy module.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getStrategy } from "../../../clients/lsp/wait-policy/strategies.js";

const getServersForFileWithConfig = vi.fn();

const FILE = "C:/repo/neighbor.ts";

function server(id: string, role?: "language" | "auxiliary") {
	return {
		id,
		name: id,
		extensions: [".ts"],
		root: async () => "C:/repo",
		role,
	};
}

describe("classifyCascadeWaitTier", () => {
	let mod: typeof import("../../../clients/lsp/cascade-tier.js");

	beforeEach(async () => {
		vi.resetModules();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		getServersForFileWithConfig.mockReset();
		mod = await import("../../../clients/lsp/cascade-tier.js");
	});

	it("classifies a push-only, silentOnClean server (typescript) as tier3-silent", () => {
		getServersForFileWithConfig.mockReturnValue([server("typescript")]);
		const snapshots = [
			{
				serverId: "typescript",
				root: "C:/repo",
				operationSupport: {} as any,
				workspaceDiagnosticsSupport: { mode: "push-only" as const },
				advertisedCommands: [],
				rawCapabilityKeys: [],
			},
		];
		const tier = mod.classifyCascadeWaitTier({} as any, FILE, snapshots as any);
		expect(tier).toBe("tier3-silent");
	});

	it("keeps TypeScript's silent-clean cascade tier while its first publish is measured direct (#4615)", () => {
		// The two axes are independent: `first-publish=direct` in
		// docs/lsp-capability-matrix.md is the dirty-file measurement, so no hold
		// marker exists, and `silentOnClean` still makes the cascade skip its
		// in-lane wait (tier 3). Losing either half is a cascade regression.
		getServersForFileWithConfig.mockReturnValue([server("typescript")]);
		const strategy = getStrategy("typescript", "classic");
		expect(strategy.emptyFirstPublish).toBeUndefined();
		expect(strategy.silentOnClean).toBe(true);
		expect(
			mod.classifyServerWaitTier("typescript", {
				serverId: "typescript",
				root: "C:/repo",
				operationSupport: {} as any,
				workspaceDiagnosticsSupport: { mode: "push-only" as const },
				advertisedCommands: [],
				rawCapabilityKeys: [],
				launchVariant: "classic" as const,
			} as any),
		).toBe("tier3-silent");
	});

	// #524/#529/#541/#558: "typescript" can be either the classic
	// typescript-language-server or TS7's native `tsc --lsp --stdio` (PR #526).
	// Classic is confirmed silentOnClean (re-measured 2026-07-12, unaffected by
	// the native-ts7 drift below) — the classifier's `launchVariant` branch
	// keeps the classic/unmarked path exactly as before, pinned unchanged.
	// Recurrence (#4485): classic tsserver neighbours were deferred to the
	// quiet window (77% of real outcomes), which mostly never came, while the
	// #707 sync confirm that answers them in ~320 ms sat unused in the
	// in-lane touch.
	it("classifies a silent classic typescript server that advertises typescript.tsserverRequest as command-pull", () => {
		getServersForFileWithConfig.mockReturnValue([server("typescript")]);
		const snapshot = (advertisedCommands: string[]) => [
			{
				serverId: "typescript",
				root: "C:/repo",
				operationSupport: {} as any,
				workspaceDiagnosticsSupport: { mode: "push-only" as const },
				launchVariant: "classic",
				advertisedCommands,
				rawCapabilityKeys: [],
			},
		];
		expect(
			mod.classifyCascadeWaitTier(
				{} as any,
				FILE,
				snapshot(["typescript.tsserverRequest"]) as any,
			),
		).toBe("command-pull");
		// Without the command there is nothing to pull with: still silent.
		expect(
			mod.classifyCascadeWaitTier({} as any, FILE, snapshot([]) as any),
		).toBe("tier3-silent");
	});

	it("classifies a classic-variant typescript snapshot with silentOnClean as tier3-silent (pinned, unchanged)", () => {
		getServersForFileWithConfig.mockReturnValue([server("typescript")]);
		const snapshots = [
			{
				serverId: "typescript",
				root: "C:/repo",
				operationSupport: {} as any,
				workspaceDiagnosticsSupport: { mode: "push-only" as const },
				advertisedCommands: [],
				rawCapabilityKeys: [],
				launchVariant: "classic" as const,
			},
		];
		expect(mod.classifyCascadeWaitTier({} as any, FILE, snapshots as any)).toBe(
			"tier3-silent",
		);
	});

	// #541/#558/#5348: native-ts7 is never `tier3-silent`. For that tier
	// touchFile's silent-confirm gate reads a lapsed wait as clean, and nothing
	// shows that a push-only TS7 build publishes a file's errors inside the
	// budget (native TS7 7.0.2 is a pull server, #5348).
	// The shared policy stays on "waits". The cascade wrapper uses its late
	// publication through the bounded collect-later path.
	it("classifies a native-ts7 typescript snapshot for cascade collect-later (#1444)", () => {
		getServersForFileWithConfig.mockReturnValue([server("typescript")]);
		const snapshots = [
			{
				serverId: "typescript",
				root: "C:/repo",
				operationSupport: {} as any,
				workspaceDiagnosticsSupport: { mode: "push-only" as const },
				advertisedCommands: [],
				rawCapabilityKeys: [],
				launchVariant: "native-ts7" as const,
			},
		];
		expect(mod.classifyCascadeWaitTier({} as any, FILE, snapshots as any)).toBe(
			"collect-later",
		);
	});

	// #4914: `effect-tsgo` runs the same typescript-go server as native-ts7.
	// Recurrence it prevents: the variant read as "not native", so its snapshot
	// took classic's tier3-silent path and the cascade skipped a wait the server
	// needs.
	it("classifies an effect-tsgo typescript snapshot like native-ts7 (#4914)", () => {
		getServersForFileWithConfig.mockReturnValue([server("typescript")]);
		const snapshot = {
			serverId: "typescript",
			root: "C:/repo",
			operationSupport: {} as any,
			workspaceDiagnosticsSupport: { mode: "push-only" as const },
			advertisedCommands: [],
			rawCapabilityKeys: [],
			launchVariant: "effect-tsgo" as const,
		};
		expect(
			mod.classifyCascadeWaitTier({} as any, FILE, [snapshot] as any),
		).toBe("collect-later");
		expect(mod.classifyServerWaitTier("typescript", snapshot as any)).toBe(
			"waits",
		);
	});

	it("keeps the shared native-ts7 server policy on waits outside cascade", () => {
		const snapshot = {
			serverId: "typescript",
			root: "C:/repo",
			operationSupport: {} as any,
			workspaceDiagnosticsSupport: { mode: "push-only" as const },
			advertisedCommands: [],
			rawCapabilityKeys: [],
			launchVariant: "native-ts7" as const,
		};
		expect(mod.classifyServerWaitTier("typescript", snapshot as any)).toBe(
			"waits",
		);
	});

	it("classifies a typescript snapshot with NO launchVariant marker (older snapshot) as tier3-silent — unchanged today-behavior", () => {
		getServersForFileWithConfig.mockReturnValue([server("typescript")]);
		const snapshots = [
			{
				serverId: "typescript",
				root: "C:/repo",
				operationSupport: {} as any,
				workspaceDiagnosticsSupport: { mode: "push-only" as const },
				advertisedCommands: [],
				rawCapabilityKeys: [],
				// no launchVariant field at all
			},
		];
		expect(mod.classifyCascadeWaitTier({} as any, FILE, snapshots as any)).toBe(
			"tier3-silent",
		);
	});

	it("classifies a pull-mode server as pull-capable", () => {
		getServersForFileWithConfig.mockReturnValue([server("rust")]);
		const snapshots = [
			{
				serverId: "rust",
				root: "C:/repo",
				operationSupport: {} as any,
				workspaceDiagnosticsSupport: { mode: "pull" as const },
				advertisedCommands: [],
				rawCapabilityKeys: [],
			},
		];
		expect(mod.classifyCascadeWaitTier({} as any, FILE, snapshots as any)).toBe(
			"pull-capable",
		);
	});

	it("keeps an unobserved custom no-provider server on its first-contact wait", () => {
		const snapshot = {
			serverId: "dexter",
			root: "C:/repo",
			customServer: true,
			operationSupport: {} as any,
			workspaceDiagnosticsSupport: { mode: "push-only" as const },
			advertisedCommands: [],
			rawCapabilityKeys: [],
		};
		expect(mod.classifyServerWaitTier("dexter", snapshot as any)).toBe("waits");
	});

	it("classifies a custom server as navigation-only only after its silent wait latches", () => {
		const snapshot = {
			serverId: "dexter",
			root: "C:/repo",
			customServer: true,
			diagnosticsUnsupported: true,
			operationSupport: {} as any,
			workspaceDiagnosticsSupport: { mode: "push-only" as const },
			advertisedCommands: [],
			rawCapabilityKeys: [],
		};
		expect(mod.classifyServerWaitTier("dexter", snapshot as any)).toBe(
			"diagnostics-unsupported",
		);
	});

	it("latches a custom server to normal waits after any publish", () => {
		const snapshot = {
			serverId: "dexter",
			root: "C:/repo",
			customServer: true,
			diagnosticsPublished: true,
			operationSupport: {} as any,
			workspaceDiagnosticsSupport: { mode: "push-only" as const },
			advertisedCommands: [],
			rawCapabilityKeys: [],
		};
		expect(mod.classifyServerWaitTier("dexter", snapshot as any)).toBe("waits");
	});

	it("classifies a push-only server WITHOUT silentOnClean (e.g. pyright, tier 2) as waits", () => {
		getServersForFileWithConfig.mockReturnValue([server("python")]);
		const snapshots = [
			{
				serverId: "python",
				root: "C:/repo",
				operationSupport: {} as any,
				workspaceDiagnosticsSupport: { mode: "push-only" as const },
				advertisedCommands: [],
				rawCapabilityKeys: [],
			},
		];
		expect(mod.classifyCascadeWaitTier({} as any, FILE, snapshots as any)).toBe(
			"waits",
		);
	});

	it("fails safe to waits when there's no live snapshot for the primary server yet", () => {
		getServersForFileWithConfig.mockReturnValue([server("typescript")]);
		expect(mod.classifyCascadeWaitTier({} as any, FILE, [])).toBe("waits");
	});

	it("fails safe to waits when there are no configured servers for the file", () => {
		getServersForFileWithConfig.mockReturnValue([]);
		expect(mod.classifyCascadeWaitTier({} as any, FILE, [])).toBe("waits");
	});

	it("only considers the primary (non-auxiliary) server", () => {
		getServersForFileWithConfig.mockReturnValue([
			server("typescript"),
			server("opengrep", "auxiliary"),
		]);
		const snapshots = [
			{
				serverId: "opengrep",
				root: "C:/repo",
				operationSupport: {} as any,
				workspaceDiagnosticsSupport: { mode: "push-only" as const },
				advertisedCommands: [],
				rawCapabilityKeys: [],
			},
			{
				serverId: "typescript",
				root: "C:/repo",
				operationSupport: {} as any,
				workspaceDiagnosticsSupport: { mode: "push-only" as const },
				advertisedCommands: [],
				rawCapabilityKeys: [],
			},
		];
		// The auxiliary snapshot (opengrep) must not be mistaken for the primary's.
		expect(mod.classifyCascadeWaitTier({} as any, FILE, snapshots as any)).toBe(
			"tier3-silent",
		);
	});
});

describe("isTierAwareCascadeEnabled kill switch", () => {
	let mod: typeof import("../../../clients/lsp/cascade-tier.js");
	const originalEnv = process.env.PI_LENS_TIER_AWARE_CASCADE;

	beforeEach(async () => {
		vi.resetModules();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		delete process.env.PI_LENS_TIER_AWARE_CASCADE;
		mod = await import("../../../clients/lsp/cascade-tier.js");
		mod._resetTierAwareCascadeEnabledForTests();
	});

	afterEach(() => {
		if (originalEnv === undefined) {
			delete process.env.PI_LENS_TIER_AWARE_CASCADE;
		} else {
			process.env.PI_LENS_TIER_AWARE_CASCADE = originalEnv;
		}
	});

	it("defaults to enabled", () => {
		expect(mod.isTierAwareCascadeEnabled()).toBe(true);
	});

	it("PI_LENS_TIER_AWARE_CASCADE=0 disables it", () => {
		process.env.PI_LENS_TIER_AWARE_CASCADE = "0";
		mod._resetTierAwareCascadeEnabledForTests();
		expect(mod.isTierAwareCascadeEnabled()).toBe(false);
	});

	it("any other value keeps it enabled", () => {
		process.env.PI_LENS_TIER_AWARE_CASCADE = "false";
		mod._resetTierAwareCascadeEnabledForTests();
		expect(mod.isTierAwareCascadeEnabled()).toBe(true);
	});

	it("memoizes the read (module-level cache, like isQuietWindowEnabled)", () => {
		expect(mod.isTierAwareCascadeEnabled()).toBe(true);
		process.env.PI_LENS_TIER_AWARE_CASCADE = "0";
		// Still true — cached until _resetTierAwareCascadeEnabledForTests().
		expect(mod.isTierAwareCascadeEnabled()).toBe(true);
	});
});
