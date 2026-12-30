/**
 * #6162: a pull left open past its limit is cancelled when its question is
 * obsolete (new content, close, shutdown, ceiling), and its late reply passes
 * the same store as a reply in time. The real client over a stream pair.
 */
import { EventEmitter } from "node:events";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
	createMessageConnection,
	ResponseError,
	StreamMessageReader,
	StreamMessageWriter,
} from "vscode-jsonrpc/node";
import { createLSPClient } from "../../../clients/lsp/client.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { gatedPromise } from "../../support/fault-injection.js";
import { setupTestEnvironment } from "../test-utils.js";

const CEILING_MS = vi.hoisted(() => {
	vi.stubEnv("PI_LENS_LSP_EXECUTE_COMMAND_TIMEOUT_MS", "2000");
	return 2000;
});

const FINDING = {
	range: {
		start: { line: 0, character: 0 },
		end: { line: 0, character: 1 },
	},
	severity: 1,
	message: "late finding",
};

let cleanup: (() => Promise<void>) | undefined;
afterAll(() => vi.unstubAllEnvs());
afterEach(async () => {
	vi.useRealTimers();
	await cleanup?.();
	cleanup = undefined;
});

type Opening = {
	/** The server answers a cancel by ending the request, as the spec asks. */
	honoursCancel?: boolean;
	/** Runs while the first pull is on the wire, before its limit. */
	beforeLimit?: (
		client: Awaited<ReturnType<typeof createLSPClient>>,
		file: string,
		answer: (items: unknown[], related?: unknown[]) => Promise<void>,
	) => Promise<unknown>;
};

/** One open document whose first pull has passed its limit and is unanswered.
 *  A second document, `other.ts`, is answered at once with its own finding. */
async function openedPull(timedOutPull?: "cancel", opening: Opening = {}) {
	const env = setupTestEnvironment("pi-lens-6162-open-");
	const toServer = new PassThrough();
	const toClient = new PassThrough();
	const peer = createMessageConnection(
		new StreamMessageReader(toServer),
		new StreamMessageWriter(toClient),
	);
	const reply = gatedPromise<unknown>();
	const seen = { pulls: 0, cancels: 0 };
	const other = path.join(env.tmpDir, "other.ts");
	peer.onRequest("initialize", () => ({
		capabilities: {
			textDocumentSync: { openClose: true, change: 1 },
			diagnosticProvider: {
				interFileDependencies: false,
				workspaceDiagnostics: false,
			},
		},
	}));
	peer.onRequest("textDocument/diagnostic", (params, token) => {
		if (
			(params as { textDocument: { uri: string } }).textDocument.uri.endsWith(
				"other.ts",
			)
		)
			return {
				kind: "full",
				resultId: "other-own",
				items: [{ ...FINDING, message: "own answer" }],
			};
		seen.pulls += 1;
		if (
			(params as { textDocument: { uri: string } }).textDocument.uri.endsWith(
				"third.ts",
			)
		)
			return {
				kind: "full",
				items: [],
				relatedDocuments: {
					[pathToFileURL(other).href]: {
						kind: "full",
						items: [{ ...FINDING, message: "from the later request" }],
					},
				},
			};
		const cancelled = gatedPromise<unknown>();
		token.onCancellationRequested(() => {
			seen.cancels += 1;
			if (opening.honoursCancel)
				cancelled.resolve(new ResponseError(-32800, "cancelled"));
		});
		return Promise.race([reply.promise, cancelled.promise]);
	});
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
	const client = await createLSPClient({
		serverId: "stub-6162",
		...(timedOutPull && { timedOutPull }),
		root: env.tmpDir,
		process: {
			process: child,
			stdin: toServer,
			stdout: toClient,
			stderr: new PassThrough(),
			pid: 0,
		} as never,
	});
	const file = path.join(env.tmpDir, "main.ts");
	await client.notify.open(file, "v1\n", "typescript");
	await client.notify.open(other, "w1\n", "typescript");
	client.notify.flushWatched?.();
	// The waits run on a fake clock, the wire on the real loop between its
	// steps, so no wait here depends on the machine's load.
	cleanup = async () => {
		await client.shutdown().catch(() => undefined);
		peer.dispose();
		env.cleanup();
	};
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
	/** Let the wire and the store take what was sent. */
	const drain = async () => {
		await peer.sendRequest("workspace/configuration", { items: [] });
		await vi.advanceTimersByTimeAsync(5);
	};
	/** Run `work` to its end, stepping the wire and the clock together. */
	const run = async <T>(work: Promise<T> | undefined) => {
		let done = false;
		const running = Promise.resolve(work).finally(() => {
			done = true;
		});
		while (!done) await drain();
		return running;
	};
	const answer = async (items: unknown[], related?: unknown[]) => {
		reply.resolve({
			kind: "full",
			items,
			...(related && {
				relatedDocuments: {
					[pathToFileURL(other).href]: {
						kind: "full",
						resultId: "from-main",
						items: related,
					},
				},
			}),
		});
		await drain();
	};
	const related = () =>
		client.getAllDiagnostics().get(normalizeMapKey(other))?.diags;
	const first = client.requestDocumentPull?.(file, 100);
	await drain();
	await run(opening.beforeLimit?.(client, file, answer));
	await run(first);
	await drain();
	const stored = () =>
		client.getAllDiagnostics().get(normalizeMapKey(file))?.diags;
	return {
		client,
		peer,
		file,
		other,
		third: path.join(env.tmpDir, "third.ts"),
		seen,
		answer,
		drain,
		run,
		stored,
		related,
	};
}

