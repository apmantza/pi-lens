/**
 * #6162: a pull left open past its limit is cancelled when its question is
 * obsolete (new content, close, shutdown, ceiling), and its late reply passes
 * the same store as a reply in time. The real client over a stream pair.
 */
import { EventEmitter } from "node:events";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createMessageConnection,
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
afterEach(async () => {
	await cleanup?.();
	cleanup = undefined;
});

/** One open document whose first pull has passed its limit and is unanswered. */
async function openedPull() {
	const env = setupTestEnvironment("pi-lens-6162-open-");
	const toServer = new PassThrough();
	const toClient = new PassThrough();
	const peer = createMessageConnection(
		new StreamMessageReader(toServer),
		new StreamMessageWriter(toClient),
	);
	const reply = gatedPromise<unknown>();
	const seen = { pulls: 0, cancels: 0 };
	peer.onRequest("initialize", () => ({
		capabilities: {
			textDocumentSync: { openClose: true, change: 1 },
			diagnosticProvider: {
				interFileDependencies: false,
				workspaceDiagnostics: false,
			},
		},
	}));
	peer.onRequest("textDocument/diagnostic", (_params, token) => {
		seen.pulls += 1;
		token.onCancellationRequested(() => {
			seen.cancels += 1;
		});
		return reply.promise;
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
	client.notify.flushWatched?.();
	cleanup = async () => {
		await client.shutdown().catch(() => undefined);
		peer.dispose();
		env.cleanup();
	};
	await client.requestDocumentPull?.(file, 100);
	/** Let the wire and the store take what was sent. */
	const drain = async () => {
		await peer.sendRequest("workspace/configuration", { items: [] });
		await new Promise((r) => setTimeout(r, 50));
	};
	await drain();
	expect(seen).toEqual({ pulls: 1, cancels: 0 });
	const answer = async (items: unknown[]) => {
		reply.resolve({ kind: "full", items });
		await drain();
	};
	const stored = () =>
		client.getAllDiagnostics().get(normalizeMapKey(file))?.diags;
	return { client, peer, file, seen, answer, drain, stored };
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
		await pull.client.notify.change(pull.file, "v2\n");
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
		await pull.client.notify.change(pull.file, "v1\n");
		await pull.drain();
		const repeat = pull.client.requestDocumentPull?.(pull.file, 30_000);
		const waited = new Promise((r) => setTimeout(r, 4_000, "still waiting"));
		expect(await Promise.race([repeat, waited])).toBe(false);
	}, 30_000);

	it("is cancelled when the file closes", async () => {
		const pull = await openedPull();
		await pull.client.closeDocument(pull.file);
		await pull.drain();
		expect(pull.seen.cancels).toBe(1);
	});

	it("is cancelled when the client shuts down", async () => {
		const pull = await openedPull();
		await pull.client.shutdown();
		await vi.waitFor(() => expect(pull.seen.cancels).toBe(1));
	});

	it("is cancelled at the ceiling, and a new ask goes out", async () => {
		const pull = await openedPull();
		await new Promise((r) => setTimeout(r, CEILING_MS + 200));
		await pull.drain();
		expect(pull.seen.cancels).toBe(1);
		await pull.client.requestDocumentPull?.(pull.file, 100);
		expect(pull.seen.pulls).toBe(2);
	}, 30_000);
});
