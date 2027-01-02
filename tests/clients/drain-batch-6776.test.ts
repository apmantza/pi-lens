/**
 * #6776: one owner for a drain batch's life on the bus. Recurrence: `start`
 * arrived after autofix had written the file, and an autofix-only or throwing
 * drain never sent `done`, so a listener waited for ever.
 */
import { wireBus } from "../../clients/live-bus-emitter.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CacheManager } from "../../clients/cache-manager.js";
import { resetDegradationLedger } from "../../clients/degradation-ledger.js";
import { _resetForTests as resetBusPublish } from "../../clients/bus-publish.js";
import { _resetFormatEventsPublishForTests } from "../../clients/format-events-publish.js";
import { HOOK_WALL_BUDGET_MS } from "../../clients/hook-budgets.js";
import { normalizeFilePath } from "../../clients/path-utils.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import { handleAgentEnd } from "../../clients/runtime-agent-end.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { setupTestEnvironment } from "./test-utils.js";

let env: ReturnType<typeof setupTestEnvironment>;
let runtime: RuntimeCoordinator;
let events: Array<{ name: string; data: any; disk: string[] }>;
let files: string[];

beforeEach(() => {
	setProjectTrustState("trusted");
	resetDegradationLedger();
	env = setupTestEnvironment("pi-lens-drain-batch-");
	runtime = new RuntimeCoordinator();
	runtime.projectRoot = env.tmpDir;
	fs.writeFileSync(path.join(env.tmpDir, "ruff.toml"), "");
	files = [];
	events = [];
	const record = (name: string, data: unknown) => {
		const disk = files.map((file) => fs.readFileSync(file, "utf-8"));
		events.push({ name, data, disk });
	};
	wireBus(() => record);
});

afterEach(() => {
	vi.useRealTimers();
	resetBusPublish();
	_resetFormatEventsPublishForTests();
	resetProjectTrust();
	env.cleanup();
});

function queue(name: string, ...kinds: Array<"autofix" | "format">): string {
	const filePath = path.join(env.tmpDir, name);
	fs.writeFileSync(filePath, "x=1\n");
	files.push(filePath);
	for (const kind of kinds)
		runtime.deferMutation(filePath, env.tmpDir, "edit", env.tmpDir, kind);
	return filePath;
}

const ruffClient = (fix: (file: string) => void) => ({
	isPythonFile: () => true,
	resolveCommandForFile: async () => ({ command: "ruff" }),
	fixFileAsync: async (file: string) => {
		fix(file);
		return { changed: true, fixed: 1 };
	},
});
const rewrite = (file: string) => fs.writeFileSync(file, "x = 2\n");

const formats = (file: string) => {
	fs.writeFileSync(file, "x = 3\n");
	return Promise.resolve({
		filePath: file,
		formatters: [{ name: "ruff", success: true, changed: true }],
		anyChanged: true,
		allSucceeded: true,
	});
};

function drain(
	extra: Record<string, unknown> = {},
	formatFile: (file: string) => Promise<unknown> = formats,
) {
	return handleAgentEnd({
		ctxCwd: env.tmpDir,
		getFlag: (name: string) => name === "no-lsp",
		notify: () => {},
		dbg: () => {},
		runtime,
		cacheManager: new CacheManager(false),
		ruffClient: ruffClient(rewrite),
		biomeClient: {},
		getFormatService: () => ({ recordRead: () => {}, formatFile }),
		...extra,
	} as unknown as Parameters<typeof handleAgentEnd>[0]);
}

const names = () => events.map((e) => e.name.replace("pilens:", ""));
const done = () => {
	const found = events.filter((e) => e.name === "pilens:format:done");
	expect(found).toHaveLength(1);
	return found[0]!.data;
};
const norm = (file: string) => normalizeFilePath(file);

