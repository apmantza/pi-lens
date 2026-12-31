/**
 * #6704: jdtls clears an importer's error unasked, and the client holds that
 * empty answer because an earlier burst of sends may still be answered. The
 * touch must say the answer is held, so its caller can ask again, and a fresh
 * send must make the next answer count.
 *
 * Real `LSPService.touchFile`, real client and wait; only the server process is
 * a double, an in-process JSON-RPC peer over two pipes. Time is faked, so the
 * recorded jdtls 1.63.0 sequence replays with its own gaps.
 */
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createMessageConnection,
	StreamMessageReader,
	StreamMessageWriter,
} from "vscode-jsonrpc/node";
import { createLSPClient } from "../../../clients/lsp/client.js";
import {
	_setServersForFileForTests,
	resetLSPConfigStateForTests,
} from "../../../clients/lsp/config.js";
import { LSPService } from "../../../clients/lsp/index.js";
import { JavaServer } from "../../../clients/lsp/server.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { setupTestEnvironment } from "../test-utils.js";

const ERROR = {
	range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
	severity: 1 as const,
	message: "greet cannot be resolved",
};

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

let env: ReturnType<typeof setupTestEnvironment>;
let service: LSPService;
let closePeer: () => void = () => {};

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-6704-");
	service = new LSPService(undefined, env.tmpDir);
	vi.useFakeTimers({
		toFake: ["Date", "setTimeout", "clearTimeout", "performance"],
	});
});

afterEach(async () => {
	vi.useRealTimers();
	await service.shutdown().catch(() => {});
	closePeer();
	resetLSPConfigStateForTests();
	env.cleanup();
});

