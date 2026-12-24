import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { endMockSessions } from "./support/mock-session-teardown.js";
import extension from "../index.js";
import { createPiMock, makeCtx } from "./support/pi-mock.js";
import { removeTempDirSync } from "./clients/test-utils.js";
import { useGlobalConfig } from "./support/global-config.js";
import {
	clearWidgetState,
	recordDiagnostics,
	recordLsp,
	recordRunner,
	setSessionLanguages,
	WIDGET_CLEAR_HIDE_DELAY_MS,
} from "../clients/widget-state.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../clients/degradation-ledger.js";

const { logExtensionSpy } = vi.hoisted(() => ({ logExtensionSpy: vi.fn() }));
vi.mock("../clients/extension-log.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../clients/extension-log.js")>()),
	logExtension: logExtensionSpy,
}));

// Same two heavy seams tests/index-wiring.test.ts stubs, so firing
// session_start stays a fast deterministic wiring check.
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
const handleSessionStart = vi.hoisted(() =>
	vi.fn(async (_deps: { tellOnce?: unknown }) => {}),
);
vi.mock("../clients/runtime-session.js", () => ({ handleSessionStart }));

const tmpDirs: string[] = [];
const setGlobalConfig = useGlobalConfig();

function tmpProject(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-mode-aware-"));
	tmpDirs.push(dir);
	return dir;
}

afterEach(async () => {
	await endMockSessions();
	vi.useRealTimers();
	clearWidgetState();
	resetDegradationLedger();
	for (const dir of tmpDirs.splice(0)) removeTempDirSync(dir);
});

/**
 * #1334 S2 — terminal-ownership behavior is derived from the HOST's
 * `ctx.mode`, not guessed. The widget is a terminal-only custom component; the
 * one-shot output modes get no proactive notify chatter.
 */
// Recurrence (#6568): print and json mode show nothing, so a once-only notice
// claimed there would never be seen.
describe("the once-only session notice is mode-derived (#6568)", () => {
	for (const [mode, expected] of [
		["print", null],
		["tui", undefined],
	] as const) {
		it(`hands session_start the right notice sink in "${mode}" mode`, async () => {
			handleSessionStart.mockClear();
			const pi = createPiMock();
			extension(pi.asExtensionAPI());
			await pi.emit(
				"session_start",
				{ reason: "startup" },
				makeCtx({ cwd: tmpProject(), mode }),
			);
			await vi.waitFor(() => expect(handleSessionStart).toHaveBeenCalled());
			expect(handleSessionStart.mock.calls[0][0].tellOnce).toBe(expected);
		});
	}
});

/**
 * The mount is driven through `/lens-widget-toggle` rather than
 * `session_start`: #473's concurrent-secondary guard makes a SECOND
 * `session_start` in the same process return early, which would make these
 * assertions silently order-dependent (and the negative ones vacuous). The
 * command path runs the same `mountLensWidget` through the real handler.
 * The widget starts visible, so the first toggle hides it and the second is
 * the mount under test.
 */
