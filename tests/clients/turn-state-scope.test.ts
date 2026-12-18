// flake-shape: in-process-mock — the pipeline double returns the immediate/deferred autofix verdict this suite observes.
/**
 * #6296 slice 2: the per-turn collections on the coordinator's turn-state
 * cell belong to the session scope that owns them:
 * - `_writtenThisTurn` / `_autofixDemotedThisTurn`: a concurrent secondary's
 *   tool_result must not observe or demote the primary's write-to-edit state;
 * - `_reportedThisTurn`: a secondary's tool_result must not write into the
 *   primary's set;
 * - `_cutAdvisoryItems`: a secondary's turn-end parking must not evict the
 *   primary's parked lane, and the primary's reset must keep a live
 *   secondary's parked lane.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CacheManager } from "../../clients/cache-manager.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import {
	flushDebouncedToolResults,
	handleToolResult,
} from "../../clients/runtime-tool-result.js";
import {
	beginScope,
	bindSessionId,
	retireScope,
	type SessionScope,
} from "../../clients/session-scope.js";
import { setupTestEnvironment } from "./test-utils.js";

vi.mock("../../clients/pipeline.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../clients/pipeline.js")>();
	return { ...actual, runPipeline: vi.fn() };
});

const EMPTY_RESULT = {
	output: "",
	hasBlockers: false,
	isError: false,
	fileModified: false,
	checkedClean: false,
};

describe("#6296 slice 2 turn state belongs to its session scope", () => {
	let env: ReturnType<typeof setupTestEnvironment>;
	let runtime: RuntimeCoordinator;
	let cacheManager: CacheManager;
	let secondary: SessionScope;
	let contentSeq = 0;
	let previousDebounce: string | undefined;

	beforeEach(async () => {
		previousDebounce = process.env.PI_LENS_TOOL_RESULT_DEBOUNCE_MS;
		process.env.PI_LENS_TOOL_RESULT_DEBOUNCE_MS = "0";
		env = setupTestEnvironment("pi-lens-6296-s2-");
		runtime = new RuntimeCoordinator();
		runtime.projectRoot = env.tmpDir;
		runtime.setTelemetryIdentity({ sessionId: "primary-session" });
		cacheManager = new CacheManager(false);
		secondary = beginScope({ role: "secondary" });
		bindSessionId(secondary, "secondary-session");
		const { runPipeline } = await import("../../clients/pipeline.js");
		vi.mocked(runPipeline).mockReset();
		vi.mocked(runPipeline).mockResolvedValue(EMPTY_RESULT);
	});

	afterEach(async () => {
		await flushDebouncedToolResults();
		if (previousDebounce === undefined)
			delete process.env.PI_LENS_TOOL_RESULT_DEBOUNCE_MS;
		else process.env.PI_LENS_TOOL_RESULT_DEBOUNCE_MS = previousDebounce;
		retireScope(secondary, "test");
		env.cleanup();
	});

	function newContent(): string {
		contentSeq += 1;
		return `export const v${contentSeq} = ${contentSeq};\n`;
	}

	async function toolResult(
		role: "primary" | "secondary",
		toolName: "write" | "edit",
		filePath: string,
	): Promise<void> {
		const content = newContent();
		fs.writeFileSync(filePath, content);
		const scope = role === "primary" ? runtime.sessionScope : secondary;
		await handleToolResult({
			event: {
				toolName,
				input:
					toolName === "write"
						? { path: filePath, content }
						: { path: filePath },
				content: [{ type: "text", text: "ok" }],
			},
			getFlag: (name: string) => name === "no-lsp" || name === "no-complexity",
			dbg: () => {},
			runtime,
			cacheManager,
			biomeClient: {},
			ruffClient: {},
			testRunnerClient: {},
			resetLSPService: () => {},
			agentBehaviorRecord: () => [],
			formatBehaviorWarnings: () => "",
			sessionId: role === "primary" ? "primary-session" : "secondary-session",
			advisoryScope: scope.capture(),
		} as unknown as Parameters<typeof handleToolResult>[0]);
	}

	async function autofixModes(): Promise<string[]> {
		const { runPipeline } = await import("../../clients/pipeline.js");
		return vi
			.mocked(runPipeline)
			.mock.calls.map((call) => call[0].autofixMode ?? "");
	}

	it("keeps a primary write out of the secondary's write-to-edit transition", async () => {
		const file = path.join(env.tmpDir, "written.ts");
		await toolResult("primary", "write", file);
		await toolResult("secondary", "edit", file);
		await toolResult("secondary", "write", file);
		expect(await autofixModes()).toEqual([
			"immediate",
			"deferred",
			"immediate",
		]);
	});

	it("keeps a primary's autofix demotion out of the secondary's writes", async () => {
		const file = path.join(env.tmpDir, "demoted.ts");
		await toolResult("primary", "write", file);
		await toolResult("primary", "edit", file);
		await toolResult("secondary", "write", file);
		expect(await autofixModes()).toEqual([
			"immediate",
			"deferred",
			"immediate",
		]);
	});

	it("keeps a secondary's tool_result out of the primary's reportedThisTurn", async () => {
		const primaryFile = path.join(env.tmpDir, "primary.ts");
		const secondaryFile = path.join(env.tmpDir, "secondary-file.ts");
		await toolResult("primary", "write", primaryFile);
		await toolResult("secondary", "write", secondaryFile);
		expect(
			[...runtime.reportedThisTurn].map((file) => path.basename(file)),
		).toEqual(["primary.ts"]);
	});

	it("keeps a secondary's parked lanes from evicting the primary's", () => {
		const primaryLane = "knip:root:blocker";
		runtime.parkCutAdvisoryItems(
			primaryLane,
			["primary-item"],
			runtime.sessionScope,
		);
		for (let i = 0; i < 16; i += 1)
			runtime.parkCutAdvisoryItems(`secondary-lane-${i}`, [i], secondary);
		expect(
			runtime.takeCutAdvisoryItems(primaryLane, runtime.sessionScope),
		).toEqual(["primary-item"]);
	});

	it("keeps a live secondary's parked lane across the primary's reset", () => {
		runtime.parkCutAdvisoryItems(
			"knip:root:blocker",
			["secondary-item"],
			secondary,
		);
		runtime.resetForSession();
		expect(
			runtime.takeCutAdvisoryItems("knip:root:blocker", secondary),
		).toEqual(["secondary-item"]);
	});
});
