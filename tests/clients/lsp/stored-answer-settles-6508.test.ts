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

import { resyncDocumentOnPastEof } from "../../../clients/diagnostic-line-freshness.js";
import { answerRulesFor } from "../../../clients/lsp/answer-rules.js";
import { createLSPClient } from "../../../clients/lsp/client.js";
import {
	_setServersForFileForTests,
	resetLSPConfigStateForTests,
} from "../../../clients/lsp/config.js";
import {
	getLSPService,
	LSPService,
	resetLSPService,
} from "../../../clients/lsp/index.js";
import type { LSPServerInfo } from "../../../clients/lsp/server.js";
import { serverWaitLeftMs } from "../../../clients/lsp/wait-policy/server-wait.js";
import { GroovyServer } from "../../../clients/lsp/servers/jvm.js";
import { MarksmanServer } from "../../../clients/lsp/servers/simple.js";
import {
	MAX_FILE_CREATIONS,
	noteWorkspaceDependenciesChanged,
	noteWorkspaceFileCreated,
	noteWorkspaceFilesChangedOnDisk,
	resetWorkspaceDiagnosticsCacheSession,
	watchedEventSentAt,
} from "../../../clients/lsp/workspace-diagnostics-session.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { createLspDiagnosticsTool } from "../../../tools/lsp-diagnostics.js";
import { setupTestEnvironment } from "../test-utils.js";

/** What the touch asks for; the stub server has no strategy row (1500 ms). */
const BUDGET_MS = 1500;
const CLEAN = "a: 1\n";
const FINDING = {
	range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
	severity: 1 as const,
	message: "late finding",
};

/** The production Groovy row's declaration (#6524). */
const CLEARS_UNSENT = { deviations: GroovyServer.deviations };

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
	vi.unstubAllEnvs();
	await service.shutdown().catch(() => {});
	for (const close of peers.splice(0)) close();
	resetLSPConfigStateForTests();
	resetWorkspaceDiagnosticsCacheSession();
	env.cleanup();
});

afterAll(() => {
	delete process.env.PI_LENS_LSP_TOUCH_DEBOUNCE_MS;
});