/** A jdtls client whose server publishes when the test says, never a version. */
async function jdtls() {
	const root = env.tmpDir;
	const server = {
		...JavaServer,
		// The peer runs no project code, so no trust is asked for.
		executesProjectCode: false,
		root: async () => root,
	};
	_setServersForFileForTests(() => [server]);
	const file = path.join(root, "Importer.java");
	const bytes = "class Importer {}\n";
	fs.writeFileSync(file, bytes);
	const toServer = new PassThrough();
	const toClient = new PassThrough();
	const peer = createMessageConnection(
		new StreamMessageReader(toServer),
		new StreamMessageWriter(toClient),
	);
	peer.onRequest("initialize", () => ({
		capabilities: { textDocumentSync: 1 },
	}));
	peer.onRequest("shutdown", () => null);
	peer.listen();
	closePeer = () => peer.dispose();
	const child = Object.assign(new EventEmitter(), {
		killed: false,
		exitCode: null as number | null,
		kill: () => true,
	});
	peer.onNotification("exit", () => {
		child.exitCode = 0;
		child.emit("exit", 0, null);
	});
	const client = await createLSPClient({
		serverId: "java",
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
	).state.clients.set("java:" + normalizeMapKey(root), client);

	const start = Date.now();
	const at = async (seconds: number) => {
		await vi.advanceTimersByTimeAsync(start + seconds * 1000 - Date.now());
	};
	const publish = async (diagnostics: unknown[], target = file) => {
		await peer.sendNotification("textDocument/publishDiagnostics", {
			uri: pathToFileURL(target).href,
			diagnostics,
		});
		// The client has read the publication once it answers this request.
		await peer.sendRequest("workspace/configuration", { items: [] });
	};
	const wait = vi.spyOn(client, "waitForDiagnostics");
	/** Resolves once the touch waits for its answer: the clock stands until then. */
	const touch = async (waitMs: number, resendUnchanged = false) => {
		let done = false;
		wait.mockClear();
		const result = service
			.touchFile(file, bytes, {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: "primary",
				silent: true,
				maxClientWaitMs: waitMs,
				...(resendUnchanged && { resendUnchanged: true }),
			})
			.finally(() => {
				done = true;
			});
		while (!done && wait.mock.calls.length === 0) await turn();
		return {
			finish: async () => {
				while (!done) {
					await vi.advanceTimersByTimeAsync(20);
					await turn();
				}
				return result;
			},
		};
	};
	const send = async () => (await touch(1, true)).finish();
	return { at, publish, send, touch, file, client, server };
}

/** The recorded run (issue #6704), in seconds: a touch, then three sends the
 *  server answers with two error publications, then the exporter is fixed and
 *  the server clears the importer unasked. */
async function recordedRun() {
	const server = await jdtls();
	const first = await server.touch(10);
	await server.publish([ERROR]);
	await first.finish();
	// One send of another file, published twice: the server also speaks unasked.
	const other = path.join(env.tmpDir, "Other.java");
	fs.writeFileSync(other, "class Other {}\n");
	await server.client.notify.open(other, "class Other {}\n", "java");
	await server.publish([], other);
	await server.publish([], other);
	await server.at(4.3);
	await server.send();
	await server.at(6.0);
	await server.send();
	await server.at(7.5);
	await server.publish([ERROR]);
	await server.at(9.6);
	await server.send();
	await server.at(10.7);
	await server.publish([ERROR]);
	await server.at(15.6);
	await server.publish([]);
	await server.at(17.5);
	return server;
}

describe("#6704 an empty answer held past the touch", () => {
	// Recurrence #6704: the touch ran out and said nothing about the held clean
	// answer, so the cascade could only report the fixed importer unconfirmed.
	it("names the server and the time left on the hold", async () => {
		const server = await recordedRun();
		const result = await (await server.touch(1589)).finish();

		expect(result).toMatchObject({
			diags: [],
			inconclusive: true,
			inconclusiveReason: "diagnostics-wait",
			heldEmptyAnswer: { serverId: "java" },
		});
		expect(result?.heldEmptyAnswer?.forMs).toBeGreaterThan(1000);
		expect(result?.heldEmptyAnswer?.forMs).toBeLessThanOrEqual(10_000);
	});

	it("confirms the answer to a fresh send at once", async () => {
		const server = await recordedRun();
		await (await server.touch(1589)).finish();
		const again = await server.touch(2000, true);
		await server.publish([]);
		const result = await again.finish();

		expect(result).toMatchObject({ diags: [], confirmation: "confirmed" });
		expect(result?.heldEmptyAnswer).toBeUndefined();
	});

	// Recurrence #6708: a clean verdict over an error the server still reports.
	it("reports an error published for the fresh send", async () => {
		const server = await recordedRun();
		await (await server.touch(1589)).finish();
		const again = await server.touch(2000, true);
		await server.publish([ERROR]);

		expect((await again.finish())?.diags.map((d) => d.message)).toEqual([
			ERROR.message,
		]);
	});

	// A send now would be overtaken as well, so its answer could not count.
	it("says nothing while an earlier send is still owed its answer", async () => {
		const server = await recordedRun();
		await server.send();
		await vi.advanceTimersByTimeAsync(2000);
		await server.send();
		await server.publish([]);
		const result = await (await server.touch(500)).finish();

		expect(result?.inconclusive).toBe(true);
		expect(result?.heldEmptyAnswer).toBeUndefined();
	});

	it("says nothing for a publication that replaces the held one", async () => {
		const server = await recordedRun();
		const touch = await server.touch(500);
		await vi.advanceTimersByTimeAsync(480);
		await server.publish([ERROR]);

		expect((await touch.finish())?.heldEmptyAnswer).toBeUndefined();
	});

	// A server not declared to re-check would lose its answer to a fresh send.
	it("says nothing for a server that is not declared to re-check", async () => {
		const server = await recordedRun();
		server.server.resendRecheck = undefined;
		const result = await (await server.touch(1589)).finish();

		expect(result?.inconclusive).toBe(true);
		expect(result?.heldEmptyAnswer).toBeUndefined();
	});
});