describe("a pull left open past its limit (#6162)", () => {
	it.each([
		["findings", [FINDING], 1],
		["a clean report", [], 0],
	] as const)("stores %s that arrives late", async (_name, items, count) => {
		const pull = await openedPull();
		await pull.answer([...items]);
		expect(pull.stored()).toHaveLength(count);
		expect(pull.seen.cancels).toBe(0);
	});

	it("does not store an empty late report from a server that began loading", async () => {
		const pull = await openedPull();
		await pull.peer.sendNotification("experimental/serverStatus", {
			health: "ok",
			quiescent: false,
		});
		await pull.drain();
		await pull.answer([]);
		expect(pull.stored()).toBeUndefined();
	});

	it("is cancelled when the text changes, and its reply is not stored", async () => {
		const pull = await openedPull();
		await pull.client.notify.open(pull.file, "v2\n", "typescript");
		await pull.drain();
		expect(pull.seen.cancels).toBe(1);
		await pull.answer([FINDING]);
		expect(pull.stored() ?? []).toEqual([]);
	});

	it("is waited on by a repeat ask, which sends nothing", async () => {
		const pull = await openedPull();
		const repeat = pull.client.requestDocumentPull?.(pull.file, 5_000);
		await pull.drain();
		await pull.answer([FINDING]);
		expect(await repeat).toBe(true);
		expect(pull.seen).toEqual({ pulls: 1, cancels: 0 });
	});

	// A resync of the same bytes clears the stored answer, so the open reply
	// will be refused: a repeat ask must not wait its limit out on it.
	it("is not waited on after a resync of the same text", async () => {
		const pull = await openedPull();
		await pull.client.notify.open(pull.file, "v1\n", "typescript");
		await pull.drain();
		let ended: boolean | undefined;
		void pull.client.requestDocumentPull?.(pull.file, 30_000).then((asked) => {
			ended = asked;
		});
		// A few steps of the fake clock, far short of the ask's own limit.
		for (let i = 0; i < 5; i += 1) await pull.drain();
		expect(ended).toBe(false);
	}, 30_000);

	// A declared server (ruby-lsp) keeps an empty answer it computed for a pull
	// left open: the pull is cancelled at our limit and nothing late is kept.
	it("is cancelled at our limit for a server that declares it", async () => {
		const pull = await openedPull("cancel");
		await pull.answer([FINDING]);
		expect(pull.stored() ?? []).toEqual([]);
	});

	it("is cancelled when the file closes", async () => {
		const pull = await openedPull();
		await pull.client.closeDocument(pull.file);
		await pull.drain();
		expect(pull.seen.cancels).toBe(1);
	});

	it("is cancelled when the client shuts down", async () => {
		const pull = await openedPull();
		vi.useRealTimers();
		await pull.client.shutdown();
		expect(pull.seen.cancels).toBe(1);
	});

	it("is cancelled at the ceiling, and a new ask goes out", async () => {
		const pull = await openedPull(undefined, { honoursCancel: true });
		await vi.advanceTimersByTimeAsync(CEILING_MS + 200);
		await pull.drain();
		expect(pull.seen.cancels).toBe(1);
		await pull.run(pull.client.requestDocumentPull?.(pull.file, 100));
		expect(pull.seen.pulls).toBe(2);
	}, 30_000);

	// The ceiling only asks: a server that never ends the request still holds
	// one of the source's two slots, or every ceiling would add another.
	it("stays counted after the ceiling when the server ignores the cancel", async () => {
		const pull = await openedPull();
		await pull.run(pull.client.notify.open(pull.file, "v2\n", "typescript"));
		await pull.run(pull.client.requestDocumentPull?.(pull.file, 100));
		await vi.advanceTimersByTimeAsync(CEILING_MS + 200);
		await pull.drain();
		await pull.run(pull.client.notify.open(pull.file, "v3\n", "typescript"));
		await pull.run(pull.client.requestDocumentPull?.(pull.file, 100));
		expect(pull.seen.pulls).toBe(2);
	}, 30_000);

	// Its text moved before the limit, when no open pull existed to cancel.
	it("is cancelled at our limit when the text moved while it was on the wire", async () => {
		const pull = await openedPull(undefined, {
			beforeLimit: (client, file) =>
				client.notify.open(file, "v2\n", "typescript"),
		});
		expect(pull.seen.cancels).toBe(1);
		await pull.answer([FINDING]);
		expect(pull.stored() ?? []).toEqual([]);
	});

	const OLD = { ...FINDING, message: "old related finding" };
	const messages = (diags: { message: string }[] | undefined) =>
		(diags ?? []).map((d) => d.message);

	it("stores a related report about a document that did not move", async () => {
		const pull = await openedPull();
		await pull.answer([FINDING], [OLD]);
		expect(messages(pull.related())).toEqual(["old related finding"]);
	});

	it.each([
		[
			"changed",
			(p: Awaited<ReturnType<typeof openedPull>>) =>
				p.client.notify.open(p.other, "w2\n", "typescript"),
		],
		[
			"closed",
			(p: Awaited<ReturnType<typeof openedPull>>) =>
				p.client.closeDocument(p.other),
		],
		[
			"answered by its own newer request",
			(p: Awaited<ReturnType<typeof openedPull>>) =>
				p.client.requestDocumentPull!(p.other, 100),
		],
	])("leaves a related document that was %s alone", async (name, move) => {
		const pull = await openedPull();
		await pull.run(move(pull) as Promise<unknown>);
		await pull.answer([FINDING], [OLD]);
		expect(messages(pull.related())).toEqual(
			name.startsWith("answered") ? ["own answer"] : [],
		);
		expect(pull.stored()).toHaveLength(1);
	});

	// A server that also publishes on its own (rust-analyzer's cargo check)
	// answers from another store, which says nothing about this source.
	it("stores a related report about a document that only got a publication", async () => {
		const pull = await openedPull();
		await pull.peer.sendNotification("textDocument/publishDiagnostics", {
			uri: pathToFileURL(pull.other).href,
			diagnostics: [{ ...FINDING, message: "published" }],
		});
		await pull.drain();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(messages(pull.related())).toEqual(["published"]);
		await pull.answer([FINDING], [OLD]);
		expect(messages(pull.related()).sort()).toEqual([
			"old related finding",
			"published",
		]);
	});

	// Two reports from other documents: the later request speaks for the file.
	it("keeps the related report of a later request", async () => {
		const pull = await openedPull();
		await pull.run(pull.client.notify.open(pull.third, "t1\n", "typescript"));
		await pull.run(pull.client.requestDocumentPull?.(pull.third, 100));
		expect(messages(pull.related())).toEqual(["from the later request"]);
		await pull.answer([FINDING], [OLD]);
		expect(messages(pull.related())).toEqual(["from the later request"]);
	});

	it("applies the same rule to a related report that arrives in time", async () => {
		const pull = await openedPull(undefined, {
			beforeLimit: async (client, file, answer) => {
				const other = path.join(path.dirname(file), "other.ts");
				await client.notify.open(other, "w2\n", "typescript");
				await answer([FINDING], [OLD]);
			},
		});
		expect(pull.stored()).toHaveLength(1);
		expect(pull.related() ?? []).toEqual([]);
	});
});
