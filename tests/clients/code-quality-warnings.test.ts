import * as fs from "node:fs";
import { revivePathKey } from "../../clients/path-types.js";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	appendCodeQualityWarningsHistory,
	buildCodeQualityWarningsReport,
	formatCodeQualityWarningsAdvisory,
	getCodeQualityWarningsHistoryPath,
	recordFromCodeQualityDiagnostic,
} from "../../clients/code-quality-warnings.js";
import { getMaxLogSizeMB } from "../../clients/log-rotation-limits.js";
import { flushAllNdjsonWriters } from "../../clients/ndjson-logger.js";
import type { Diagnostic } from "../../clients/dispatch/types.js";
import { normalizeMapKey } from "../../clients/path-utils.js";
import { removeTempDirSync, setupTestEnvironment } from "./test-utils.js";

function makeQualityWarning(filePath: string): Diagnostic {
	return {
		id: "quality:complexity:10",
		message: "'fn' has cyclomatic complexity 20 — consider breaking it up",
		filePath,
		line: 10,
		column: 1,
		severity: "warning",
		semantic: "warning",
		tool: "high-complexity",
		rule: "high-complexity",
	};
}

describe("code quality warnings", () => {
	it("records non-fixable warning diagnostics", () => {
		const cwd = path.join("tmp", "project");
		const filePath = path.join(cwd, "src", "a.ts");
		const record = recordFromCodeQualityDiagnostic(
			makeQualityWarning(filePath),
			cwd,
		);
		expect(record).toMatchObject({
			tool: "high-complexity",
			rule: "high-complexity",
			category: "maintainability",
			line: 10,
		});
		// #1816: unified onto finding-identity.ts's 12-char hash length (was 10).
		expect(record?.id).toMatch(/^cq:[0-9a-f]{12}$/);
	});

	it("excludes fixable diagnostics that belong in actionable warnings", () => {
		const cwd = path.join("tmp", "project");
		const filePath = path.join(cwd, "src", "a.ts");
		expect(
			recordFromCodeQualityDiagnostic(
				{
					...makeQualityWarning(filePath),
					fixable: true,
					fixSuggestion: "run fixer",
				},
				cwd,
			),
		).toBeUndefined();
	});

	it("reports every row it is given, however far from the edit (#6636)", () => {
		// The dispatcher decides which rows are new. A second filter here, by the
		// edited lines, dropped a warning the edit caused further down.
		const cwd = path.join("tmp", "project");
		const filePath = path.resolve(cwd, "src", "a.ts");
		const near = recordFromCodeQualityDiagnostic(
			makeQualityWarning(filePath),
			cwd,
		);
		const far = recordFromCodeQualityDiagnostic(
			{
				...makeQualityWarning(filePath),
				id: "quality:complexity:100",
				line: 100,
			},
			cwd,
		);
		const report = buildCodeQualityWarningsReport({
			cwd,
			sessionId: "s1",
			turnIndex: 3,
			projectSeqStart: 10,
			projectSeqEnd: 12,
			fileSeqByPath: new Map([[revivePathKey(filePath)!, 2]]),
			warnings: [near!, far!],
		});

		expect(report.summary).toMatchObject({ warnings: 2, files: 1 });
		expect(report).toMatchObject({ projectSeqStart: 10, projectSeqEnd: 12 });
		expect(report.files[0]?.fileSeq).toBe(2);
		expect(report.summary.topRules).toEqual([
			{ rule: "high-complexity", count: 2 },
		]);
		expect(formatCodeQualityWarningsAdvisory(report, cwd)).toContain(
			"Code-quality warnings introduced/touched this turn: 2",
		);
	});

	it("queues warnings to a project history jsonl and rotates it at the threshold (#6382)", async () => {
		const env = setupTestEnvironment("code-quality-history-");
		const previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
		try {
			const cwd = path.join(env.tmpDir, "project");
			const filePath = path.resolve(cwd, "src", "a.ts");
			const warning = recordFromCodeQualityDiagnostic(
				makeQualityWarning(filePath),
				cwd,
			);
			const report = buildCodeQualityWarningsReport({
				cwd,
				sessionId: "s-history",
				turnIndex: 9,
				warnings: [warning!],
			});

			const historyPath = getCodeQualityWarningsHistoryPath(cwd);
			const full = getMaxLogSizeMB() * 1024 * 1024;
			fs.mkdirSync(path.dirname(historyPath), { recursive: true });
			fs.writeFileSync(historyPath, "");
			fs.truncateSync(historyPath, full);

			appendCodeQualityWarningsHistory(cwd, report);
			appendCodeQualityWarningsHistory(cwd, report);
			expect(fs.statSync(historyPath).size).toBe(full);
			await flushAllNdjsonWriters();
			expect(fs.statSync(`${historyPath}.1`).size).toBe(full);
			const entries = fs
				.readFileSync(historyPath, "utf8")
				.trim()
				.split(/\r?\n/)
				.map(
					(line) =>
						JSON.parse(line) as {
							sessionId: string;
							turnIndex: number;
							warningId: string;
						},
				);
			expect(entries).toHaveLength(2);
			expect(entries[0]).toMatchObject({
				sessionId: "s-history",
				turnIndex: 9,
				warningId: warning!.id,
			});
		} finally {
			await flushAllNdjsonWriters();
			if (previousDataDir === undefined) {
				delete process.env.PILENS_DATA_DIR;
			} else {
				process.env.PILENS_DATA_DIR = previousDataDir;
			}
			env.cleanup();
		}
	});

	// #557 audit: writeCodeQualityWarningsReport is safe from the #555/#560
	// stale-write race precisely because it has exactly one caller
	// (handleTurnEnd in clients/runtime-turn.ts), invoked once per turn-end —
	// not once per (potentially concurrent) pipeline run like widget-state.ts's
	// recordDiagnostics was. Pin that single-caller shape here so a future
	// change that adds a second call site (e.g. wiring the write directly into
	// a per-edit pipeline path) trips this test and forces re-examination of
	// whether a WriteOrderingGuard is now needed, rather than silently
	// reintroducing the race.
	it("has exactly one call site for writeCodeQualityWarningsReport (single sequential turn-end caller invariant)", () => {
		const repoRoot = path.resolve(__dirname, "..", "..");
		const searchRoots = ["clients", "tools", "index.ts"];
		const callSites: string[] = [];

		function scan(target: string): void {
			const abs = path.join(repoRoot, target);
			const stat = fs.statSync(abs);
			if (stat.isDirectory()) {
				for (const entry of fs.readdirSync(abs)) {
					if (entry === "node_modules" || entry === "dist") continue;
					scan(path.join(target, entry));
				}
				return;
			}
			if (!abs.endsWith(".ts")) return;
			const content = fs.readFileSync(abs, "utf8");
			if (content.includes("writeCodeQualityWarningsReport(")) {
				callSites.push(target.replace(/\\/g, "/"));
			}
		}
		for (const root of searchRoots) scan(root);

		// One occurrence is the export/definition in code-quality-warnings.ts
		// itself, and exactly one is the call site in runtime-turn.ts.
		expect(callSites.sort()).toEqual(
			["clients/code-quality-warnings.ts", "clients/runtime-turn.ts"].sort(),
		);
	});
});