describe("a drain batch on the bus (#6776)", () => {
	it("announces an autofix-only batch before the write and ends it", async () => {
		const file = queue("a.py", "autofix");
		await drain();
		expect(names()).toEqual(["format:start", "files:touched", "format:done"]);
		expect(events[0]!.disk).toEqual(["x=1\n"]);
		expect(done()).toMatchObject({
			kinds: ["autofix"],
			settled: true,
			paths: [norm(file)],
			files: [norm(file)],
			changed: [norm(file)],
		});
		expect(done()).not.toHaveProperty("autofixFailed");
	});

	it("names the autofix and the format changes in one done", async () => {
		const fixed = queue("a.py", "autofix");
		const formatted = queue("b.py", "format");
		await drain();
		expect(events[0]!.disk).toEqual(["x=1\n", "x=1\n"]);
		expect(names()).toEqual([
			"format:start",
			"files:touched",
			"files:touched",
			"format:done",
		]);
		// The autofix change is announced before the formatters run.
		expect(events[1]!.disk).toEqual(["x = 2\n", "x=1\n"]);
		// `kinds` and `paths` as a format batch always had; `changed` is all.
		expect(done()).toMatchObject({
			kinds: ["format"],
			paths: [norm(formatted)],
			changed: [norm(fixed), norm(formatted)],
		});
	});

	it("reports an autofix that threw as pending, not as a formatter", async () => {
		const file = queue("a.py", "autofix");
		await drain({
			ruffClient: ruffClient(() => {
				throw new Error("the fixer crashed");
			}),
		});
		expect(done()).toMatchObject({
			pending: [norm(file)],
			autofixFailed: [{ path: norm(file), reason: "the fixer crashed" }],
		});
		expect(done()).not.toHaveProperty("failed");
	});

	it("names a fixer that ran and said it failed", async () => {
		const file = queue("a.py", "autofix");
		await drain({
			ruffClient: {
				...ruffClient(rewrite),
				fixFileAsync: async () => ({
					changed: false,
					fixed: 0,
					failed: "ruff: bad config",
				}),
			},
		});
		expect(done()).toMatchObject({
			autofixFailed: [{ path: norm(file), reason: expect.any(String) }],
		});
	});

	it("ends a batch in which nothing is left to do", async () => {
		const file = queue("a.py", "format");
		await drain({ getFlag: (name: string) => name.startsWith("no-") });
		expect(names()).toEqual(["format:start", "format:done"]);
		expect(done()).toMatchObject({ paths: [], files: [norm(file)] });
	});

	it("ends an aborted batch and names what stays queued", async () => {
		const file = queue("a.py", "autofix", "format");
		await drain({ signal: AbortSignal.abort() });
		expect(names()).toEqual(["format:start", "format:done"]);
		expect(done()).toMatchObject({ paths: [], pending: [norm(file)] });
	});

	it("ends a batch whose drain threw", async () => {
		const file = queue("a.py", "autofix");
		await expect(
			drain({
				ruffClient: undefined,
				getAutofixClients: async () => {
					throw new Error("no clients");
				},
			}),
		).rejects.toThrow("no clients");
		expect(names()).toEqual(["format:start", "format:done"]);
		expect(done()).toMatchObject({
			settled: false,
			paths: [norm(file)],
		});
		// The drain took it out of the queue and nothing put it back.
		expect(done()).not.toHaveProperty("pending");
	});

	// Recurrence: `pending` named a file that the retry cap had just dropped.
	it("calls a failed file pending only while the queue holds it", async () => {
		const file = queue("a.py", "format");
		const fails = () =>
			Promise.resolve({
				filePath: file,
				formatters: [{ name: "ruff", success: false, error: "bad config" }],
				anyChanged: false,
				allSucceeded: false,
			});
		await drain({}, fails);
		expect(done()).toMatchObject({
			pending: [norm(file)],
			failed: [{ path: norm(file) }],
		});
		events = [];
		await drain({}, fails);
		expect(done()).toMatchObject({ failed: [{ path: norm(file) }] });
		expect(done()).not.toHaveProperty("pending");
	});

	it("ends once, after the other files, when a formatter passes its budget", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const fixed = queue("a.py", "autofix");
		const slow = queue("slow.py", "format");
		const running = drain({}, () => new Promise(() => {}));
		await vi.advanceTimersByTimeAsync(
			HOOK_WALL_BUDGET_MS.agent_settled + 30_000 + 1,
		);
		await running;
		expect(done()).toMatchObject({
			settled: false,
			paths: [norm(slow)],
			changed: [norm(fixed)],
			pending: [norm(slow)],
		});
		expect(done()).not.toHaveProperty("failed");
	});
});