describe("widget mounting is mode-derived (#1334 S2)", () => {
	async function toggleTwice(mode: "tui" | "rpc" | "json" | "print") {
		const pi = createPiMock();
		extension(pi.asExtensionAPI());
		const ctx = makeCtx({ cwd: tmpProject(), mode });
		await pi.runCommand("lens-widget-toggle", "", ctx);
		await pi.runCommand("lens-widget-toggle", "", ctx);
		return ctx;
	}

	/** A mount is a setWidget call carrying a component factory. */
	const mounts = (ctx: Awaited<ReturnType<typeof toggleTwice>>) =>
		ctx.widgetCalls.filter((c) => typeof c.content === "function");

	for (const mode of ["print", "json", "rpc"] as const) {
		it(`never mounts the widget in "${mode}" mode`, async () => {
			const ctx = await toggleTwice(mode);

			expect(mounts(ctx)).toHaveLength(0);
		});
	}

	it('explains the MODE, not the pi version, when refusing in "rpc"', async () => {
		const ctx = await toggleTwice("rpc");

		const last = ctx.notifications.at(-1);
		expect(last?.message).toContain("interactive TUI");
		expect(last?.message).toContain("rpc");
		expect(last?.type).toBe("warning");
	});

	it('mounts the widget in "tui" mode', async () => {
		const ctx = await toggleTwice("tui");

		expect(mounts(ctx)).toHaveLength(1);
		expect(mounts(ctx)[0]).toMatchObject({
			key: "pi-lens",
			options: { placement: "belowEditor" },
		});
	});

	it('mounts the widget above the editor when widget.position is "aboveEditor"', async () => {
		setGlobalConfig({ widget: { position: "aboveEditor" } });

		const ctx = await toggleTwice("tui");

		expect(mounts(ctx)).toHaveLength(1);
		expect(mounts(ctx)[0]).toMatchObject({
			key: "pi-lens",
			options: { placement: "aboveEditor" },
		});
	});

	/** Mount, then render the mounted component over a settled clean store. */
	async function renderCleanAfterDelay(): Promise<string[]> {
		const ctx = await toggleTwice("tui");
		const factory = mounts(ctx)[0]?.content as (
			tui: { requestRender: () => void },
			theme: { fg: (color: string, text: string) => string },
		) => { render: (width: number) => string[] };
		vi.useFakeTimers();
		const component = factory(
			{ requestRender: () => {} },
			{ fg: (_color, text) => text },
		);
		setSessionLanguages(["jsts"]);
		recordRunner("/repo/a.ts", "type-safety", "succeeded", 0);
		recordDiagnostics("/repo/a.ts", []);
		expect(component.render(120).join("\n")).toContain("✓ clean");
		vi.advanceTimersByTime(WIDGET_CLEAR_HIDE_DELAY_MS);
		return component.render(120);
	}

	it("hides the mounted widget once clean for the delay when widget.hideWhenClean is true", async () => {
		setGlobalConfig({ widget: { hideWhenClean: true } });

		expect(await renderCleanAfterDelay()).toEqual([]);
	});

	it("keeps a clean widget hidden when /lens-widget-toggle mounts it again", async () => {
		setGlobalConfig({ widget: { hideWhenClean: true } });
		const pi = createPiMock();
		extension(pi.asExtensionAPI());
		const ctx = makeCtx({ cwd: tmpProject(), mode: "tui" });
		const toggle = () => pi.runCommand("lens-widget-toggle", "", ctx);
		const mountLast = () => {
			const factory = ctx.widgetCalls
				.filter((c) => typeof c.content === "function")
				.at(-1)?.content as
				| ((
						tui: { requestRender: () => void },
						theme: { fg: (color: string, text: string) => string },
				  ) => { render: (width: number) => string[] })
				| undefined;
			if (!factory) throw new Error("no widget mount recorded");
			return factory(
				{ requestRender: () => {} },
				{ fg: (_color, text) => text },
			);
		};
		await toggle();
		await toggle();
		vi.useFakeTimers();
		setSessionLanguages(["jsts"]);
		recordRunner("/repo/a.ts", "type-safety", "succeeded", 0);
		recordDiagnostics("/repo/a.ts", []);
		const first = mountLast();
		expect(first.render(120).join("\n")).toContain("✓ clean");
		vi.advanceTimersByTime(WIDGET_CLEAR_HIDE_DELAY_MS);
		expect(first.render(120)).toEqual([]);

		await toggle();
		await toggle();

		expect(
			ctx.widgetCalls.filter((c) => typeof c.content === "function"),
		).toHaveLength(2);
		expect(mountLast().render(120)).toEqual([]);
	});

	it("keeps the mounted widget drawn after the delay when widget.hideWhenClean is unset", async () => {
		setGlobalConfig({ widget: {} });

		expect((await renderCleanAfterDelay()).join("\n")).toContain("✓ clean");
	});

	// Recurrence: PR #5725 r1 F1. The hide timer asks the host for a repaint
	// from a detached timer callback; a throwing host repaint escaped it as an
	// uncaught timer error, with no caller to contain it.
	it("contains a throwing host repaint in the hide timer and records it once", async () => {
		setGlobalConfig({ widget: { hideWhenClean: true } });
		const ctx = await toggleTwice("tui");
		const factory = mounts(ctx)[0]?.content as (
			tui: { requestRender: () => void },
			theme: { fg: (color: string, text: string) => string },
		) => { render: (width: number) => string[] };
		vi.useFakeTimers();
		// Healthy while the store writes; throws once the timer repaints.
		let hostBroken = false;
		const requestRender = vi.fn(() => {
			if (hostBroken) throw new Error("host repaint failed");
		});
		const component = factory({ requestRender }, { fg: (_c, text) => text });
		setSessionLanguages(["jsts"]);
		recordRunner("/repo/a.ts", "type-safety", "succeeded", 0);
		recordDiagnostics("/repo/a.ts", []);
		expect(component.render(120).join("\n")).toContain("✓ clean");
		requestRender.mockClear();
		hostBroken = true;

		expect(() =>
			vi.advanceTimersByTime(WIDGET_CLEAR_HIDE_DELAY_MS),
		).not.toThrow();

		expect(requestRender).toHaveBeenCalledTimes(1);
		const groups = getDegradationSummary().filter(
			(g) => g.kind === "widget-change-listener-failed",
		);
		expect(groups).toHaveLength(1);
		expect(groups[0]?.count).toBe(1);
		expect(groups[0]?.latestReasons[0]?.subject).toBe("widget-hide-timer");
		// The timer stays cleared: a later render hides without a second timer.
		expect(component.render(120)).toEqual([]);
		expect(vi.getTimerCount()).toBeLessThanOrEqual(1);
	});

	it("re-mounts on the live UI when the host replaces it (#1381)", async () => {
		const pi = createPiMock();
		extension(pi.asExtensionAPI());
		const ctxA = makeCtx({ cwd: tmpProject(), mode: "tui" });
		const ctxB = makeCtx({ cwd: ctxA.cwd, mode: "tui" });
		const setWidgetA = vi.spyOn(ctxA.ui, "setWidget");
		const setWidgetB = vi.spyOn(ctxB.ui, "setWidget");

		await pi.runCommand("lens-widget-toggle", "", ctxA);
		await pi.runCommand("lens-widget-toggle", "", ctxA);
		await pi.emit("turn_start", {}, ctxB);

		expect(
			setWidgetA.mock.calls.filter(
				([, content]) => typeof content === "function",
			),
		).toHaveLength(1);
		expect(
			setWidgetB.mock.calls.filter(
				([, content]) => typeof content === "function",
			),
		).toHaveLength(1);
	});

	it("does not resurrect a widget toggled off before a UI replacement (#1381)", async () => {
		const pi = createPiMock();
		extension(pi.asExtensionAPI());
		const ctxA = makeCtx({ cwd: tmpProject(), mode: "tui" });
		const ctxB = makeCtx({ cwd: ctxA.cwd, mode: "tui" });
		const setWidgetB = vi.spyOn(ctxB.ui, "setWidget");

		await pi.runCommand("lens-widget-toggle", "", ctxA);
		await pi.runCommand("lens-widget-toggle", "", ctxA);
		await pi.runCommand("lens-widget-toggle", "", ctxA);
		await pi.emit("turn_start", {}, ctxB);

		expect(setWidgetB).not.toHaveBeenCalled();
	});

	it("logs a missing setWidget host once and never throws (#1381)", async () => {
		const pi = createPiMock();
		extension(pi.asExtensionAPI());
		logExtensionSpy.mockClear();
		const ctx = makeCtx({ cwd: tmpProject(), mode: "tui" });
		delete (ctx.ui as { setWidget?: unknown }).setWidget;

		await expect(
			pi.runCommand("lens-widget-toggle", "", ctx),
		).resolves.toBeUndefined();
		await expect(
			pi.runCommand("lens-widget-toggle", "", ctx),
		).resolves.toBeUndefined();
		await expect(pi.emit("turn_start", {}, ctx)).resolves.toBeUndefined();

		expect(
			logExtensionSpy.mock.calls.filter(
				([entry]) =>
					entry.message ===
					"widget mount unavailable: host ui.setWidget is missing",
			),
		).toHaveLength(1);
	});
});

