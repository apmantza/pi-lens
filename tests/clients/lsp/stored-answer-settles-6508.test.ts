/**
 * #6508: a touch that sends nothing waited its whole budget for a new publish,
 * although the server had already answered for the same text. Real
 * `LSPService.touchFile` and real `createLSPClient`; only the server process is
 * a double, an in-process JSON-RPC peer over two pipes. The clock is faked, so
 * "settles" means "with no more time than the test advanced".
 */

import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	createMessageConnection,
	StreamMessageReader,
	StreamMessageWriter,
} from "vscode-jsonrpc/node";

vi.hoisted(() => {
	process.env.PI_LENS_LSP_TOUCH_DEBOUNCE_MS = "60000";
});

import { createLSPClient } from "../../../clients/lsp/client.js";
import {
	_setServersForFileForTests,
	resetLSPConfigStateForTests,
} from "../../../clients/lsp/config.js";
import { LSPService } from "../../../clients/lsp/index.js";
import type { LSPServerInfo } from "../../../clients/lsp/server.js";
import { noteWorkspaceFileCreated } from "../../../clients/lsp/workspace-diagnostics-session.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { setupTestEnvironment } from "../test-utils.js";

/** What the touch asks for; the stub server has no strategy row (1500 ms). */
const BUDGET_MS = 1500;
const CLEAN = "a: 1\n";
const FINDING = {
	range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
	severity: 1 as const,
	message: "late finding",
};

let env: ReturnType<typeof setupTestEnvironment>;
let service: LSPService;
const peers: Array<() => void> = [];

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
	env = setupTestEnvironment("pi-lens-6508-");
	service = new LSPService(undefined, env.tmpDir);
});

afterEach(async () => {
	vi.useRealTimers();
	await service.shutdown().catch(() => {});
	for (const close of peers.splice(0)) close();
	resetLSPConfigStateForTests();
	env.cleanup();
});

afterAll(() => {
	delete process.env.PI_LENS_LSP_TOUCH_DEBOUNCE_MS;
});

async function arm(traits: { resendRecheck?: "rechecks" } = {}) {
	const root = env.tmpDir;
	const server = {
		id: "stub-6508",
		name: "stub",
		extensions: [".stub"],
		root: async () => root,
		spawn: async () => undefined,
		...traits,
	} as unknown as LSPServerInfo;
	_setServersForFileForTests(() => [server]);
	const file = path.join(root, "a.stub");
	const other = path.join(root, "b.stub");
	const toServer = new PassThrough();
	const toClient = new PassThrough();
	const peer = createMessageConnection(
		new StreamMessageReader(toServer),
		new StreamMessageWriter(toClient),
	);
	const received: string[] = [];
	const note = (method: string) =>
		peer.onNotification(method, (params: any) => {
			received.push(
				`${method.split("/")[1]} ${path.basename(params.textDocument?.uri ?? params.changes[0].uri)}`,
			);
		});
	for (const method of [
		"textDocument/didOpen",
		"textDocument/didChange",
		"textDocument/didSave",
		"workspace/didChangeWatchedFiles",
	])
		note(method);
	peer.onRequest("initialize", () => ({
		capabilities: {
			textDocumentSync: { openClose: true, change: 1, save: {} },
		},
	}));
	peer.onRequest("shutdown", () => null);
	const child = Object.assign(new EventEmitter(), {
		killed: false,
		exitCode: null as number | null,
		kill: () => true,
	});
	peer.onNotification("exit", () => {
		child.exitCode = 0;
		child.emit("exit", 0, null);
	});
	peer.listen();
	peers.push(() => peer.dispose());
	const client = await createLSPClient({
		serverId: server.id,
		root,
		process: {
			process: child,
			stdin: toServer,
			stdout: toClient,
			stderr: new PassThrough(),
			pid: 0,
		} as never,
	});
	(
		service as unknown as { state: { clients: Map<string, unknown> } }
	).state.clients.set(`${server.id}:${normalizeMapKey(root)}`, client);

	/** The client has read everything the server wrote before this. */
	const drained = () =>
		peer.sendRequest("workspace/configuration", { items: [] });
	/** One publish for the last text sent, held in its quiet window. */
	const publishUnsettled = async (
		diagnostics: unknown[],
		version: number | undefined,
	) => {
		await peer.sendNotification("textDocument/publishDiagnostics", {
			uri: pathToFileURL(file).href,
			diagnostics,
			...(version !== undefined && { version }),
		});
		await drained();
	};
	return {
		file,
		other,
		client,
		received,
		drained,
		publishUnsettled,
		async publish(diagnostics: unknown[], version?: number) {
			await publishUnsettled(diagnostics, version);
			await vi.advanceTimersByTimeAsync(200);
		},
		/** What the post-write sync does: send, never wait. */
		async sync(target: string, text: string, saved = true) {
			fs.writeFileSync(target, text);
			await service.touchFile(target, text, {
				diagnostics: "none",
				clientScope: "primary",
				saved,
			});
		},
		/** A judged touch; `settled` is read after the test moves the clock. */
		ask(text = CLEAN) {
			const state = {
				settled: false,
				result: service.touchFile(file, text, {
					diagnostics: "document",
					collectDiagnostics: true,
					clientScope: "primary",
					saved: true,
				}),
			};
			void state.result.then(() => {
				state.settled = true;
			});
			return state;
		},
	};
}

