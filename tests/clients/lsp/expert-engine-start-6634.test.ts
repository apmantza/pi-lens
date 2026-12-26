// flake-shape: in-process-mock — the lsp_rules_refreshed row is outside the getRecentLoggedPhases ring (LAST_PHASE_EXCLUDED) and test mode skips the file sink, so a passed-through logLatency spy is its only reader (#6634)
/**
 * #6634: the publish handler's hold on Expert's empty publish before its first
 * project build ends.
 *
 * The recurrence: Expert 0.2.7 answers an edit during its engine's start with
 * `[]` after 1 to 4 ms, also for a file that does not compile, and the edit read
 * "confirmed clean". The orders come from the real binaries
 * (`tests/fixtures/lsp-wait-measurements/expert-engine-start-6634.json`).
 */
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { logLatency } = vi.hoisted(() => ({ logLatency: vi.fn() }));
vi.mock("../../../clients/latency-logger.js", async (importActual) => ({
	...(await importActual<
		typeof import("../../../clients/latency-logger.js")
	>()),
	logLatency,
}));

import {
	createLSPClient,
	handleNotifyOpen,
	setupIncomingHandlers,
	type LSPDiagnostic,
} from "../../../clients/lsp/client.js";
import {
	answerBacklogForPath,
	publicationCountsForPath,
} from "../../../clients/lsp/diagnostic-evidence.js";
import { SERVER_DIAGNOSTIC_STRATEGIES } from "../../../clients/lsp/wait-policy/strategies.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { simSpawn } from "../../support/sim-lsp-server.js";
import { createMockState } from "./mock-client-state.js";

const FILE = "/project/lib/bad.ex";
const KEY = normalizeMapKey(FILE);
const NOTICE = "Finding Completion Candidates";
const FINDING: LSPDiagnostic = {
	severity: 1,
	message: "undefined function undefined_function/0",
	range: { start: { line: 3, character: 4 }, end: { line: 3, character: 22 } },
};
const { runs } = JSON.parse(
	fs.readFileSync(
		new URL(
			"../../fixtures/lsp-wait-measurements/expert-engine-start-6634.json",
			import.meta.url,
		),
		"utf8",
	),
) as {
	runs: { version: string; start: string; case: string; events: string[] }[];
};

function arm(launchVariant?: "override", serverId = "expert") {
	const emitted: string[] = [];
	const state = createMockState({
		serverId,
		diagnosticEmitter: new EventEmitter(),
		...(launchVariant && { launchVariant }),
	});
	state.diagnosticEmitter.on("diagnostics", (key: string) => emitted.push(key));
	setupIncomingHandlers(state, {});
	const calls = vi.mocked(state.connection.onNotification).mock
		.calls as unknown as Array<[string, (params: unknown) => void]>;
	const send = (method: string, params: unknown) => {
		const handler = calls.find((call) => call[0] === method)?.[1];
		expect(handler, method).toBeDefined();
		handler!(params);
		vi.advanceTimersByTime(500);
	};
	return {
		state,
		emitted,
		publish: (count: number, file = FILE) =>
			send("textDocument/publishDiagnostics", {
				uri: pathToFileURL(file).href,
				diagnostics: Array.from({ length: count }, () => FINDING),
			}),
		begin: (title: unknown) =>
			send("$/progress", { token: 7, value: { kind: "begin", title } }),
		end: () => send("$/progress", { token: 7, value: { kind: "end" } }),
		stored: (file = FILE) =>
			state.evidence.pushDiagnostics.get(normalizeMapKey(file)),
	};
}