describe("notify chatter is mode-derived (#1334 S2)", () => {
	for (const mode of ["print", "json"] as const) {
		it(`suppresses command notify output in "${mode}" mode`, async () => {
			const pi = createPiMock();
			extension(pi.asExtensionAPI());
			const ctx = makeCtx({ cwd: tmpProject(), mode });

			await pi.runCommand("lens-toggle", "", ctx);

			expect(ctx.notifications).toHaveLength(0);
			expect(getDegradationSummary()).toEqual([
				expect.objectContaining({ kind: "mode-suppression", count: 1 }),
			]);
		});
	}

	for (const mode of ["tui", "rpc"] as const) {
		it(`still notifies in "${mode}" mode`, async () => {
			const pi = createPiMock();
			extension(pi.asExtensionAPI());
			const ctx = makeCtx({ cwd: tmpProject(), mode });

			await pi.runCommand("lens-toggle", "", ctx);

			expect(ctx.notifications).toHaveLength(1);
		});
	}
});

// The widget's header row is a click target: a plain left click collapses every
// row below it, and the next header click expands them again. The claim is what
// the host mounts and paints, so it runs through the same
// `/lens-widget-toggle` mount seam as the cases above.
describe("widget header click collapses the body", () => {
	/** The subset of pi-tui's `TuiMouseEvent` a click case supplies. */
	interface WidgetMouseEvent {
		type: "press" | "release" | "move" | "drag" | "click" | "wheel";
		button: "left" | "middle" | "right" | "none";
		x: number;
		y: number;
		screenX: number;
		screenY: number;
		width: number;
		height: number;
		shift: boolean;
		alt: boolean;
		ctrl: boolean;
	}

	/** The component the widget factory returns, as the host drives it. */
	interface MountedWidget {
		render: (width: number) => string[];
		handleMouse?: (
			event: WidgetMouseEvent,
		) => { handled?: boolean } | undefined;
	}

	const leftClick = (
		overrides: Partial<WidgetMouseEvent> = {},
	): WidgetMouseEvent => ({
		type: "click",
		button: "left",
		x: 3,
		y: 0,
		screenX: 3,
		screenY: 12,
		width: 120,
		height: 3,
		shift: false,
		alt: false,
		ctrl: false,
		...overrides,
	});

	function seedBodyFixture(): string {
		const filePath = "/repo/collapse-widget.ts";
		setSessionLanguages(["jsts"]);
		recordRunner(filePath, "type-safety", "failed", 1);
		recordDiagnostics(filePath, [
			{
				severity: "error",
				semantic: "blocking",
				message: "blocking detail",
				line: 12,
				rule: "typescript:2451",
			},
		]);
		return filePath;
	}

	/** Mount through the command path and hand back the live component with the
	 * host handle the mount kept for repaints. Only a FORCED repaint (the height
	 * step a collapse asks for) is recorded: the store's own invalidations during
	 * the mount and the render are plain `requestRender()` calls. */
	async function mountWidget(
		forcedRepaints: boolean[] = [],
	): Promise<MountedWidget> {
		const pi = createPiMock();
		extension(pi.asExtensionAPI());
		const ctx = makeCtx({ cwd: tmpProject(), mode: "tui" });
		// The widget starts visible: the first toggle hides it, the second mounts.
		await pi.runCommand("lens-widget-toggle", "", ctx);
		await pi.runCommand("lens-widget-toggle", "", ctx);
		const factory = ctx.widgetCalls
			.filter((c) => typeof c.content === "function")
			.at(-1)?.content as
			| ((
					tui: { requestRender: (force?: boolean) => void },
					theme: { fg: (color: string, s: string) => string },
			  ) => MountedWidget)
			| undefined;
		if (!factory) throw new Error("no widget mount recorded");
		return factory(
			{
				requestRender: (force) => {
					if (force === true) forcedRepaints.push(true);
				},
			},
			{ fg: (_color, text) => text },
		);
	}

	it("collapses to the header and expands again on the next header click", async () => {
		const forcedRepaints: boolean[] = [];
		const component = await mountWidget(forcedRepaints);
		seedBodyFixture();
		const expanded = component.render(120);
		expect(expanded.length).toBeGreaterThan(1);

		expect(component.handleMouse?.(leftClick())).toEqual({ handled: true });
		// The collapsed↔expanded step changes the widget's height, so the host
		// needs a forced repaint, not a plain invalidation.
		expect(forcedRepaints).toEqual([true]);

		const collapsed = component.render(120);
		expect(collapsed).toHaveLength(2);
		expect(collapsed[0]).toBe(expanded[0]);
		const frame = collapsed.join("\n");
		expect(frame).toContain("click to expand");
		expect(frame).not.toContain("collapse-widget.ts");

		component.handleMouse?.(leftClick());
		expect(forcedRepaints).toHaveLength(2);
		const reExpanded = component.render(120);
		expect(reExpanded).toHaveLength(expanded.length);
		expect(reExpanded.join("\n")).toContain("collapse-widget.ts");
	});

	it("expands again when the hint row is clicked", async () => {
		const forcedRepaints: boolean[] = [];
		const component = await mountWidget(forcedRepaints);
		seedBodyFixture();
		const expanded = component.render(120);
		component.handleMouse?.(leftClick());
		const collapsed = component.render(120);
		expect(collapsed.join("\n")).toContain("click to expand");

		// The hint says "click to expand", so the row it draws is a target too.
		expect(component.handleMouse?.(leftClick({ y: 1 }))).toEqual({
			handled: true,
		});
		expect(component.render(120)).toHaveLength(expanded.length);
	});

	it("collapses when the expanded hint row is clicked", async () => {
		const forcedRepaints: boolean[] = [];
		const component = await mountWidget(forcedRepaints);
		seedBodyFixture();
		const expanded = component.render(120);
		expect(expanded.length).toBeGreaterThan(2);
		expect(expanded.join("\n")).toContain("click to collapse");

		// The hint row is the last drawn row; a row above it stays inert.
		expect(component.handleMouse?.(leftClick({ y: 1 }))).toBeUndefined();
		expect(
			component.handleMouse?.(leftClick({ y: expanded.length - 1 })),
		).toEqual({ handled: true });
		expect(forcedRepaints).toEqual([true]);
		const collapsed = component.render(120);
		expect(collapsed).toHaveLength(2);
		expect(collapsed.join("\n")).toContain("click to expand");
	});

	it("ignores the click while the widget draws one line", async () => {
		const forcedRepaints: boolean[] = [];
		const component = await mountWidget(forcedRepaints);
		// An LSP-only session at wide width is the header alone: there is no body
		// to hide, and flipping the state unseen would make the NEXT frame (a
		// blocker arriving later) open collapsed.
		recordLsp("typescript", "/repo", "spawn_start");
		expect(component.render(120)).toHaveLength(1);

		expect(component.handleMouse?.(leftClick())).toBeUndefined();
		expect(forcedRepaints).toEqual([]);

		seedBodyFixture();
		const next = component.render(120);
		expect(next.length).toBeGreaterThan(1);
		expect(next.join("\n")).toContain("collapse-widget.ts");
	});

	it("leaves every other click alone", async () => {
		const forcedRepaints: boolean[] = [];
		const component = await mountWidget(forcedRepaints);
		seedBodyFixture();
		const expanded = component.render(120);

		// A modified click, another button, a press (not a click) and a click
		// below the header row all keep their transcript meaning.
		for (const event of [
			leftClick({ button: "right" }),
			leftClick({ button: "middle" }),
			leftClick({ shift: true }),
			leftClick({ alt: true }),
			leftClick({ ctrl: true }),
			leftClick({ type: "press" }),
			leftClick({ y: 1 }),
		]) {
			expect(component.handleMouse?.(event)).toBeUndefined();
		}

		expect(forcedRepaints).toEqual([]);
		expect(component.render(120)).toHaveLength(expanded.length);
	});

	it("ignores the click while the compact summary already IS the header", async () => {
		// A one-line summary has nothing left to collapse, and toggling it
		// silently would leave the later multi-line state collapsed unasked.
		setGlobalConfig({ ui: { compactWidget: true } });
		const component = await mountWidget([]);
		seedBodyFixture();
		expect(component.render(120)).toHaveLength(1);

		expect(component.handleMouse?.(leftClick())).toBeUndefined();
		expect(component.render(120)).toHaveLength(1);
	});
});