/** File work and messages on their way: not a timer. */
const REAL_WORK = /^(FSReq|Immediate)/;
/** Move the clock to the next timer whenever no real work is left to do. */
async function runClock(until: () => boolean) {
	while (!until()) {
		await new Promise((resolve) => setImmediate(resolve));
		const working = process
			.getActiveResourcesInfo()
			.some((name) => REAL_WORK.test(name));
		if (working || until()) continue;
		if (vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
		else vi.advanceTimersByTime(1);
	}
}

/** Let `ms` of the faked clock pass. */
async function advance(ms: number) {
	let over = false;
	setTimeout(() => {
		over = true;
	}, ms);
	await runClock(() => over);
}

/** The touch ends after `ms` of the faked clock, not earlier and not later. */
async function expectSettlesAfter(
	touch: { settled: boolean; result: Promise<unknown> },
	ms: number,
) {
	const askedAt = Date.now();
	await runClock(() => touch.settled);
	expect(Date.now() - askedAt).toBe(ms);
	return touch.result as ReturnType<LSPService["touchFile"]>;
}

describe("#6508 a stored answer ends a wait that sent nothing", () => {
	// Recurrence #6508 point 1: the runner's touch after the post-write sync
	// started a fresh 1500 ms although the server answered before it.
	it.each([
		["with a version", 1],
		["without a version", undefined],
	])("counts the runner's wait from the send, %s", async (_name, version) => {
		const server = await arm();
		// The first open is followed by a watched-file notice of its own.
		await server.sync(server.file, "a: 0\n");
		await server.publish([], version && 0);
		await advance(5000);
		await server.sync(server.file, CLEAN);
		await server.publish([], version);
		await advance(700);

		const result = await expectSettlesAfter(server.ask(), BUDGET_MS - 900);
		expect(result?.confirmation).toBe("confirmed");
	});

	// Recurrence #6508 point 2: a repeat ask of an unchanged clean file took the
	// caller's whole budget again, 8030 ms on typescript.
	it("answers a repeat ask at once after the budget has passed", async () => {
		const server = await arm();
		await server.sync(server.file, CLEAN);
		await server.publish([], 0);
		await advance(BUDGET_MS);

		const touch = server.ask();
		await expectSettlesAfter(touch, 0);
		expect(await touch.result).toMatchObject({
			confirmation: "confirmed",
			diags: [],
		});
		expect(server.received.filter((m) => /didOpen|didChange /.test(m))).toEqual(
			["didOpen a.stub"],
		);
	});

	// Recurrence: gopls 0.23 and clangd publish an empty set about 50 ms after
	// the send and the findings for the same version 250 to 1000 ms later, so
	// settling on the first empty set alone reads a file with a finding clean.
	it("still reports a second publish for the same version", async () => {
		const server = await arm();
		await server.sync(server.file, CLEAN);
		await server.publish([], 0);
		await advance(100);

		const touch = server.ask();
		await advance(600);
		expect(touch.settled).toBe(false);
		await server.publish([FINDING], 0);
		await runClock(() => touch.settled);
		expect((await touch.result)?.diags.map((d) => d.message)).toEqual([
			"late finding",
		]);
	});

	// Recurrence: an answer older than a dependency's change is not an answer
	// about the file as it is now.
	it("waits again after another file is sent", async () => {
		const server = await arm();
		await server.sync(server.other, "b: 1\n", false);
		// Its first open announces it, which would make the ask re-send.
		await advance(1000);
		await server.sync(server.file, CLEAN);
		await server.publish([], 0);
		await advance(5000);
		await server.sync(server.other, "b: 2\n", false);
		await advance(500);

		await expectSettlesAfter(server.ask(), BUDGET_MS - 500);
		expect(server.received).not.toContain("didChange a.stub");
	});

	// Recurrence: as above, for a file changed outside the editor.
	it("waits again after a watched file changed", async () => {
		const server = await arm();
		await server.sync(server.file, CLEAN);
		await server.publish([], 0);
		await advance(5000);
		server.client.notify.watchedFileChange(server.other, 2);
		server.client.notify.flushWatched?.();
		await server.drained();
		expect(server.received).toContain("didChangeWatchedFiles b.stub");
		await advance(500);

		await expectSettlesAfter(server.ask(), BUDGET_MS - 500);
	});

	// Recurrence: a server that stops reading holds the write (#743), so the
	// change is neither queued nor delivered, or is delivered long after it left.
	it.each([
		["is still being written", false],
		["took seconds to write", true],
	])("waits in full when a watched change %s", async (_name, landed) => {
		const server = await arm();
		await server.sync(server.file, CLEAN);
		await server.publish([], 0);
		await advance(5000);
		let release = () => {};
		vi.spyOn(server.client.connection, "sendNotification").mockReturnValueOnce(
			new Promise<void>((resolve) => {
				release = resolve;
			}),
		);
		server.client.notify.watchedFileChange(server.other, 2);
		server.client.notify.flushWatched?.();
		if (landed) {
			await advance(5000);
			release();
			await advance(0);
		}

		await expectSettlesAfter(server.ask(), BUDGET_MS);
		release();
	});

	// Recurrence: as above, for another file's text the server has not read.
	it("waits in full while another file's send is stuck", async () => {
		const server = await arm();
		await server.sync(server.other, "b: 1\n", false);
		// Its first open announces it, which would make the ask re-send.
		await advance(1000);
		await server.sync(server.file, CLEAN);
		await server.publish([], 0);
		await advance(5000);
		let release = () => {};
		vi.spyOn(server.client.connection, "sendNotification").mockReturnValueOnce(
			new Promise<void>((resolve) => {
				release = resolve;
			}),
		);
		void server.client.notify.change(server.other, "b: 2\n");
		await advance(5000);

		await expectSettlesAfter(server.ask(), BUDGET_MS);
		expect(server.received).not.toContain("didChange a.stub");
		release();
	});

	// Recurrence: the change is known but still in its batching window, so the
	// server has not been told and cannot have answered.
	it("waits in full while a watched change is not sent yet", async () => {
		const server = await arm();
		await server.sync(server.file, CLEAN);
		await server.publish([], 0);
		await advance(5000);
		server.client.notify.watchedFileChange(server.other, 2);

		await expectSettlesAfter(server.ask(), BUDGET_MS);
	});

	// Recurrence: a skipped touch still owes its save (#3405), which some
	// servers check on; the answer from before it is not the save's answer.
	it("waits in full for the save it still owes", async () => {
		const server = await arm();
		await server.sync(server.file, CLEAN, false);
		await server.publish([], 0);
		await advance(5000);

		const touch = server.ask();
		await expectSettlesAfter(touch, BUDGET_MS);
		expect(server.received.filter((m) => m.startsWith("didSave"))).toEqual([
			"didSave a.stub",
		]);
	});

	// Recurrence: a finding already received but still in its quiet window was
	// about to replace the stored clean answer.
	it("lets a received finding land before it settles", async () => {
		const server = await arm();
		await server.sync(server.file, CLEAN);
		await server.publish([], 0);
		await advance(5000);
		await server.publishUnsettled([FINDING], 0);

		const touch = server.ask();
		await runClock(() => touch.settled);
		expect((await touch.result)?.diags.map((d) => d.message)).toEqual([
			"late finding",
		]);
	});

	// Recurrence: silence is not an answer (#1493).
	it("waits in full when nothing is stored", async () => {
		const server = await arm();
		await server.sync(server.file, CLEAN);
		await advance(5000);

		const result = await expectSettlesAfter(server.ask(), BUDGET_MS);
		expect(result?.confirmation).not.toBe("confirmed");
	});
});

describe("#6508 two writers with the same text send it once", () => {
	const sends = (received: string[], method = "did(Open|Change|Save)") =>
		received.filter((m) => new RegExp("^" + method + " a").test(m));
	const NEXT = "a: 2 // longer\n";

	/**
	 * A touch that chose to send `NEXT` and is held there while `rival` runs, as
	 * two writers a millisecond apart interleave. Returns the released touch.
	 */
	async function touchOvertakenBy(
		server: Awaited<ReturnType<typeof arm>>,
		rival: () => Promise<unknown>,
	) {
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let held = false;
		const open = server.client.notify.open.bind(server.client.notify);
		vi.spyOn(server.client.notify, "open").mockImplementation(
			async (...args) => {
				if (!held) {
					held = true;
					await gate;
				}
				return open(...args);
			},
		);
		server.received.length = 0;
		fs.writeFileSync(server.file, NEXT);
		const touch = server.ask(NEXT);
		await runClock(() => held);
		expect(held).toBe(true);
		await rival();
		release();
		await advance(0);
		await server.drained();
		return touch;
	}

	async function openedClean() {
		const server = await arm();
		await server.sync(server.file, CLEAN);
		await server.publish([], 0);
		await advance(5000);
		return server;
	}

	// Recurrence #6508 point 3: the drift sweep and the touch each sent the same
	// new text within 1 ms. CUE answers the first version only, so the touch
	// waited for a second answer that never came.
	it("sends one didChange for a drift sweep racing a touch", async () => {
		const server = await openedClean();
		const touch = await touchOvertakenBy(server, () =>
			service.sweepDocumentDrift({ force: true }),
		);
		expect(sends(server.received)).toEqual([
			"didChange a.stub",
			"didSave a.stub",
		]);

		await server.publish([], 1);
		await runClock(() => touch.settled);
		expect((await touch.result)?.confirmation).toBe("confirmed");
	});

	// Recurrence #3405: a send dropped for a rival's took its save with it.
	it("still sends the save the rival did not", async () => {
		const server = await openedClean();
		await touchOvertakenBy(server, () => server.sync(server.file, NEXT, false));
		expect(sends(server.received)).toEqual([
			"didChange a.stub",
			"didSave a.stub",
		]);
	});

	// Recurrence: bytes the rival replaced are not on the server.
	it("sends its text when the rival sent other text", async () => {
		const server = await openedClean();
		await touchOvertakenBy(server, () =>
			server.sync(server.file, "a: 3\n", false),
		);
		expect(sends(server.received, "didChange")).toHaveLength(2);
	});

	// Recurrence #4320: a module created after the rival's send can resolve an
	// import that failed, and only a new send makes the server look again.
	it("sends again when a file was created after the rival's send", async () => {
		const server = await openedClean();
		await touchOvertakenBy(server, async () => {
			await server.sync(server.file, NEXT);
			noteWorkspaceFileCreated("stub-6508", env.tmpDir, [server.other]);
		});
		expect(sends(server.received, "didChange")).toHaveLength(2);
	});

	// Recurrence: an explicit recheck of unchanged text (`resendUnchanged`)
	// exists to make the server look again; the send it repeats is older.
	it("sends unchanged text again when a recheck asks for it", async () => {
		const server = await arm({ resendRecheck: "rechecks" });
		await server.sync(server.file, CLEAN);
		await advance(5000);
		server.received.length = 0;
		const touch = service.touchFile(server.file, CLEAN, {
			diagnostics: "document",
			clientScope: "primary",
			resendUnchanged: true,
		});
		await advance(0);
		await advance(BUDGET_MS);
		await touch;
		await server.drained();
		expect(sends(server.received)).toEqual(["didChange a.stub"]);
	});
});
