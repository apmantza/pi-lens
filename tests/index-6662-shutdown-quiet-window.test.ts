/**
 * #6662: a quiet window that outlived its session must not recreate the LSP
 * service after `session_shutdown`.
 *
 * Tier 2, inline-factory mode (#4937 L6): the real `session_start`,
 * `agent_settled` and `session_shutdown` handlers run over THIS test graph's
 * modules, so a real registered quiet-window task can hold the settle window
 * open until the session has ended and then let the cascade reconcile task run
 * with no live service.
 */
import * as path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { _resetCascadeTierReconcileRegistrationForTests } from "../clients/lsp/cascade-tier.js";
import {
	_resetBuiltinQuietWindowRegistrationForTests,
	_resetQuietWindowTasksForTests,
	registerQuietWindowTask,
} from "../clients/quiet-window.js";
import {
	fauxAssistantMessage,
	fauxText,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";

const fixture = piSessionFixture();

beforeEach(() => {
	_resetQuietWindowTasksForTests();
	_resetBuiltinQuietWindowRegistrationForTests();
	_resetCascadeTierReconcileRegistrationForTests();
});

describe("#6662 a late quiet window after session_shutdown", () => {
	it("creates no LSP service", async () => {
		let markEntered!: () => void;
		let release!: () => void;
		const entered = new Promise<void>((resolve) => {
			markEntered = resolve;
		});
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		registerQuietWindowTask("test_6662_hold", async () => {
			markEntered();
			await hold;
		});

		const session = await startPiSession({
			root: fixture.root,
			cwd: path.join(fixture.root, "shutdown"),
			responses: [fauxAssistantMessage(fauxText("ok"))],
			inlineFactory: async () => (await import("../index.js")).default,
		});
		expect(session.errors).toEqual([]);
		let markDone!: () => void;
		const done = new Promise<void>((resolve) => {
			markDone = resolve;
		});
		registerQuietWindowTask("test_6662_done", () => {
			markDone();
		});
		const { resetLSPService } = await import("../clients/lsp/capabilities.js");
		const { peekOwnedLspService } =
			await import("../clients/lsp/service-singleton.js");
		resetLSPService({ reason: "idle" });
		expect(peekOwnedLspService()).toBeUndefined();

		await session.prompt("hi");
		await entered;
		await session.dispose();
		release();
		await done;

		expect(peekOwnedLspService()).toBeUndefined();
	}, 60_000);

	it("plain status and open-doc readers do not create an LSP service", async () => {
		const session = await startPiSession({
			root: fixture.root,
			cwd: path.join(fixture.root, "plain-readers"),
			responses: [],
			inlineFactory: async () => (await import("../index.js")).default,
		});
		expect(session.errors).toEqual([]);
		const { resetLSPService } = await import("../clients/lsp/capabilities.js");
		const { peekOwnedLspService } =
			await import("../clients/lsp/service-singleton.js");
		const { lspStatus } = await import("../clients/lens-engine.js");
		const { collectTrackedPaths } =
			await import("../clients/observed-mutation-sources.js");
		resetLSPService({ reason: "idle" });
		expect(peekOwnedLspService()).toBeUndefined();

		expect(lspStatus()).toEqual({
			aliveClients: 0,
			servers: [],
			brokenServers: [],
		});
		expect(collectTrackedPaths({ cwd: session.cwd, limit: 10 })).toEqual([]);
		expect(peekOwnedLspService()).toBeUndefined();
	}, 60_000);
});