describe("id path-form stability (#1816 — #533 class swept into the warning stores)", () => {
	// Before #1816, this file's `relativeFile` hashed whichever RAW path form
	// the caller passed — unlike diagnostic-dispositions.ts, which already
	// canonicalized both `cwd` and `filePath` through `normalizeMapKey`. A
	// raw mis-cased path form and its normalizeMapKey'd form of the SAME
	// on-disk file therefore hashed to two DIFFERENT `cq:` ids. Post-#1816,
	// both derive the shared `finding-identity.js` id, so they converge.
	// No persisted-store migration is needed here (unlike
	// actionable-warnings.ts) — see that id builder's own doc comment for why
	// `cq:` ids are ephemeral-per-turn.
	it("computes the same id for a raw mis-cased path form and its normalized form", (ctx) => {
		const projectDir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-cq-id-form-"),
		);
		try {
			const subDirOnDisk = path.join(projectDir, "sub");
			fs.mkdirSync(subDirOnDisk, { recursive: true });
			const fileOnDisk = path.join(subDirOnDisk, "a.ts");
			fs.writeFileSync(fileOnDisk, "function fn() {}\n");

			const rawFile = path.join(projectDir, "SUB", "a.ts");
			// Only aliases on a case-insensitive filesystem. Skip VISIBLY on Linux
			// CI rather than returning, which reports a pass (#2089).
			ctx.skip(
				!fs.existsSync(rawFile),
				"case-sensitive filesystem: SUB/a.ts does not alias sub/a.ts",
			);

			const rawRecord = recordFromCodeQualityDiagnostic(
				makeQualityWarning(rawFile),
				projectDir,
			);
			const normalizedRecord = recordFromCodeQualityDiagnostic(
				makeQualityWarning(normalizeMapKey(fileOnDisk)),
				normalizeMapKey(projectDir),
			);
			expect(rawRecord?.id).toBeDefined();
			expect(rawRecord?.id).toBe(normalizedRecord?.id);
		} finally {
			removeTempDirSync(projectDir);
		}
	});
});
