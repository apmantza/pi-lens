import { EventEmitter } from "node:events";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createMessageConnection,
	StreamMessageReader,
	StreamMessageWriter,
} from "vscode-jsonrpc/node";

import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import {
	clientRequestWorkspaceDiagnostics,
	clientWaitForDiagnostics,
	createLSPClient,
	type LSPClientState,
} from "../../../clients/lsp/client.js";
import { setupTestEnvironment } from "../test-utils.js";
import { gatedPromise } from "../../support/fault-injection.js";
import { createMockState } from "./mock-client-state.js";

const TEST_FILE = "/project/aging.ts";

function pullState(workspaceDiagnostics = false): LSPClientState {
	return createMockState({
		serverId: "typescript",
		workspaceDiagnosticsSupport: {
			advertised: true,
			mode: "pull",
			workspaceDiagnostics,
			diagnosticProviderKind: "static",
		},
	});
}

let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
	vi.useRealTimers();
	await cleanup?.();
	cleanup = undefined;
	resetDegradationLedger();
});

describe("#1889 pull request aging", () => {
	it.each([
		["document", false],
		["workspace", true],
	] as const)(
		"keeps timed-out %s pulls bounded when the server ignores cancellation",
		async (_kind, workspaceDiagnostics) => {
			const state = pullState(workspaceDiagnostics);
			let active = 0;
			let peakActive = 0;
			let cancellations = 0;
			state.connection.sendRequest = vi.fn(
				(
					method: string,
					_params: unknown,
					token?: {
						onCancellationRequested(listener: () => void): { dispose(): void };
					},
				) => {
					const expected = workspaceDiagnostics
						? "workspace/diagnostic"
						: "textDocument/diagnostic";
					if (method !== expected) return Promise.resolve(undefined);
					active += 1;
					peakActive = Math.max(peakActive, active);
					return new Promise<undefined>(() => {
						token?.onCancellationRequested(() => {
							cancellations += 1;
						});
					});
				},
			) as unknown as typeof state.connection.sendRequest;

			for (let iteration = 0; iteration < 12; iteration += 1) {
				if (workspaceDiagnostics) {
					await clientRequestWorkspaceDiagnostics(state, 5);
				} else {
					await clientWaitForDiagnostics(state, TEST_FILE, 5, {
						pullOnly: true,
					});
				}
			}

			// #6162: a document pull stays open for its late reply; the workspace
			// pull has no store for one and is still cancelled.
			expect(cancellations).toBe(workspaceDiagnostics ? 1 : 0);
			expect(active).toBe(1);
			expect(peakActive).toBe(1);
		},
	);
});

const BUDGET_MS = 150;
const CLEAN = { kind: "full", items: [] };
const FINDING = {
	kind: "full",
	items: [
		{
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 1 },
			},
			severity: 1,
			message: "old finding",
		},
	],
};

/** The real client on a pull server that never settles a cancelled request:
 *  `answers[n]` is what it says to the n-th pull, `undefined` is silence. */
async function armPullServer(answers: Array<Promise<unknown> | undefined>) {
	const env = setupTestEnvironment("pi-lens-6627-");
	const toServer = new PassThrough();
	const toClient = new PassThrough();
	const peer = createMessageConnection(
		new StreamMessageReader(toServer),
		new StreamMessageWriter(toClient),
	);
	const pulls: string[] = [];
	const silence = gatedPromise<never>();
	const answer = (name: string) => {
		pulls.push(name);
		return answers[pulls.length - 1] ?? silence.promise;
	};
	peer.onRequest("initialize", () => ({
		capabilities: {
			textDocumentSync: { openClose: true, change: 1 },
			diagnosticProvider: {
				interFileDependencies: true,
				workspaceDiagnostics: true,
			},
		},
	}));
	peer.onRequest("textDocument/diagnostic", (params: any) =>
		answer(path.basename(params.textDocument.uri)),
	);
	peer.onRequest("workspace/diagnostic", () => answer("workspace"));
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
		serverId: "stub-6627",
		root: env.tmpDir,
		process: {
			process: child,
			stdin: toServer,
			stdout: toClient,
			stderr: new PassThrough(),
			pid: 0,
		} as never,
	});
	const file = path.join(env.tmpDir, "importer.ts");
	const exporter = path.join(env.tmpDir, "exporter.ts");
	await client.notify.open(file, "v1\n", "typescript");
	await client.notify.open(exporter, "v1\n", "typescript");
	// The opens' own watched changes, sent now and not during a test's wait.
	client.notify.flushWatched?.();
	cleanup = async () => {
		vi.useRealTimers();
		await client.shutdown().catch(() => undefined);
		peer.dispose();
		env.cleanup();
	};
	// The waits run on a fake clock, the wire on the real loop between its
	// steps, so `ms` is the time a wait took and not the machine's load.
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
	const drained = () =>
		peer.sendRequest("workspace/configuration", { items: [] });
	const step = async () => {
		await drained();
		await vi.advanceTimersByTimeAsync(5);
	};
	const timed = async <T>(run: () => Promise<T>) => {
		const startedAt = Date.now();
		let ms: number | undefined;
		const running = run().finally(() => {
			ms = Date.now() - startedAt;
		});
		while (ms === undefined) await step();
		return { result: await running, ms };
	};
	return {
		client,
		peer,
		file,
		exporter,
		pulls,
		step,
		drained,
		ask: (options?: { minVersion?: number }, budgetMs = BUDGET_MS) =>
			timed(() => client.waitForDiagnostics(file, budgetMs, options)),
		askWorkspace: () =>
			timed(() => client.requestWorkspaceDiagnostics(BUDGET_MS)),
	};
}

