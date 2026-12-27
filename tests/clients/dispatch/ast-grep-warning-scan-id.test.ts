import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDiagnosticLogger } from "../../../clients/diagnostic-logger.js";
import { FactStore } from "../../../clients/dispatch/fact-store.js";
import { deltaBaselineFactKey } from "../../../clients/dispatch/dispatcher.js";
import { earlierLookFactKey } from "../../../clients/dispatch/earlier-look.js";
import { runAstGrepWarningScan } from "../../../clients/dispatch/integration.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { getGlobalPiLensLogDir } from "../../../clients/probe-home-state.js";
import { readNdjsonRows } from "../../support/ndjson-rows.js";
import { setupTestEnvironment } from "../test-utils.js";

const pi = { getFlag: () => false };

function astGrepLook() {
	return {
		runnerIds: new Set(["ast-grep-napi"]),
		serverIds: new Set<string>(),
		silentServerIds: new Set<string>(),
	};
}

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
		const facts = new FactStore();
		facts.setBoundedSessionFact(
			earlierLookFactKey(normalizeMapKey(path.join(env.tmpDir, "sample.ts"))),
			astGrepLook(),
		);
		const entries = await scan("ts", facts);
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
		const normalized = normalizeMapKey(path.join(env.tmpDir, "sample.ts"));
		const key = deltaBaselineFactKey(normalized);
		const snapshot = [{ id: "ts:6385", tool: "lsp", message: "old" }];
		facts.setBoundedSessionFact(key, snapshot);
		facts.setBoundedSessionFact(earlierLookFactKey(normalized), astGrepLook());

		expect(await scan("ts", facts)).not.toEqual([]);
		expect(facts.getBoundedSessionFact(key)).toBe(snapshot);
	});

	it("logs only a warning the snapshot does not hold, and keeps the snapshot and look", async () => {
		const facts = new FactStore();
		const filePath = path.join(env.tmpDir, "sample.ts");
		const normalized = normalizeMapKey(filePath);
		const snapshotKey = deltaBaselineFactKey(normalized);
		const lookKey = earlierLookFactKey(normalized);
		const look = astGrepLook();
		facts.setBoundedSessionFact(lookKey, look);
		fs.writeFileSync(filePath, 'import fs from "fs";\nexport const x = fs;\n');

		const logFile = path.join(
			getGlobalPiLensLogDir(),
			"logs",
			`${new Date().toISOString().slice(0, 10)}.jsonl`,
		);
		async function loggedRows(sessionId: string) {
			await getDiagnosticLogger().flush();
			const read = readNdjsonRows(logFile);
			expect(read.skipped).toBe(0);
			return read.rows.filter((entry) => entry.sessionId === sessionId);
		}

		const seedContext = {
			model: "test",
			sessionId: "warning-scan-seed",
			turnIndex: 0,
			writeIndex: 0,
		};
		await runAstGrepWarningScan(
			filePath,
			env.tmpDir,
			{ getFlag: (flag: string) => flag === "no-delta" },
			seedContext,
			facts,
		);
		const [logged] = await loggedRows(seedContext.sessionId);
		expect(logged).toMatchObject({
			tool: "ast-grep-napi",
			ruleId: "enforce-node-protocol",
			line: 1,
		});
		const snapshot = [
			{
				id: `ast-grep-napi-${logged.line}-${logged.ruleId}`,
				tool: logged.tool as string,
				rule: logged.ruleId as string,
				message: logged.message as string,
				severity: logged.severity as string,
				semantic: "warning" as const,
				filePath: normalized,
				line: logged.line as number,
				column: logged.column as number,
			},
		];
		facts.setBoundedSessionFact(snapshotKey, snapshot);

		const oldContext = {
			model: "test",
			sessionId: "warning-scan-old",
			turnIndex: 0,
			writeIndex: 0,
		};
		await runAstGrepWarningScan(filePath, env.tmpDir, pi, oldContext, facts);
		expect(await loggedRows(oldContext.sessionId)).toEqual([]);
		expect(facts.getBoundedSessionFact(snapshotKey)).toBe(snapshot);
		expect(facts.getBoundedSessionFact(lookKey)).toBe(look);

		fs.appendFileSync(filePath, 'import os from "os";\nexport const y = os;\n');
		// A write's dispatch re-derives the file content before this scan runs.
		facts.deleteFileFact(normalized, "file.content");
		const newContext = {
			model: "test",
			sessionId: "warning-scan-new",
			turnIndex: 0,
			writeIndex: 0,
		};
		await runAstGrepWarningScan(filePath, env.tmpDir, pi, newContext, facts);
		const fresh = await loggedRows(newContext.sessionId);
		expect(fresh).toHaveLength(1);
		expect(fresh[0]).toMatchObject({
			ruleId: "enforce-node-protocol",
			line: 3,
		});
		expect(facts.getBoundedSessionFact(snapshotKey)).toBe(snapshot);
		expect(facts.getBoundedSessionFact(lookKey)).toBe(look);
	});

	it("logs every warning with delta off and leaves the snapshot alone", async () => {
		const facts = new FactStore();
		const normalized = normalizeMapKey(path.join(env.tmpDir, "sample.ts"));
		const snapshotKey = deltaBaselineFactKey(normalized);
		const snapshot = [
			{ id: "old", tool: "lsp", message: "old", filePath: normalized },
		];
		facts.setBoundedSessionFact(snapshotKey, snapshot);
		fs.writeFileSync(
			path.join(env.tmpDir, "sample.ts"),
			'import fs from "fs";\nexport const x = fs;\n',
		);
		const context = {
			model: "test",
			sessionId: "warning-scan-no-delta",
			turnIndex: 0,
			writeIndex: 0,
		};
		await runAstGrepWarningScan(
			path.join(env.tmpDir, "sample.ts"),
			env.tmpDir,
			{ getFlag: (flag: string) => flag === "no-delta" },
			context,
			facts,
		);
		await getDiagnosticLogger().flush();
		const logFile = path.join(
			getGlobalPiLensLogDir(),
			"logs",
			`${new Date().toISOString().slice(0, 10)}.jsonl`,
		);
		const read = readNdjsonRows(logFile);
		expect(read.skipped).toBe(0);
		expect(
			read.rows.filter((entry) => entry.sessionId === context.sessionId),
		).toHaveLength(1);
		expect(facts.getBoundedSessionFact(snapshotKey)).toBe(snapshot);
	});

	it("leaves non-jsts files out of the warning scan", async () => {
		expect(await scan("txt")).toEqual([]);
	});
});
