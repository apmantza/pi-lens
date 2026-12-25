/**
 * #6525: LSP 3.18 defines `shutdown` and `exit` with no params. pi-lens sent
 * `params: {}`, which haskell-language-server answers with nothing, so it never
 * exited and pi-lens killed it. The real client and the real vscode-jsonrpc
 * write the bytes; the server is an in-process peer over two pipes.
 */

import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { StreamMessageWriter } from "vscode-jsonrpc/node";
import { createLSPClient } from "../../../clients/lsp/client.js";
import { setupTestEnvironment } from "../test-utils.js";

interface Frame {
	id?: number;
	method?: string;
	params?: unknown;
}

describe("shutdown and exit on the wire (#6525)", () => {
	it("sends neither message with a params key", async () => {
		const env = setupTestEnvironment("pi-lens-6525-");
		const toServer = new PassThrough();
		const toClient = new PassThrough();
		const reply = new StreamMessageWriter(toClient);
		const child = Object.assign(new EventEmitter(), {
			killed: false,
			exitCode: null as number | null,
			signalCode: null,
			kill: () => true,
			unref: () => {},
		});
		const wire: Frame[] = [];
		let buffer = Buffer.alloc(0);
		let exited: () => void;
		const exitRead = new Promise<void>((resolve) => {
			exited = resolve;
		});
		// The server: every request gets an empty result, and `exit` ends the
		// child. LSP framing is a `Content-Length` header, a blank line, the body.
		toServer.on("data", (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);
			for (;;) {
				const start = buffer.indexOf("\r\n\r\n") + 4;
				const header = buffer.subarray(0, start).toString("ascii");
				const end = start + Number(header.split(":")[1]);
				if (start < 4 || buffer.length < end) return;
				const frame = JSON.parse(
					buffer.subarray(start, end).toString("utf8"),
				) as Frame;
				buffer = buffer.subarray(end);
				wire.push(frame);
				if (frame.id !== undefined) {
					const result =
						frame.method === "initialize" ? { capabilities: {} } : null;
					void reply.write({ jsonrpc: "2.0", id: frame.id, result } as never);
				}
				if (frame.method === "exit") {
					child.exitCode = 0;
					child.emit("exit", 0, null);
					exited();
				}
			}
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
			await client.shutdown();
			await exitRead;

			const sent = (method: string) => wire.find((m) => m.method === method);
			expect(sent("shutdown")).not.toHaveProperty("params");
			expect(sent("exit")).not.toHaveProperty("params");
			// `initialized` takes an empty object by specification.
			expect(sent("initialized")).toHaveProperty("params", {});
		} finally {
			env.cleanup();
		}
	});
});
