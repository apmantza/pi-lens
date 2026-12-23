/**
 * #6525: LSP 3.18 defines `shutdown` and `exit` with no params. pi-lens sent
 * `params: {}`, which haskell-language-server answers with nothing, so it never
 * exited and pi-lens killed it. The real client and the real vscode-jsonrpc
 * write the bytes; the server is an in-process peer over two pipes.
 */

import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
	createMessageConnection,
	StreamMessageReader,
	StreamMessageWriter,
} from "vscode-jsonrpc/node";
import { createLSPClient } from "../../../clients/lsp/client.js";
import { setupTestEnvironment } from "../test-utils.js";

vi.mock("../../../clients/instance-registry.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../clients/instance-registry.js")
	>()),
	recordLspChild: vi.fn().mockResolvedValue(undefined),
	removeLspChild: vi.fn().mockResolvedValue(undefined),
}));

describe("shutdown and exit on the wire (#6525)", () => {
	it("sends neither message with a params key", async () => {
		const env = setupTestEnvironment("pi-lens-6525-");
		const toServer = new PassThrough();
		const toClient = new PassThrough();
		const tap = new PassThrough();
		toServer.pipe(tap);
		const wire: Array<{ method?: string; params?: unknown }> = [];
		new StreamMessageReader(tap).listen((message) => {
			wire.push(message as (typeof wire)[number]);
		});
		const peer = createMessageConnection(
			new StreamMessageReader(toServer),
			new StreamMessageWriter(toClient),
		);
		peer.onRequest("initialize", () => ({ capabilities: {} }));
		peer.onRequest("shutdown", () => null);
		peer.listen();
		const child = Object.assign(new EventEmitter(), {
			killed: false,
			exitCode: null as number | null,
			signalCode: null,
			kill: () => true,
			unref: () => {},
		});
		try {
			const client = await createLSPClient({
				serverId: "wire-6525",
				root: env.tmpDir,
				process: {
					process: child,
					stdin: toServer,
					stdout: toClient,
					stderr: new PassThrough(),
					pid: 0,
				} as never,
			});
			peer.onNotification("exit", () => {
				child.exitCode = 0;
				child.emit("exit", 0, null);
			});
			await client.shutdown();
			await vi.waitFor(() =>
				expect(wire.map((m) => m.method)).toContain("exit"),
			);

			const sent = (method: string) => wire.find((m) => m.method === method);
			expect(sent("shutdown")).not.toHaveProperty("params");
			expect(sent("exit")).not.toHaveProperty("params");
			// `initialized` takes an empty object by specification.
			expect(sent("initialized")).toHaveProperty("params", {});
		} finally {
			peer.dispose();
			env.cleanup();
		}
	});
});