const heldBack = () =>
	getDegradationSummary().filter(
		(group) => group.kind === "lsp-pull-skipped-request-open",
	);

type Armed = Awaited<ReturnType<typeof armPullServer>>;

describe("#6627 a pull that ran out of time", () => {
	// Recurrence #6627: the request for the old text blocked the one for the
	// new text, so the edit waited its budget with no request behind it.
	it.each<[string, (server: Armed) => Promise<unknown>]>([
		[
			"the file's own text",
			({ client, file }) => client.notify.change(file, "v2\n"),
		],
		[
			"another file's text",
			({ client, exporter }) => client.notify.change(exporter, "v2\n"),
		],
		["a closed file", ({ client, exporter }) => client.closeDocument(exporter)],
		[
			"a file changed on disk",
			async ({ client, exporter, drained }) => {
				client.notify.watchedFileChange(`${exporter}.d.ts`, 2);
				client.notify.flushWatched?.();
				await drained();
			},
		],
		[
			"the server's own refresh",
			({ peer }) => peer.sendRequest("workspace/diagnostic/refresh"),
		],
		[
			"the server's readiness",
			async ({ peer, drained }) => {
				await peer.sendNotification("experimental/serverStatus", {
					health: "ok",
					quiescent: true,
				});
				await drained();
			},
		],
	])(
		"does not block the next one after a change of %s",
		async (_name, change) => {
			const server = await armPullServer([undefined]);
			expect((await server.ask()).result).toBe("deadline-expired");
			expect(server.pulls).toEqual(["importer.ts"]);

			await change(server);
			await server.ask();
			// The refresh pulls once more by itself.
			expect(
				server.pulls.filter((name) => name === "importer.ts").length,
			).toBeGreaterThanOrEqual(2);
		},
	);

	// Recurrence #1889: every repeat added a request to a server that never
	// settles them, and #6627: each repeat waited its budget for none.
	it("is not repeated for the same content, and the repeat does not wait", async () => {
		const server = await armPullServer([]);
		await server.ask();
		for (let i = 0; i < 3; i += 1) {
			await server.client.notify.change(server.file, "v1\n");
			const { result, ms } = await server.ask();
			expect(result).toBe("deadline-expired");
			expect(ms).toBeLessThan(BUDGET_MS / 2);
		}
		expect(server.pulls).toHaveLength(1);
		expect(heldBack()).toMatchObject([{ count: 3 }]);
	});

	// Recurrence #1889: a request per edit, without a limit.
	it("leaves at most two open, however often the content changes", async () => {
		const server = await armPullServer([]);
		for (let i = 0; i < 5; i += 1) {
			await server.client.notify.change(server.file, `edit ${i}\n`);
			const { ms } = await server.ask();
			if (i >= 2) expect(ms).toBeLessThan(BUDGET_MS / 2);
		}
		expect(server.pulls).toHaveLength(2);
	});

	// The same gate for `workspace/diagnostic`.
	it("holds back a workspace pull by the same rule", async () => {
		const server = await armPullServer([]);
		await server.askWorkspace();
		await server.askWorkspace();
		expect(server.pulls).toHaveLength(1);
		for (let i = 0; i < 3; i += 1) {
			await server.client.notify.change(server.file, `edit ${i}\n`);
			await server.askWorkspace();
		}
		expect(server.pulls).toHaveLength(2);
	});

	// Recurrence: an older request's answer standing in for the newer text's.
	it("never lends its late answer to newer content", async () => {
		let late = (_answer: unknown): void => undefined;
		const server = await armPullServer([
			new Promise((resolve) => {
				late = resolve;
			}),
			Promise.resolve(CLEAN),
		]);
		await server.ask();
		await server.client.notify.change(server.file, "v2\n");
		expect((await server.ask()).result).toBe("answered");
		late(FINDING);
		await server.drained();
		expect(server.client.getDiagnostics(server.file)).toEqual([]);
	});

	// Recurrence: a slot that stays taken after the server settled the request.
	it("frees its place when the server settles it", async () => {
		let settle = (_answer: unknown): void => undefined;
		const server = await armPullServer([
			new Promise((resolve) => {
				settle = resolve;
			}),
			Promise.resolve(CLEAN),
		]);
		await server.ask();
		settle(CLEAN);
		await server.drained();
		expect((await server.ask()).result).toBe("answered");
	});

	// Recurrence #6627 (21:27): after the pull's second a new full wait began
	// for a publish the server never sends, so one importer took two budgets.
	it("ends the touch: no second budget for a publish", async () => {
		const server = await armPullServer([]);
		const { result, ms } = await server.ask();
		expect(result).toBe("deadline-expired");
		expect(ms).toBeLessThan(BUDGET_MS * 1.7);
	});

	// Recurrence #6627: the readiness retry asks again until the budget ends; a
	// held-back pull there would wait it out with no request.
	it("does not wait after a readiness wait when nothing may go out", async () => {
		const server = await armPullServer([]);
		for (const text of ["v2\n", "v3\n"]) {
			await server.client.notify.change(server.file, text);
			await server.ask();
		}
		const announce = async (quiescent: boolean) => {
			await server.peer.sendNotification("experimental/serverStatus", {
				health: "ok",
				quiescent,
			});
			await server.drained();
		};
		await announce(false);
		const asked = server.ask();
		await announce(true);
		const { result, ms } = await asked;
		expect(result).toBe("deadline-expired");
		expect(ms).toBeLessThan(BUDGET_MS / 2);
		expect(server.pulls).toHaveLength(2);
	});

	// Recurrence: one held-back source ends the wait although a second source
	// was asked, so the publish of a server that does both comes too late.
	it("still waits when only one of two sources is held back", async () => {
		const refused = Promise.reject(new Error("not now"));
		refused.catch(() => undefined);
		const server = await armPullServer([undefined, refused, refused]);
		await server.peer.sendRequest("client/registerCapability", {
			registrations: [
				{
					id: "semantic",
					method: "textDocument/diagnostic",
					registerOptions: { identifier: "semantic" },
				},
			],
		});
		await server.ask();
		expect(server.pulls).toHaveLength(2);
		const { result, ms } = await server.ask();
		expect(server.pulls).toHaveLength(3);
		expect(result).toBe("deadline-expired");
		expect(ms).toBeGreaterThanOrEqual(BUDGET_MS);
	});

	// Recurrence: a finding stored before the ask read as this ask's answer.
	it.each([
		["an earlier request is open", BUDGET_MS],
		["its budget is used up", 1],
	])(
		"does not let an older stored finding answer an ask that sent nothing: %s",
		async (_name, budgetMs) => {
			const server = await armPullServer([]);
			await server.ask({}, budgetMs);
			const sent = budgetMs === BUDGET_MS ? 1 : 0;
			const publish = async () => {
				await server.peer.sendNotification("textDocument/publishDiagnostics", {
					uri: pathToFileURL(server.file).href,
					diagnostics: FINDING.items,
				});
				await server.drained();
				// The client stores a publish after its quiet window.
				for (let i = 0; i < 100; i += 1) await server.step();
				expect(server.client.getDiagnostics(server.file)).toHaveLength(1);
			};
			await publish();
			expect((await server.ask({}, budgetMs)).result).toBe("deadline-expired");
			// One published after the caller's baseline is the server's own answer.
			expect((await server.ask({ minVersion: 0 }, budgetMs)).result).toBe(
				"answered",
			);
			expect(server.pulls).toHaveLength(sent);
		},
	);
});