describe("Expert's empty publish before its first build ends (#6634)", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		logLatency.mockClear();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("replays every recorded start: nothing is stored before the first compiled answer", () => {
		expect(runs).toHaveLength(71);
		for (const run of runs) {
			const where = [run.version, run.start, run.case].join(" ");
			const expert = arm();
			let compiled = false;
			let held = 0;
			for (const event of run.events) {
				const publish = / PUB (\S+) n=(\d+)/.exec(event);
				if (publish) {
					const file = "/project/lib/" + publish[1];
					const count = Number(publish[2]);
					if (count > 0) compiled = true;
					expert.publish(count, file);
					if (compiled) expect(expert.stored(file), where).toHaveLength(count);
					else {
						held += 1;
						expect(expert.stored(file), where).toBeUndefined();
						expect(expert.emitted, where).toEqual([]);
					}
				}
				const begin = / BEGIN (.*)$/.exec(event);
				if (begin) expert.begin(begin[1]);
				else if (/ END /.test(event)) expert.end();
			}
			expect(compiled, where).toBe(true);
			expect(expert.state.awaitedNotices, where).toBe(1);
			// 0.2.6 publishes nothing during its start, so nothing changes for it.
			expect(held > 0, where).toBe(run.version === "0.2.7");
		}
	});

	it("counts a held publish as the answer to its send, so nothing stays owed", async () => {
		const expert = arm();
		await handleNotifyOpen(expert.state, FILE, "a", "elixir", false, true);
		expert.publish(0);
		expect(publicationCountsForPath(expert.state, KEY)).toEqual({
			sent: 1,
			published: 1,
		});
	});

	it.each([undefined, "override"] as const)(
		"takes an empty publish as the answer after the notice (%s)",
		(variant) => {
			const expert = arm(variant);
			expert.publish(0);
			expect(expert.stored()).toBeUndefined();
			expert.begin(NOTICE);
			expert.publish(0);
			expect(expert.stored()).toEqual([]);
			expect(expert.emitted).toEqual([KEY]);
			expect(answerBacklogForPath(expert.state, KEY).unattributed).toBe(false);
		},
	);

	// Recurrence: a looser match releases the hold before the build, on titles
	// that carry the project's name or on none at all.
	it.each([
		"[p] Starting engine node",
		"[p] Preparing engine",
		"Indexing source code",
		"Building p",
		"Building " + NOTICE,
		NOTICE.toLowerCase(),
		undefined,
	])("keeps holding after a progress titled %s", (title) => {
		const expert = arm();
		expert.begin(title);
		expert.end();
		expert.publish(0);
		expect(expert.stored()).toBeUndefined();
	});

	it("takes a finding at any time", () => {
		const expert = arm();
		expert.publish(1);
		expect(expert.stored()).toHaveLength(1);
		expect(expert.emitted).toEqual([KEY]);
	});

	// Recurrence: the fix of a syntax error during the start withdrew it, and the
	// empty set read confirmed clean while a compile error was still unseen.
	it("withdraws a stored finding before the notice and confirms nothing", () => {
		const expert = arm();
		expert.publish(1);
		expert.publish(0);
		expect(expert.stored()).toEqual([]);
		expect(answerBacklogForPath(expert.state, KEY).unattributed).toBe(true);
	});

	it("holds again in a restarted server, which is a new client", () => {
		const first = arm();
		first.begin(NOTICE);
		const second = arm();
		second.publish(0);
		expect(second.stored()).toBeUndefined();
	});

	it("reports the held publishes once, however often the notice repeats", () => {
		const expert = arm();
		expert.publish(0);
		expert.publish(0, "/project/lib/good.ex");
		// Every build sends the title again.
		expert.begin(NOTICE);
		expert.end();
		expert.begin(NOTICE);
		const rows = logLatency.mock.calls
			.map(([row]) => row as { phase?: string; metadata?: unknown })
			.filter((row) => row.phase === "lsp_rules_refreshed");
		expect(rows.map((row) => row.metadata)).toEqual([
			{ serverId: "expert", rebaselinedPaths: 0, heldEmptyPublishes: 2 },
		]);
		expect(expert.state.awaitedNotices).toBe(1);
	});

	// Recurrence: opengrep names no title, so a progress without one matched it
	// and released its own hold. Its clear before the rules is a scan's answer.
	it("leaves opengrep's hold and clear as they are", () => {
		const opengrep = arm(undefined, "opengrep");
		opengrep.begin(undefined);
		opengrep.publish(0);
		expect(opengrep.stored()).toBeUndefined();
		opengrep.publish(1);
		opengrep.publish(0);
		expect(opengrep.stored()).toEqual([]);
		expect(answerBacklogForPath(opengrep.state, KEY).unattributed).toBe(false);
	});

	it("is the only server that waits for a progress title", () => {
		const marked = Object.entries(SERVER_DIAGNOSTIC_STRATEGIES).filter(
			([, strategy]) =>
				strategy.emptyUntilRefreshed?.notice === "$/progress" ||
				strategy.emptyUntilRefreshed?.progressTitle !== undefined,
		);
		expect(marked.map(([id]) => id)).toEqual(["expert"]);
	});
});

// Recurrence: Expert sends no progress to a client that does not announce it,
// and the hold would then never end.
it.each([
	["expert", undefined, true],
	["expert", "override", true],
	["opengrep", undefined, undefined],
] as const)(
	"%s (%s) is told that the client reads progress: %s",
	async (serverId, launchVariant, announced) => {
		let params: any;
		const sim = simSpawn(() => {}, { onInitialize: (p) => (params = p) });
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6634-"));
		const client = await createLSPClient({
			serverId,
			process: (await sim.spawn()).process,
			root,
			...(launchVariant && { launchVariant }),
		});
		try {
			expect(params.capabilities.window.workDoneProgress).toBe(announced);
		} finally {
			await client.shutdown();
			sim.dispose();
			fs.rmSync(root, { recursive: true, force: true });
		}
	},
);