async function arm(
	traits: Pick<LSPServerInfo, "resendRecheck" | "deviations"> &
		Partial<Pick<LSPServerInfo, "role" | "id">> = {},
	root = env.tmpDir,
	takesSaves = true,
) {
	const server = {
		id: "stub-6508",
		name: "stub",
		extensions: [".stub"],
		root: async (filePath: string) => path.dirname(filePath),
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
				`${method.split("/")[1]} ${path.basename(params.textDocument?.uri ?? params.changes[0].uri)}${params.forceRebuild && params.wantDiagnostics ? " forced" : ""}`,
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
			textDocumentSync: {
				openClose: true,
				change: 1,
				...(takesSaves && { save: {} }),
			},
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
		...(traits.deviations && { deviations: traits.deviations }),
		resendRecheck: traits.resendRecheck,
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
		root,
		file,
		other,
		client,
		toServer,
		received,
		/** The server asks to be told of changed `.stub` files. */
		async watchStubs() {
			await peer.sendRequest("client/registerCapability", {
				registrations: [
					{
						id: "w",
						method: "workspace/didChangeWatchedFiles",
						registerOptions: { watchers: [{ globPattern: "**/*.stub" }] },
					},
				],
			});
		},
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

/** Work that ends only with the test. */
const unfinished = () =>
	new Promise<never>((resolve) => {
		peers.push(resolve as () => void);
	});

/** File work and messages on their way: not a timer. */
const REAL_WORK = /^(FSReq|CloseReq|Immediate)/;
/** Move the clock a millisecond whenever no real work is left to do. */
async function runClock(until: () => boolean) {
	while (!until()) {
		await new Promise((resolve) => setImmediate(resolve));
		const working = process
			.getActiveResourcesInfo()
			.some((name) => REAL_WORK.test(name));
		if (!working && !until()) await vi.advanceTimersByTimeAsync(1);
	}
}

/** Let `ms` of the faked clock pass. */
async function advance(ms: number) {
	const end = Date.now() + ms;
	await runClock(() => Date.now() >= end);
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

/** A server whose row marks its first publish complete, with a 1500 ms wait. */
const MARKED = { id: "terraform" };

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
		// No timer: a step of the clock is a disk read `runClock` did not see.
		const soon = Date.now() + 10;
		await runClock(() => touch.settled || Date.now() >= soon);
		expect(touch.settled).toBe(true);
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

	/** What `lsp_diagnostics` asks: a caller's limit far past the server's 1500. */
	const toolAsk = (server: Awaited<ReturnType<typeof arm>>) => {
		const state = {
			settled: false,
			result: service.touchFile(server.file, CLEAN, {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: "primary",
				saved: true,
				maxClientWaitMs: 8000,
				explicitQuery: true,
			}),
		};
		void state.result.then(() => {
			state.settled = true;
		});
		return state;
	};

	// Recurrence #6175: a check just after an edit took the caller's 8000 ms
	// from the send, although the server had answered and publishes no later
	// than its own wait.
	it("counts a caller's long wait from the send by the server's own time", async () => {
		const server = await arm(MARKED);
		await server.sync(server.file, CLEAN);
		await server.publish([], 0);

		// The first open's own watched-file notice leaves 100 ms after it, so the
		// last send is 100 ms old here.
		const result = await expectSettlesAfter(toolAsk(server), BUDGET_MS - 100);
		expect(result?.confirmation).toBe("confirmed");
	});

	// Recurrence #6175: gopls and clangd publish the findings after an empty
	// set; the shorter wait must still take the ones inside the server's time.
	it("reports a finding published inside the server's own time", async () => {
		const server = await arm(MARKED);
		await server.sync(server.file, CLEAN);
		await server.publish([], 0);

		const touch = toolAsk(server);
		await advance(600);
		expect(touch.settled).toBe(false);
		await server.publish([FINDING], 0);
		await runClock(() => touch.settled);
		expect((await touch.result)?.diags.map((d) => d.message)).toEqual([
			"late finding",
		]);
	});

	// Recurrence #6175: the cost of the shorter wait. A finding later than the
	// server's own time misses that answer and must stand for the next ask.
	it("shows a finding published past the server's own time on the next ask", async () => {
		const server = await arm(MARKED);
		await server.sync(server.file, CLEAN);
		await server.publish([], 0);

		const first = await expectSettlesAfter(toolAsk(server), BUDGET_MS - 100);
		expect(first?.diags).toEqual([]);
		await server.publish([FINDING], 0);
		const next = toolAsk(server);
		await runClock(() => next.settled);
		expect((await next.result)?.diags.map((d) => d.message)).toEqual([
			"late finding",
		]);
	});

	/** The runner-less wait, with the tool's look at the held documents. */
	const clientWait = (
		server: Awaited<ReturnType<typeof arm>>,
		timeoutMs: number,
	) => {
		const state = {
			settled: false,
			result: server.client.waitForDiagnostics(server.file, timeoutMs, {
				syncHeldDocuments: async () => true,
			}),
		};
		void state.result.then(() => {
			state.settled = true;
		});
		return state;
	};

	// Recurrence #6837 review F1: gopls and clangd publish an empty set and the
	// findings later, so a server whose first publish is not known complete
	// keeps the caller's limit. `typescript` is the loading case of F3; the bare
	// stub has no row.
	it.each([
		["a server without a row", {}],
		["an unmarked server with a row", { id: "typescript" }],
	])(
		"reports a finding published after its own time, for %s",
		async (_name, traits) => {
			vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "1000");
			const server = await arm(traits);
			await server.sync(server.file, CLEAN);
			await server.publish([], 0);

			const touch = clientWait(server, 8000);
			await advance(3000);
			expect(touch.settled).toBe(false);
			await server.publish([FINDING], 0);
			await runClock(() => touch.settled);
			expect(server.client.getDiagnostics(server.file)).toHaveLength(1);
		},
	);

	// Recurrence #6175: the marks measured for terraform-ls and dart (one
	// publish per edit) give them the short wait.
	it.each(["terraform", "dart"])("settles %s at its own time", async (id) => {
		const server = await arm({ id });
		await server.sync(server.file, CLEAN);
		await server.publish([], 0);

		await expectSettlesAfter(clientWait(server, 8000), BUDGET_MS - 100);
	});

	// Recurrence #6175: a write that has not landed (`Infinity`) is not a send
	// to count from, for a marked server either.
	it.each(["terraform", "typescript"])(
		"leaves %s the whole limit while a write has not landed",
		(serverId) => {
			expect(serverWaitLeftMs({ serverId }, Infinity, 8000)).toBe(8000);
		},
	);

	// Recurrence #6175: the server's time may never lengthen a shorter caller.
	it("keeps a caller's limit shorter than the server's own time", async () => {
		const server = await arm(MARKED);
		await server.sync(server.file, CLEAN);
		await server.publish([], 0);
		await advance(700);

		await expectSettlesAfter(clientWait(server, 500), 0);
	});

	// Recurrence #6175: silence is no answer, so no server time applies.
	it("waits the caller's limit for a file without an answer", async () => {
		const server = await arm(MARKED);
		await server.sync(server.file, CLEAN);
		await advance(700);

		await expectSettlesAfter(clientWait(server, 8000), 8000);
	});

	// Recurrence #6175: a user who raised the wait override for a slow server
	// keeps that wait.
	it("takes the user's wait override as the server's own time", async () => {
		vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "4000");
		const server = await arm(MARKED);
		await server.sync(server.file, CLEAN);
		await server.publish([], 0);

		await expectSettlesAfter(clientWait(server, 8000), 4000 - 100);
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
		await advance(5000);
		if (landed) {
			release();
			await server.drained();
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
		void server.client.notify.open(server.other, "b: 2\n", "typescript");
		await advance(5000);

		await expectSettlesAfter(server.ask(), BUDGET_MS);
		expect(server.received).not.toContain("didChange a.stub");
		release();
	});

	// Recurrence: as above, for a file whose first open is still reading the
	// disk, so no write has begun.
	it("waits in full while another file's open is queued", async () => {
		const server = await arm();
		await server.sync(server.file, CLEAN);
		await server.publish([], 0);
		await advance(5000);
		fs.writeFileSync(server.other, "b: 1\n");

		void server.client.notify.open(server.other, "b: 1\n", "stub");
		const state = { settled: false, result: Promise.resolve<unknown>(null) };
		state.result = server.client
			.waitForDiagnostics(server.file, BUDGET_MS, {
				syncHeldDocuments: async () => true,
			})
			.then(() => {
				state.settled = true;
			});
		await expectSettlesAfter(state, BUDGET_MS);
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

	describe("when another program changes a file the server holds", () => {
		/** `a.stub` clean and settled, `files` held, no send for a while. */
		async function settledWith(files: string[]) {
			const server = await arm();
			for (const file of files) await server.sync(file, "b: 1\n", false);
			// Their first opens announce them, which would make the ask re-send.
			await advance(1000);
			await server.sync(server.file, CLEAN);
			await server.publish([], 0);
			await advance(20_000);
			server.received.length = 0;
			return server;
		}
		const held = (n: number) =>
			Array.from({ length: n }, (_, i) =>
				path.join(env.tmpDir, `held-${String(i).padStart(3, "0")}.stub`),
			);

		// Recurrence (#6554 review F1): gopls and clangd read clean in 6 to 15 ms
		// after a rewrite of a dependency, because the ask settled before the
		// drift pass had told the server.
		it("reports the finding the change causes", async () => {
			const server = await settledWith(held(1));
			fs.writeFileSync(held(1)[0]!, "b: 22\n");

			const touch = server.ask();
			await runClock(
				() =>
					touch.settled || server.received.includes("didChange held-000.stub"),
			);
			await advance(300);
			expect(touch.settled).toBe(false);
			await server.publish([FINDING], 0);
			await runClock(() => touch.settled);
			expect((await touch.result)?.diags.map((d) => d.message)).toEqual([
				"late finding",
			]);
		});

		// Recurrence: one ordinary pass reads 64 files, sends 4 of them, and runs
		// at most every 10 s, so a change outside those bounds read as clean.
		it("looks past the bounds of an ordinary drift pass", async () => {
			const files = held(70);
			const server = await settledWith(files);
			const changed = files.slice(-6);
			for (const file of changed) fs.writeFileSync(file, "b: 22\n");
			await service.sweepDocumentDrift();
			expect(server.received).toEqual([]);

			await expectSettlesAfter(server.ask(), BUDGET_MS);
			expect(
				server.received.filter((m) => m.startsWith("didChange ")),
			).toHaveLength(6);
		});

		// Recurrence: a change the server could not be told of is not proof that
		// the old answer stands.
		it("waits in full when the changed file cannot be sent", async () => {
			const server = await settledWith(held(1));
			// Past the size limit for a server's document.
			fs.writeFileSync(held(1)[0]!, "x".repeat(20_000_000));

			await expectSettlesAfter(server.ask(), BUDGET_MS);
			expect(server.received).toEqual([]);
		});

		// Recurrence: a look that hangs must not hold the ask past its budget.
		it.each([
			["does not finish", () => unfinished()],
			["fails", () => Promise.reject(new Error("EMFILE"))],
		])("ends at the budget when the look %s", async (_name, look) => {
			const server = await settledWith([]);
			vi.spyOn(service, "sweepDocumentDrift").mockImplementation(look);
			await expectSettlesAfter(server.ask(), BUDGET_MS);
		});
	});

	// Recurrence (#6554 review F3): the end of the wait was fixed when it began,
	// so a dependency sent during it had no time to change the answer.
	it("starts the budget again for a file sent during the wait", async () => {
		const server = await arm();
		await server.sync(server.other, "b: 1\n", false);
		await advance(1000);
		await server.sync(server.file, CLEAN);
		await server.publish([], 0);
		await advance(1000);

		const touch = server.ask();
		await advance(100);
		expect(touch.settled).toBe(false);
		await server.sync(server.other, "b: 2\n", false);
		await expectSettlesAfter(touch, BUDGET_MS - 100);
	});

	// Recurrence: a write that never lands has no time to count from. A timer of
	// unlimited length fires after 1 ms, so the wait would spin until its end.
	it("ends at its budget, without spinning, when a send gets stuck", async () => {
		const server = await arm();
		await server.sync(server.file, CLEAN);
		await server.publish([], 0);
		await advance(1000);
		const touch = server.ask();
		await advance(100);
		vi.spyOn(server.client.connection, "sendNotification").mockReturnValueOnce(
			unfinished(),
		);
		server.client.notify.watchedFileChange(server.other, 2);
		server.client.notify.flushWatched?.();
		const timers = vi.spyOn(globalThis, "setTimeout");

		await expectSettlesAfter(touch, BUDGET_MS - 100);
		expect(timers.mock.calls.length).toBeLessThan(20);
		timers.mockRestore();
	});

	// Recurrence (#5895): a wait that ended left its timer behind, armed for the
	// rest of the budget.
	it.each([
		["after the look", true],
		["before the look", false],
	])("leaves no timer when a finding ends it %s", async (_name, looked) => {
		const server = await arm();
		await server.sync(server.file, CLEAN);
		await server.publish([], 0);
		await advance(500);
		let finishLook = () => {};
		if (!looked)
			vi.spyOn(service, "sweepDocumentDrift").mockReturnValue(
				new Promise((resolve) => {
					finishLook = () => resolve({ failed: 0 } as never);
				}),
			);
		const before = vi.getTimerCount();
		const touch = server.ask();
		await advance(100);
		await server.publish([FINDING], 0);
		await runClock(() => touch.settled);
		finishLook();
		await server.drained();
		expect(vi.getTimerCount()).toBe(before);
	});

	// Recurrence (#6554 review F2): a clock set back by a minute made the rest of
	// the budget a minute longer.
	it("waits no longer than its budget when the clock steps back", async () => {
		const server = await arm();
		await server.sync(server.file, CLEAN);
		await server.publish([], 0);
		vi.setSystemTime(Date.now() - 60_000);

		await expectSettlesAfter(server.ask(), BUDGET_MS);
	});

	// Recurrence #6524: a clear for a file nobody sent says nothing about it, so
	// the clean answer stored before it is unproven too.
	it("waits in full after a clear that no send explains", async () => {
		const server = await arm(CLEARS_UNSENT);
		await server.sync(server.file, CLEAN);
		await server.publish([]);
		await advance(1000);
		const touch = server.ask();
		await advance(100);
		await server.publish([]);
		await expectSettlesAfter(touch, BUDGET_MS - 300);
	});

	// Recurrence: silence is not an answer (#1493).
	it("waits in full when nothing is stored", async () => {
		const server = await arm();
		await server.sync(server.file, CLEAN);
		await advance(5000);

		const look = vi.spyOn(service, "sweepDocumentDrift");
		const result = await expectSettlesAfter(server.ask(), BUDGET_MS);
		expect(result?.confirmation).not.toBe("confirmed");
		// With nothing to shorten, the ask does not pay for a full look.
		expect(look).not.toHaveBeenCalledWith({ force: true, full: true });
	});
});

const sends = (received: string[], method = "did(Open|Change|Save)") =>
	received.filter((m) => new RegExp("^" + method + " a").test(m));

describe("#6508 two writers with the same text send it once", () => {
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
		await advance(1);
		await server.drained();
		return touch;
	}

	async function openedClean(traits: Parameters<typeof arm>[0] = {}) {
		const server = await arm(traits);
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

	// Recurrence #6574: a second send clears the rival's clean answer, and a
	// server that is silent on the same text gives no other. Before that answer
	// nothing is known, so the text goes again (#6576 round 2).
	it.each([
		["answered clean", true, 1],
		["not answered yet", false, 2],
	])(
		"decides on the rival's send to a silent server: %s",
		async (_name, answered, count) => {
			const server = await openedClean({ resendRecheck: "silent" });
			await server.watchStubs();
			await touchOvertakenBy(server, async () => {
				await server.sync(server.file, NEXT);
				if (answered) await server.publish([], 1);
				server.client.notify.watchedFileChange(server.other, 1);
				server.client.notify.flushWatched?.();
				await server.drained();
			});
			expect(server.received).toContain("didChangeWatchedFiles b.stub");
			expect(sends(server.received, "didChange")).toHaveLength(count);
		},
	);

	// Recurrence #6524: groovy clears a file nobody sent; a clear after the
	// rival's send leaves the file owed a send of its own.
	it("sends again when an unexplained clear followed the rival's send", async () => {
		const server = await openedClean(CLEARS_UNSENT);
		await touchOvertakenBy(server, async () => {
			await server.sync(server.file, NEXT);
			await server.publish([FINDING]);
			await server.publish([]);
		});
		expect(sends(server.received, "didChange")).toHaveLength(2);
	});

	// Recurrence: a touch that did not send these bytes before sends them for an
	// answer of its own; an older send of theirs brings none.
	it("sends text another path had opened earlier", async () => {
		// Never touched: a touch of this file would have marked it (#6582).
		const server = await arm();
		fs.writeFileSync(server.file, NEXT);
		await service.openFile(server.file, NEXT);
		await advance(5000);
		server.received.length = 0;
		await expectSettlesAfter(server.ask(NEXT), BUDGET_MS);
		await server.drained();
		expect(sends(server.received, "didChange")).toHaveLength(1);
	});

	// Recurrence: an explicit recheck of unchanged text (`resendUnchanged`)
	// exists to make the server look again; the send it repeats is older.
	it("sends unchanged text again when a recheck asks for it", async () => {
		const server = await arm({ resendRecheck: "rechecks" });
		await server.sync(server.file, CLEAN);
		await server.drained();
		server.received.length = 0;
		const touch = service.touchFile(server.file, CLEAN, {
			diagnostics: "document",
			clientScope: "primary",
			resendUnchanged: true,
		});
		await advance(BUDGET_MS);
		await touch;
		await server.drained();
		expect(sends(server.received)).toEqual(["didChange a.stub"]);
	});
});

describe("#6574 a closed file changes under a clean file", () => {
	/** `a.stub` answered with `stored`, beside a closed `b.stub`. */
	async function openedBeside(
		resendRecheck: LSPServerInfo["resendRecheck"],
		stored: unknown[] | null = [],
		root?: string,
		watches = true,
	) {
		const server = await arm({ resendRecheck }, root);
		if (watches) await server.watchStubs();
		/** The look that finds what another program did to closed files. */
		const look = () =>
			service.syncClosedFiles(
				normalizeMapKey(server.root),
				["b.stub", "c.stub"].flatMap((name) => {
					const filePath = path.join(server.root, name);
					const stat = fs.statSync(filePath, { throwIfNoEntry: false });
					if (!stat) return [];
					const { size, mtimeMs } = stat;
					return [{ filePath, key: normalizeMapKey(filePath), size, mtimeMs }];
				}),
				service.closedFileWatchers(),
			);
		fs.writeFileSync(server.other, "b: 1\n");
		await look();
		await advance(1000);
		await server.sync(server.file, CLEAN);
		if (stored) await server.publish(stored, 0);
		await advance(5000);
		server.received.length = 0;
		return { ...server, look };
	}

	/** `a.stub` confirmed clean, then another program rewrites `b.stub`. */
	async function closedFileChanged(
		resendRecheck: LSPServerInfo["resendRecheck"],
		stored: unknown[] | null = [],
	) {
		const server = await openedBeside(resendRecheck, stored);
		fs.writeFileSync(server.other, "b: 22\n");
		expect(await server.look()).toBe(1);
		await server.drained();
		expect(server.received).toEqual(["didChangeWatchedFiles b.stub"]);
		server.received.length = 0;
		return server;
	}

	// Recurrence #6574: cue answers a changed text only, so the re-send emptied
	// the stored clean and the file read "check timed out" on every later ask.
	it("keeps the clean answer of a server that is silent on the same text", async () => {
		const server = await closedFileChanged("silent");

		const first = await expectSettlesAfter(server.ask(), BUDGET_MS);
		expect(first).toMatchObject({ confirmation: "confirmed", diags: [] });
		const again = await expectSettlesAfter(server.ask(), 0);
		expect(again).toMatchObject({ confirmation: "confirmed", diags: [] });
		expect(server.received).toEqual([]);
	});

	// Recurrence: cue checks its open files itself after the event and publishes
	// about 600 ms later (a lower language version in module.cue); a stored
	// clean read at once would hide that finding.
	it("reports the finding such a server publishes after the event", async () => {
		const server = await closedFileChanged("silent");

		const touch = server.ask();
		await advance(600);
		expect(touch.settled).toBe(false);
		await server.publish([FINDING], undefined);
		await runClock(() => touch.settled);
		expect((await touch.result)?.diags.map((d) => d.message)).toEqual([
			"late finding",
		]);
	});

	// Recurrence #6574, clangd: silent on the same text while no input changed,
	// but it must be asked, because it registers no watched files.
	it.each([
		["clean", []],
		["a finding", [FINDING]],
	])(
		"forces the check of a server that answers only then: %s",
		async (_name, diagnostics) => {
			const server = await closedFileChanged("when-forced");

			const touch = server.ask();
			await runClock(() => server.received.length >= 2);
			expect(server.received).toEqual([
				"didChange a.stub forced",
				"didSave a.stub",
			]);
			await server.publish(diagnostics, 1);
			await runClock(() => touch.settled);
			expect(await touch.result).toMatchObject({
				confirmation: "confirmed",
				diags: diagnostics.map(() => ({ message: "late finding" })),
			});
		},
	);

	// Recurrence: the workspace sweep opens files without a content hash, so its
	// re-send of the same text went out plain and got no answer.
	it("forces the check for a sender that names no content hash", async () => {
		const server = await closedFileChanged("when-forced");
		await server.client.notify.open(server.file, CLEAN, "stub");
		await server.drained();
		expect(server.received).toEqual(["didChange a.stub forced"]);
	});

	// Recurrence: a forced rebuild on each edit makes clangd parse every header
	// again, 0.5 s with eight standard headers.
	it("does not force the check of a new text", async () => {
		const server = await closedFileChanged("when-forced");
		await server.sync(server.file, "a: 2\n", false);
		await server.drained();
		expect(server.received).toEqual(["didChange a.stub"]);
	});

	// Recurrence #4320/#6540: the importers of a changed file are not known, so
	// every other server is still asked again.
	it.each(["unmeasured", "rechecks"] as const)(
		"still sends the same text to a server that is %s",
		async (resendRecheck) => {
			const server = await closedFileChanged(resendRecheck);
			// The bounded map keeps event records for a silent server only.
			const other = normalizeMapKey(server.other);
			const { serverId, root } = server.client;
			expect(watchedEventSentAt(serverId, root, other)).toBe(0);
			const touch = server.ask();
			await runClock(() => server.received.length >= 2);
			expect(server.received).toEqual(["didChange a.stub", "didSave a.stub"]);
			await server.publish([], 1);
			await runClock(() => touch.settled);
			expect((await touch.result)?.confirmation).toBe("confirmed");
		},
	);

	/** The server was asked again and stayed silent: never a clean. */
	async function expectAskedAgain(
		server: Awaited<ReturnType<typeof openedBeside>>,
	) {
		const touch = server.ask();
		await runClock(() => touch.settled);
		const result = await touch.result;
		expect(result?.confirmation).not.toBe("confirmed");
		expect(result?.diags ?? []).toEqual([]);
		expect(sends(server.received, "didChange")).toEqual(["didChange a.stub"]);
	}

	// Recurrence: a second reader in the same wait must not read the clean early.
	it("makes two asks at the same time wait for the same event", async () => {
		const server = await closedFileChanged("silent");
		await advance(500);
		const second = server.ask();
		const first = await expectSettlesAfter(server.ask(), BUDGET_MS - 500);
		await runClock(() => second.settled);
		expect(first?.confirmation).toBe("confirmed");
		expect((await second.result)?.confirmation).toBe("confirmed");
		expect(server.received).toEqual([]);
	});

	it("keeps the clean answer after another file was created", async () => {
		const server = await openedBeside("silent");
		fs.writeFileSync(path.join(server.root, "c.stub"), "c: 1\n");
		expect(await server.look()).toBe(1);
		await server.drained();
		expect(server.received[0]).toBe("didChangeWatchedFiles c.stub");
		server.received.length = 0;
		const result = await expectSettlesAfter(server.ask(), BUDGET_MS);
		expect(result?.confirmation).toBe("confirmed");
		expect(server.received).toEqual([]);
	});

	// Recurrence #6576 F1: pi-lens tells cue of .cue files only, so a changed
	// `@embed` JSON file read "confirmed clean", and that clean retires a blocker.
	it("asks again after a change the server was not told of", async () => {
		const server = await openedBeside("silent");
		const json = normalizeMapKey(path.join(server.root, "d.json"));
		noteWorkspaceFilesChangedOnDisk(normalizeMapKey(server.root), [json]);
		const retired = vi.fn();
		const tool = createLspDiagnosticsTool(undefined, retired, () => service);
		let text: string | undefined;
		void tool
			.execute(
				"x",
				{ path: server.file, waitMs: BUDGET_MS, serverScope: "primary" },
				undefined,
				null,
				{ cwd: server.root },
			)
			.then((result) => {
				text = result.content[0]?.text;
			});
		await runClock(() => text !== undefined);
		expect(text).not.toContain("confirmed clean");
		expect(retired).not.toHaveBeenCalled();
		expect(sends(server.received, "didChange")).toEqual(["didChange a.stub"]);
	});

	// Recurrence #6576 F1: an event for a file no registered pattern covers says
	// nothing about what the server read.
	it.each([
		["outside the server's patterns", true],
		["to a server with no patterns", false],
	])("asks again after an event %s", async (_name, watches) => {
		const server = await openedBeside("silent", [], undefined, watches);
		const json = normalizeMapKey(path.join(server.root, "d.json"));
		noteWorkspaceFilesChangedOnDisk(normalizeMapKey(server.root), [json]);
		server.client.notify.watchedFileChange(json, 2);
		server.client.notify.flushWatched?.();
		await server.drained();
		expect(server.received).toEqual(["didChangeWatchedFiles d.json"]);
		await expectAskedAgain(server);
	});

	// Recurrence #6576 F2: the module version was corrected, and the finding it
	// had caused was replayed as current.
	it("asks again when the stored answer is a finding", async () => {
		const server = await closedFileChanged("silent", [FINDING]);
		await expectAskedAgain(server);
	});

	it("asks again when nothing is stored", async () => {
		const server = await closedFileChanged("silent", null);
		await expectAskedAgain(server);
	});

	// Recurrence #6576 F3: a deleted dependency with no publish read confirmed.
	// The later edit of another file proves nothing about it.
	it.each([
		["alone", false],
		["before an edit of another file", true],
	])("asks again after a closed file was deleted, %s", async (_name, edit) => {
		const server = await openedBeside("silent");
		const { serverId, root } = server.client;
		const proof = () =>
			watchedEventSentAt(serverId, root, normalizeMapKey(server.other));
		const before = proof();
		fs.rmSync(server.other);
		expect(await server.look()).toBe(1);
		await server.drained();
		expect(server.received).toEqual(["didChangeWatchedFiles b.stub"]);
		// The Deleted event is no proof either, whenever its flush runs.
		expect(proof()).toBe(before);
		if (edit) {
			await advance(100);
			fs.writeFileSync(path.join(server.root, "c.stub"), "c: 1\n");
			expect(await server.look()).toBe(1);
			await server.drained();
		}
		await expectAskedAgain(server);
	});

	// Recurrence #6576 round 2: an announced deletion is recorded for no single
	// server, at the root the client's own record uses, and must still count.
	it("asks again after an announced deletion", async () => {
		const server = await openedBeside("silent");
		fs.rmSync(server.other);
		await service.notifyExternalFileChange(server.other, 3);
		await advance(200);
		await server.drained();
		expect(server.received).toEqual(["didChangeWatchedFiles b.stub"]);
		await expectAskedAgain(server);
	});

	// Recurrence #6576 round 2: an event whose write failed, or has not landed
	// yet, told nobody.
	it.each([
		["failed", new Error("write EPIPE")],
		["has not landed", undefined],
	])("reads no clean while the event's write %s", async (_name, error) => {
		const server = await openedBeside("silent");
		const proof = () =>
			watchedEventSentAt(
				server.client.serverId,
				server.client.root,
				normalizeMapKey(server.other),
			);
		const before = proof();
		expect(before).toBeGreaterThan(0);
		vi.spyOn(server.toServer, "write").mockImplementation(
			(_chunk: any, encoding: any, done?: any) => {
				if (error) (done ?? encoding)(Object.assign(error, { code: "EPIPE" }));
				return true;
			},
		);
		fs.writeFileSync(server.other, "b: 22\n");
		expect(await server.look()).toBe(1);
		await advance(1);
		expect(proof()).toBe(before);
		const touch = server.ask();
		await runClock(() => touch.settled);
		expect((await touch.result)?.confirmation).not.toBe("confirmed");
	});

	// Recurrence #6576 F1: an install names no file, so no event can answer it.
	it("asks again after a dependency install", async () => {
		const server = await closedFileChanged("silent");
		noteWorkspaceDependenciesChanged();
		await expectAskedAgain(server);
	});

	// Recurrence #6576 round 3: the proofs shared the change record's bound, so
	// 512 events for 512 changed files pushed a real change out, and the file
	// was sent again.
	it("keeps the clean answer after 512 files changed at once", async () => {
		const server = await openedBeside("silent");
		const files = Array.from({ length: MAX_FILE_CREATIONS / 2 }, (_, index) =>
			path.join(server.root, "many", String(index) + ".stub"),
		);
		fs.mkdirSync(path.join(server.root, "many"));
		for (const file of files) fs.writeFileSync(file, "m: 1\n");
		const sent = await service.syncClosedFiles(
			normalizeMapKey(server.root),
			files.map((filePath) => {
				const { size, mtimeMs } = fs.statSync(filePath);
				return { filePath, key: normalizeMapKey(filePath), size, mtimeMs };
			}),
			service.closedFileWatchers(),
		);
		expect(sent).toBe(files.length);
		await server.drained();
		const { serverId, root } = server.client;
		for (const file of files)
			expect(
				watchedEventSentAt(serverId, root, normalizeMapKey(file)),
			).toBeGreaterThan(0);
		const result = await expectSettlesAfter(server.ask(), BUDGET_MS);
		expect(result?.confirmation).toBe("confirmed");
		expect(sends(server.received, "didChange")).toEqual([]);
	});

	// Recurrence #6576 round 3: an edit and a deletion of one file in the same
	// millisecond, and the deletion's write fails. The edit's event is no proof
	// about the deletion, also when its write lands after the deletion is noted.
	it.each([
		["before it", false],
		["after it", true],
	])(
		"asks again after a deletion when an edit's event landed %s",
		async (_name, landsAfter) => {
			const server = await openedBeside("silent");
			const send = vi.spyOn(server.client.connection, "sendNotification");
			let land = () => {};
			if (landsAfter)
				send.mockReturnValueOnce(
					new Promise<void>((resolve) => {
						land = resolve;
					}),
				);
			const at = Date.now();
			server.client.notify.watchedFileChange(server.other, 2);
			server.client.notify.flushWatched?.();
			if (!landsAfter) await server.drained();
			send.mockRejectedValueOnce(new Error("write failed"));
			fs.rmSync(server.other);
			expect(await server.look()).toBe(1);
			land();
			await server.drained();
			expect(Date.now()).toBe(at);
			expect(
				send.mock.calls.map(([, params]: any) => params.changes[0].type),
			).toEqual([2, 3]);
			send.mockRestore();
			server.received.length = 0;
			await advance(5);
			await expectAskedAgain(server);
		},
	);

	// Recurrence #6576 BA3: the event is one client's; a second root of the same
	// server was not told.
	it("does not let one root's event decide for another root", async () => {
		const roots = ["one", "two"].map((name) => {
			const dir = path.join(env.tmpDir, name);
			fs.mkdirSync(dir);
			return dir;
		});
		const one = await openedBeside("silent", [], roots[0]);
		const two = await openedBeside("silent", [], roots[1]);
		one.received.length = 0;
		const changed = normalizeMapKey(one.other);
		for (const root of roots)
			noteWorkspaceFilesChangedOnDisk(normalizeMapKey(root), [changed]);
		one.client.notify.watchedFileChange(one.other, 2);
		one.client.notify.flushWatched?.();
		await one.drained();
		expect(one.received).toEqual(["didChangeWatchedFiles b.stub"]);
		one.received.length = 0;

		const kept = await expectSettlesAfter(one.ask(), BUDGET_MS);
		expect(kept?.confirmation).toBe("confirmed");
		expect(one.received).toEqual([]);
		await expectAskedAgain(two);
	});
});

describe("#6582 the same text is not sent twice for nothing", () => {
	/** A server that takes no `didSave`: a saved push excuses a Created record. */
	const armUnsaved = () => arm({}, undefined, false);
	const edits = (received: string[]) => sends(received, "did(Open|Change)");
	const FIXED = "a: 2 // fixed\n";

	// Recurrence #6582, marksman: the first open's own Created notice asked for
	// the same text again. The server says nothing to a text whose findings did
	// not change, so its clean answer to the next edit read as the owed one.
	it("confirms the fix of a new file after its own Created notice", async () => {
		const server = await armUnsaved();
		await server.watchStubs();
		await server.sync(server.file, CLEAN);
		await server.publish([FINDING]);
		await advance(1000);
		expect(server.received).toContain("didChangeWatchedFiles a.stub");
		const dirty = server.ask();
		await runClock(() => dirty.settled);

		fs.writeFileSync(server.file, FIXED);
		const fixed = server.ask(FIXED);
		await advance(100);
		await server.publish([]);
		await runClock(() => fixed.settled);
		await advance(3000);
		const again = server.ask(FIXED);
		await runClock(() => again.settled);

		expect({
			dirty: (await dirty.result)?.diags.length,
			fixed: (await again.result)?.confirmation,
			sent: edits(server.received),
		}).toEqual({
			dirty: 1,
			fixed: "confirmed",
			sent: ["didOpen a.stub", "didChange a.stub"],
		});
	});

	// Recurrence: a record of the file itself is no reason, but it must not hide
	// one of another file that came with it (#4320).
	it("sends again when another file was created with this one", async () => {
		const server = await armUnsaved();
		await server.sync(server.file, CLEAN);
		await server.publish([]);
		await advance(5000);
		noteWorkspaceFileCreated("stub-6508", env.tmpDir, [
			server.other,
			server.file,
		]);
		await server.sync(server.file, CLEAN);
		await server.drained();
		expect(edits(server.received)).toHaveLength(2);
	});

	const MARKSMAN = { deviations: MarksmanServer.deviations };

	/** A neighbour's creation sends the text again; the server's result is
	 *  unchanged, so it says nothing. The edit after it is answered empty. */
	async function editAfterSilentResend(traits: Parameters<typeof arm>[0]) {
		const server = await arm(traits, undefined, false);
		await server.sync(server.file, CLEAN);
		await server.publish([FINDING]);
		await advance(5000);
		noteWorkspaceFileCreated("stub-6508", env.tmpDir, [server.other]);
		await server.sync(server.file, CLEAN);
		await server.drained();
		expect(edits(server.received)).toHaveLength(2);
		await advance(3000);
		fs.writeFileSync(server.file, FIXED);
		await server.sync(server.file, FIXED);
		await advance(100);
		await server.publish([]);
		return server;
	}
	async function verdict(server: Awaited<ReturnType<typeof arm>>) {
		const touch = server.ask(FIXED);
		await runClock(() => touch.settled);
		const result = await touch.result;
		return [result?.diags.length, result?.confirmation];
	}

	// Recurrence: the send for a changed neighbour is needed, and marksman never
	// answers it, so the next edit's clean answer stayed unconfirmed for good.
	it("confirms an edit after a needed re-send marksman skipped", async () => {
		const server = await editAfterSilentResend(MARKSMAN);
		expect(await verdict(server)).toEqual([0, undefined]);
		await advance(10_000);
		expect(await verdict(server)).toEqual([0, "confirmed"]);
		expect(edits(server.received)).toHaveLength(3);
	});

	// Recurrence: a wait that starts after the empty answer came, and before it
	// counts, had no event left to wake it, so it ran its whole budget (30 s).
	describe("a wait that starts before the stored answer counts", () => {
		/** The answer came 200 ms before, and counts 10 s after it came. */
		const COUNTS_IN = 9_800;
		const wait = (
			server: Awaited<ReturnType<typeof arm>>,
			options: Parameters<typeof server.client.waitForDiagnostics>[2] = {},
		) => {
			const state = {
				settled: false,
				result: server.client.waitForDiagnostics(server.file, 30_000, options),
			};
			void state.result.then(() => {
				state.settled = true;
			});
			return state;
		};
		const endOf = async (waiting: ReturnType<typeof wait>) => {
			const from = Date.now();
			await runClock(() => waiting.settled);
			return [await waiting.result, Date.now() - from];
		};

		it.each([
			["has no check of the held documents", undefined],
			["checked the held documents", async () => true],
		])("ends when it counts, for a caller that %s", async (_name, look) => {
			const server = await editAfterSilentResend(MARKSMAN);
			expect(
				await endOf(wait(server, look && { syncHeldDocuments: look })),
			).toEqual(["answered", COUNTS_IN]);
		});

		it("runs its whole budget when a held document could not be checked", async () => {
			const server = await editAfterSilentResend(MARKSMAN);
			expect(
				await endOf(wait(server, { syncHeldDocuments: async () => false })),
			).toEqual(["answered", 30_000]);
		});

		it("runs its whole budget when the check sent another file", async () => {
			const server = await editAfterSilentResend(MARKSMAN);
			const look = async () => {
				await server.sync(server.other, CLEAN);
				return true;
			};
			expect(await endOf(wait(server, { syncHeldDocuments: look }))).toEqual([
				"answered",
				30_000,
			]);
		});

		it("runs its whole budget when another file was sent after the answer", async () => {
			const server = await editAfterSilentResend(MARKSMAN);
			await server.sync(server.other, CLEAN);
			await server.drained();
			expect(await endOf(wait(server))).toEqual(["answered", 30_000]);
		});

		// Recurrence #6508: an answer that counts already is no new one.
		it("does not end at once on an answer that counts already", async () => {
			const server = await editAfterSilentResend(MARKSMAN);
			await advance(COUNTS_IN);
			expect(await endOf(wait(server))).toEqual(["answered", 30_000]);
		});

		it("leaves no timer when the caller left during the check", async () => {
			const server = await editAfterSilentResend(MARKSMAN);
			let looked = (_ok: boolean) => {};
			const caller = new AbortController();
			const timers = vi.getTimerCount();
			const waiting = wait(server, {
				abortSignal: caller.signal,
				syncHeldDocuments: () =>
					new Promise((resolve) => {
						looked = resolve;
					}),
			});
			await advance(5);
			caller.abort();
			await runClock(() => waiting.settled);
			looked(true);
			await advance(5);
			expect(vi.getTimerCount()).toBe(timers);
		});

		it("takes the finding that comes before it counts", async () => {
			const server = await editAfterSilentResend(MARKSMAN);
			const waiting = wait(server);
			await advance(COUNTS_IN - 100);
			await server.publishUnsettled([FINDING], undefined);
			await runClock(() => waiting.settled);
			expect(await waiting.result).toBe("answered");
			expect(server.client.getDiagnostics(server.file)).toHaveLength(1);
		});

		it("keeps the caller's abort and the deadline", async () => {
			const server = await editAfterSilentResend(MARKSMAN);
			const caller = new AbortController();
			const waiting = wait(server, { abortSignal: caller.signal });
			await advance(50);
			caller.abort();
			await runClock(() => waiting.settled);
			expect(await waiting.result).toBe("aborted");
			const short = server.client.waitForDiagnostics(server.file, 500);
			let ended = false;
			void short.then(() => {
				ended = true;
			});
			await runClock(() => ended);
			expect(await short).toBe("deadline-expired");
		});
	});

	// The empty answer was the older send's: marksman took up to 4 s for a large
	// file, so nothing may read clean before the edit's own finding came.
	it("reads no clean answer before the edit's own late finding", async () => {
		const server = await editAfterSilentResend(MARKSMAN);
		await advance(6000);
		expect(await verdict(server)).toEqual([0, undefined]);
		await server.publish([FINDING]);
		await advance(500);
		expect((await verdict(server))[0]).toBe(1);
		await advance(10_000);
		expect((await verdict(server))[0]).toBe(1);
	});

	// Recurrence: a scan was measured in minutes, so a quiet auxiliary may still
	// owe the finding that the empty set would hide.
	it("does not read an auxiliary's silence as a skip", () => {
		const rules = (role: "auxiliary" | "language") =>
			answerRulesFor("stub-6508", undefined, MARKSMAN.deviations, role);
		expect(rules("auxiliary").skipsUnchanged).toBe(false);
		expect(rules("language").skipsUnchanged).toBe(true);
	});

	// A server that declares nothing owes the answer: time proves nothing.
	it("keeps the edit unconfirmed for a server that declares no skip", async () => {
		const server = await editAfterSilentResend({});
		await advance(20_000);
		expect(await verdict(server)).toEqual([0, undefined]);
	});

	/** Holds each `didSave` until `release`: its text is then on record while the
	 *  send is not finished, which a slow pipe does for some milliseconds. */
	function holdSaves(server: Awaited<ReturnType<typeof arm>>) {
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { connection } = server.client;
		const send = connection.sendNotification.bind(connection) as (
			...args: unknown[]
		) => Promise<void>;
		vi.spyOn(connection, "sendNotification").mockImplementation((async (
			...args: unknown[]
		) => {
			await send(...args);
			if (args[0] === "textDocument/didSave") await gate;
		}) as never);
		const open = vi.spyOn(server.client.notify, "open");
		return { release, open };
	}

	// Recurrence #6582, ocamllsp: a drift pass found the edit on disk and sent it
	// again while the touch's own send was not finished. One answer without a
	// version came for the two, and the file stayed unconfirmed. The other order
	// is the touch that finds the pass's.
	it.each([
		["a drift pass behind a touch", false],
		["a touch behind a drift pass", true],
	])("sends one didChange for %s", async (_name, driftFirst) => {
		const server = await arm();
		await server.sync(server.file, CLEAN);
		await server.publish([FINDING]);
		await advance(20_000);
		// The pass is not due: the touch below starts none of its own.
		await service.sweepDocumentDrift({ force: true });
		server.received.length = 0;
		const { release, open } = holdSaves(server);
		fs.writeFileSync(server.file, FIXED);
		const drift = () => void service.sweepDocumentDrift({ force: true });
		let touch!: ReturnType<typeof server.ask>;
		const steps = [() => (touch = server.ask(FIXED)), drift];
		if (driftFirst) steps.reverse();
		steps[0]!();
		await runClock(() => server.received.includes("didSave a.stub"));
		await advance(5);
		steps[1]!();
		await runClock(() => open.mock.calls.length === 2);
		await advance(5);
		release();
		await server.drained();
		await server.publish([]);
		await runClock(() => touch.settled);
		await advance(3000);
		const again = server.ask(FIXED);
		await runClock(() => again.settled);

		expect({
			confirmation: (await again.result)?.confirmation,
			sent: edits(server.received),
		}).toEqual({ confirmation: "confirmed", sent: ["didChange a.stub"] });
	});

	// Recurrence: a write that lands past its budget leaves no touch mark, so
	// every later pass sent the text again or reported a failed heal.
	it.each([
		["a touch", false],
		["the code-action pass", true],
	])("leaves a late edit alone after %s opened it", async (_name, opened) => {
		const server = await armUnsaved();
		if (opened) {
			fs.writeFileSync(server.file, CLEAN);
			await service.openFile(server.file, CLEAN);
		} else await server.sync(server.file, CLEAN);
		await advance(20_000);
		const { connection } = server.client;
		const send = connection.sendNotification.bind(connection) as (
			...args: unknown[]
		) => Promise<void>;
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		vi.spyOn(connection, "sendNotification").mockImplementation((async (
			...args: unknown[]
		) => {
			await gate;
			await send(...args);
		}) as never);
		const late = server.sync(server.file, FIXED);
		let ended = false;
		void late.then(() => {
			ended = true;
		});
		await runClock(() => ended);
		release();
		await advance(50);
		await server.drained();
		server.received.length = 0;

		const pass = service.sweepDocumentDrift({ force: true });
		let swept = false;
		void pass.then(() => {
			swept = true;
		});
		await runClock(() => swept);
		await server.drained();
		expect(await pass).toMatchObject({ failed: 0 });
		expect(edits(server.received)).toEqual([]);
	});

	// The reasons to send the same text again that stay (#4320, #6541).
	it.each([
		[
			"another file is created",
			(server: Awaited<ReturnType<typeof arm>>) => {
				noteWorkspaceFileCreated("stub-6508", env.tmpDir, [server.other]);
			},
		],
		[
			"a dependency install changed the root",
			() => {
				noteWorkspaceDependenciesChanged();
			},
		],
	])("still sends the same text again after %s", async (_name, change) => {
		const server = await armUnsaved();
		await server.sync(server.file, CLEAN);
		await server.publish([]);
		await advance(5000);
		change(server);
		await server.sync(server.file, CLEAN);
		await server.drained();
		expect(edits(server.received)).toEqual([
			"didOpen a.stub",
			"didChange a.stub",
		]);
	});

	it("sends a file that was deleted and written again with the same text", async () => {
		const server = await armUnsaved();
		await server.sync(server.file, CLEAN);
		await server.publish([]);
		await advance(5000);
		fs.rmSync(server.file);
		server.client.notify.watchedFileChange(server.file, 3);
		await server.drained();
		await advance(500);
		await server.sync(server.file, CLEAN);
		await server.drained();
		expect(edits(server.received)).toEqual([
			"didOpen a.stub",
			"didOpen a.stub",
		]);
	});

	// Recurrence: the code-action pass opens a file the touch has just sent.
	it.each([
		["takes no didSave", false],
		["takes didSave", true],
	])(
		"does not send again to open a file a server holds that %s",
		async (_name, takesSaves) => {
			const server = await arm({}, undefined, takesSaves);
			// Changed before this file was sent, so no reason to send it again.
			await server.sync(server.other, "b: 1\n");
			await advance(1000);
			server.received.length = 0;
			await server.sync(server.file, CLEAN);
			await server.publish([FINDING]);
			await advance(5000);
			for (let n = 0; n < 25; n++) await service.openFile(server.file, CLEAN);
			await server.drained();
			expect(server.client.getDiagnostics(server.file)).toHaveLength(1);
			expect(edits(server.received)).toEqual(["didOpen a.stub"]);

			await advance(1000);
			noteWorkspaceFileCreated("stub-6508", env.tmpDir, [
				path.join(server.root, "c.stub"),
			]);
			await service.openFile(server.file, CLEAN);
			await server.drained();
			expect(edits(server.received)).toHaveLength(2);
		},
	);

	// Recurrence #6600: the skipped open kept the answer from before another file
	// was saved, so a file with a new error read clean, and a fixed one did not.
	// The last two rows leave one trace each: a save of a text sent before, and a
	// text to a server that takes no save.
	it.each([
		["clean, now an error", true, "b: 1\n", [], [FINDING]],
		["an error, now clean", true, "b: 1\n", [FINDING], []],
		["the save alone", true, "b: 2\n", [], [FINDING]],
		["the text alone", false, "b: 1\n", [], [FINDING]],
	])(
		"opens again after another file was saved: %s",
		async (_name, takesSaves, sentBefore, before, after) => {
			const server = await arm({}, undefined, takesSaves);
			await server.sync(server.other, sentBefore, false);
			await advance(1000);
			await server.sync(server.file, CLEAN);
			await server.publish(before);
			await advance(5000);
			await server.sync(server.other, "b: 2\n");
			await server.drained();
			server.received.length = 0;

			await service.openFile(server.file, CLEAN);
			await server.drained();
			const read = service.getDiagnostics(server.file);
			let ended = false;
			void read.then(() => {
				ended = true;
			});
			await advance(400);
			// This server answers only a send.
			if (edits(server.received).length > 0) await server.publish(after);
			await runClock(() => ended);
			expect({
				sent: edits(server.received),
				found: (await read).length,
			}).toEqual({ sent: ["didChange a.stub"], found: after.length });
		},
	);

	// Recurrence #6600: only a touch of the other file was seen, so its change
	// through any other sender left the answer from before it.
	it.each<[string, (file: string, text: string) => Promise<unknown>]>([
		["openFile", (file, text) => service.openFile(file, text)],
		["touchFile", (file, text) => service.touchFile(file, text)],
		[
			"a drift pass",
			(file, text) => {
				fs.writeFileSync(file, text);
				return service.sweepDocumentDrift({ force: true });
			},
		],
	])(
		"opens again after another file changed through %s",
		async (_name, send) => {
			const server = await armUnsaved();
			fs.writeFileSync(server.other, "b: 1\n");
			await service.openFile(server.other, "b: 1\n");
			await advance(1000);
			await server.sync(server.file, CLEAN);
			await server.publish([]);
			await advance(5000);
			let ended = false;
			void send(server.other, "b: 2 // changed\n").then(() => {
				ended = true;
			});
			await runClock(() => ended);
			await server.drained();
			expect(server.received).toContain("didChange b.stub");
			server.received.length = 0;

			await service.openFile(server.file, CLEAN);
			await server.drained();
			expect(edits(server.received)).toEqual(["didChange a.stub"]);
		},
	);

	// Recurrence #6600: disk went back to the text the server had, while another
	// text was still on its way. The scanner's turn was taken, so the pass sent it
	// nothing, read a heal, and the other text was the last one it got.
	it("keeps a drift recovery while another text is on its way", async () => {
		const server = await arm({ role: "auxiliary" }, undefined, false);
		const { connection } = server.client;
		const send = connection.sendNotification.bind(connection) as (
			...args: unknown[]
		) => Promise<void>;
		const texts: string[] = [];
		let gate = Promise.resolve();
		vi.spyOn(connection, "sendNotification").mockImplementation((async (
			...args: any[]
		) => {
			await gate;
			await send(...args);
			const params = args[1];
			const text =
				params?.contentChanges?.[0].text ?? params?.textDocument?.text;
			if (text !== undefined) texts.push(text);
		}) as never);
		const hold = () => {
			let release = () => {};
			gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			return release;
		};
		const run = async <T>(work: Promise<T>): Promise<T> => {
			let ended = false;
			void work.then(() => {
				ended = true;
			});
			await runClock(() => ended);
			return work;
		};
		const touch = (text: string) => {
			fs.writeFileSync(server.file, text);
			return run(
				service.touchFile(server.file, text, {
					diagnostics: "none",
					clientScope: "all",
				}),
			);
		};
		const sweep = () => run(service.sweepDocumentDrift({ force: true }));

		await touch("a: 0 // first\n");
		await advance(1000);
		// Lands past its budget, so the drift record keeps the first text.
		const landed = hold();
		await touch(CLEAN);
		landed();
		await advance(50);
		const blocked = hold();
		await touch(FIXED);
		fs.writeFileSync(server.file, CLEAN);
		const whileBlocked = await sweep();
		blocked();
		await advance(50);
		const after = await sweep();

		expect({
			whileBlocked: whileBlocked?.failed,
			after: after?.failed,
			texts,
		}).toEqual({
			whileBlocked: 1,
			after: 0,
			texts: ["a: 0 // first\n", CLEAN, FIXED, CLEAN],
		});
	});

	// Recurrence #6600: a drift pass read the text on the server as a full heal,
	// so the save that failed was never sent again.
	it("keeps a drift recovery until the save it owes has landed", async () => {
		const server = await arm();
		await server.sync(server.file, CLEAN);
		await server.publish([]);
		await advance(20_000);
		server.received.length = 0;
		const { connection } = server.client;
		const send = connection.sendNotification.bind(connection) as (
			...args: unknown[]
		) => Promise<void>;
		let failing = true;
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		vi.spyOn(connection, "sendNotification").mockImplementation((async (
			...args: unknown[]
		) => {
			await gate;
			if (failing && args[0] === "textDocument/didSave")
				throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
			await send(...args);
		}) as never);
		// The write lands past its budget, so nothing records the edit as synced.
		const late = server.sync(server.file, FIXED);
		let ended = false;
		void late.then(() => {
			ended = true;
		});
		await runClock(() => ended);
		release();
		await advance(50);
		await server.drained();
		const sweep = async () => {
			const pass = service.sweepDocumentDrift({ force: true });
			let swept = false;
			void pass.then(() => {
				swept = true;
			});
			await runClock(() => swept);
			await advance(50);
			await server.drained();
			return (await pass)?.failed;
		};

		const whileFailing = [await sweep(), await sweep()];
		expect(server.received).not.toContain("didSave a.stub");
		failing = false;
		await sweep();
		const afterRetry = await sweep();
		expect({
			whileFailing,
			afterRetry,
			saves: server.received.filter((m) => m === "didSave a.stub"),
			sent: edits(server.received),
		}).toEqual({
			whileFailing: [1, 1],
			afterRetry: 0,
			saves: ["didSave a.stub"],
			sent: ["didChange a.stub"],
		});
	});

	// Recurrence #1641: findings past the end of the file are healed by sending
	// the text again, also when the server was sent these bytes before.
	it("sends again to heal findings past the end of the file", async () => {
		service = getLSPService();
		const server = await armUnsaved();
		await server.sync(server.file, CLEAN);
		await server.publish([FINDING]);
		resyncDocumentOnPastEof(server.file);
		await runClock(() => edits(server.received).length === 2);
		resetLSPService();
	});
});
