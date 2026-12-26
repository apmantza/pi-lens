import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDiagnosticLogger } from "../../../clients/diagnostic-logger.js";
import { FactStore } from "../../../clients/dispatch/fact-store.js";
import { deltaBaselineFactKey } from "../../../clients/dispatch/dispatcher.js";
import { runAstGrepWarningScan } from "../../../clients/dispatch/integration.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { getGlobalPiLensLogDir } from "../../../clients/probe-home-state.js";
import { setupTestEnvironment } from "../test-utils.js";

const pi = { getFlag: () => false };

describe("ast-grep warning scan runner identity (#4312)", () => {
	let env: ReturnType<typeof setupTestEnvironment>;

	beforeEach(() => {
		env = setupTestEnvironment("pi-lens-warning-scan-id-");
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
	});

	afterEach(async () => {
		await getDiagnosticLogger().flush();
		vi.unstubAllEnvs();
		env.cleanup();
	});

	async function scan(
		extension: string,
		facts = new FactStore(),
	): Promise<Record<string, unknown>[]> {
		const filePath = path.join(env.tmpDir, `sample.${extension}`);
		// The real bundled enforce-node-protocol rule has warning severity.
		fs.writeFileSync(filePath, 'import fs from "fs";\nexport const x = fs;\n');
		const context = {
			model: "test",
			sessionId: path.basename(env.tmpDir),
			turnIndex: 0,
			writeIndex: 0,
		};
		await runAstGrepWarningScan(filePath, env.tmpDir, pi, context, facts);

		const logFile = path.join(
			getGlobalPiLensLogDir(),
			"logs",
			`${new Date().toISOString().slice(0, 10)}.jsonl`,
		);
		await getDiagnosticLogger().flush();
		return (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>)
			.filter((entry) => entry.sessionId === context.sessionId);
	}

	it("writes a seeded warning to diagnostic history through real dispatch", async () => {
		// #4312: an unregistered runner id silently selected no runner.
		const entries = await scan("ts");
		expect(entries).toContainEqual(
			expect.objectContaining({
				tool: "ast-grep-napi",
				ruleId: "enforce-node-protocol",
				severity: "warning",
				shownInline: false,
				shownToAgent: false,
			}),
		);
	});

	// Recurrence (#6636): the scan runs 2 s after a write and stored its own rows
	// as the file's delta snapshot, so the next edit told every other tool's old
	// warning as new.
	it("leaves the delta snapshot of the last write alone", async () => {
		const facts = new FactStore();
		const key = deltaBaselineFactKey(
			normalizeMapKey(path.join(env.tmpDir, "sample.ts")),
		);
		const snapshot = [{ id: "ts:6385", tool: "lsp", message: "old" }];
		facts.setBoundedSessionFact(key, snapshot);

		expect(await scan("ts", facts)).not.toEqual([]);
		expect(facts.getBoundedSessionFact(key)).toBe(snapshot);
	});

	it("leaves non-jsts files out of the warning scan", async () => {
		expect(await scan("txt")).toEqual([]);
	});
});
