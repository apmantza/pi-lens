/**
 * #5997: `CacheManager.inspectCacheDetail` and the commit gate's write of a
 * damaged `turn-end-findings` record.
 *
 * The tier-2 witness (`tests/index-5997-damaged-gate-record.test.ts`) drives
 * the whole path through a pi session. This file holds the table the session
 * cannot cheaply reach: the meta file's states beside the data file's, the
 * rows each fault leaves, and a write that is not a clean verdict.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type CacheInspection,
	CacheManager,
} from "../../clients/cache-manager.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { getProjectDataDir } from "../../clients/file-utils.js";
import {
	evaluateGitGuard,
	syncGitGuardRecord,
} from "../../clients/git-guard.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { setupTestEnvironment } from "./test-utils.js";

const canChmod = process.platform !== "win32" && process.getuid?.() !== 0;
const DAY_MS = 86_400_000;

let env: ReturnType<typeof setupTestEnvironment>;
beforeEach(() => {
	env = setupTestEnvironment("pi-lens-cache-detail-5997-");
	resetDegradationLedger();
});
afterEach(() => {
	env.cleanup();
});

function files(): { data: string; meta: string } {
	const dir = path.join(getProjectDataDir(env.tmpDir), "cache");
	return {
		data: path.join(dir, "turn-end-findings.json"),
		meta: path.join(dir, "turn-end-findings.meta.json"),
	};
}

function validRecord(): Record<string, unknown> {
	return {
		content: "x",
		hasBlockers: true,
		blockerContent: "src/a.ts: 🔴 STOP",
		blockingFiles: ["src/a.ts"],
		affectedFiles: ["src/a.ts"],
		sessionId: "an-earlier-session",
		projectSeqStart: 0,
		projectSeqEnd: 1,
		fileSeqByPath: {},
		fileContentHashes: {},
	};
}

function faultRows(): number {
	return (
		getDegradationSummary().find((g) => g.kind === "own-store-unreadable")
			?.count ?? 0
	);
}

type FileState =
	| "valid"
	| "truncated"
	| "blank"
	| "array"
	| "eacces"
	| "a day old"
	| "future"
	| "bad stamp";

function applyState(
	which: "data" | "meta",
	state: FileState,
	restores: Array<() => void>,
): void {
	const file = files()[which];
	const write = (text: string) => fs.writeFileSync(file, text);
	switch (state) {
		case "valid":
			return;
		case "truncated":
			return write('{"timestamp":"2026-');
		case "blank":
			return write("");
		case "array":
			return write("[1,2]");
		case "eacces":
			fs.chmodSync(file, 0o000);
			restores.push(() => fs.chmodSync(file, 0o600));
			return;
		case "a day old":
			return write(
				JSON.stringify({ timestamp: new Date(Date.now() - DAY_MS) }),
			);
		case "future":
			return write(
				JSON.stringify({ timestamp: new Date(Date.now() + DAY_MS) }),
			);
		case "bad stamp":
			return write('{"timestamp":"not a date"}');
	}
}

describe("inspectCacheDetail: both record files, kinded (#5997)", () => {
	// RECURRENCE GUARDED: #5997. The inspection read both files through one
	// reader that folded every failure to `undefined`, so a mode-000 file read
	// as `malformed`, and the data file's own state was lost whenever the meta
	// answered first.
	const cases: Array<
		[string, FileState, FileState, CacheInspection, string | undefined, number]
	> = [
		["both valid", "valid", "valid", "fresh", undefined, 0],
		["data truncated", "valid", "truncated", "malformed", "unparseable", 1],
		["data blank", "valid", "blank", "malformed", "unparseable", 1],
		["data parses, any shape", "valid", "array", "fresh", undefined, 0],
		["meta unparseable", "truncated", "valid", "malformed", undefined, 1],
		["meta stamp not a date", "bad stamp", "valid", "malformed", undefined, 0],
		["meta in the future", "future", "valid", "malformed", undefined, 0],
		// The data file's own fault is known whatever the meta says.
		[
			"meta unparseable, data truncated",
			"truncated",
			"truncated",
			"malformed",
			"unparseable",
			2,
		],
		[
			"meta stamp not a date, data truncated",
			"bad stamp",
			"truncated",
			"malformed",
			"unparseable",
			1,
		],
	];
	it.each(cases)("%s", (_label, meta, data, inspection, dataFault, rows) => {
		new CacheManager(false).writeCache(
			"turn-end-findings",
			validRecord(),
			env.tmpDir,
		);
		const restores: Array<() => void> = [];
		try {
			applyState("meta", meta, restores);
			applyState("data", data, restores);
			const cache = new CacheManager(false);
			const read = cache.inspectCacheDetail("turn-end-findings", env.tmpDir);
			expect(read.inspection).toBe(inspection);
			expect(read.dataFault).toBe(dataFault);
			expect(cache.inspectCache("turn-end-findings", env.tmpDir)).toBe(
				inspection,
			);
			// One row per damaged file per session, however often it is read.
			expect(faultRows()).toBe(rows);
		} finally {
			for (const restore of restores) restore();
		}
	});

	it("a day-old meta over an unparseable data file is stale and still names the data fault", () => {
		new CacheManager(false).writeCache(
			"turn-end-findings",
			validRecord(),
			env.tmpDir,
		);
		const restores: Array<() => void> = [];
		applyState("meta", "a day old", restores);
		applyState("data", "truncated", restores);
		const read = new CacheManager(false).inspectCacheDetail(
			"turn-end-findings",
			env.tmpDir,
			60_000,
		);
		expect({ ...read }).toEqual({
			inspection: "stale",
			dataFault: "unparseable",
		});
	});

	it.skipIf(!canChmod)(
		"a mode-000 data file is unreadable, apart from one that does not parse",
		() => {
			new CacheManager(false).writeCache(
				"turn-end-findings",
				validRecord(),
				env.tmpDir,
			);
			const restores: Array<() => void> = [];
			try {
				applyState("data", "eacces", restores);
				const read = new CacheManager(false).inspectCacheDetail(
					"turn-end-findings",
					env.tmpDir,
				);
				expect({ ...read }).toEqual({
					inspection: "unreadable",
					dataFault: "unreadable",
				});
				expect(faultRows()).toBe(1);
			} finally {
				for (const restore of restores) restore();
			}
		},
	);

	it.skipIf(!canChmod)(
		"a cache directory with no search bit reads its data file as unreadable",
		() => {
			// RECURRENCE GUARDED: #5997 review r1 F4. The failed stat of the data file
			// carried no fault, so the repair text for an unreadable record never
			// reached this directory.
			new CacheManager(false).writeCache(
				"turn-end-findings",
				validRecord(),
				env.tmpDir,
			);
			const cacheDir = path.dirname(files().data);
			const mode = fs.statSync(cacheDir).mode & 0o777;
			fs.chmodSync(cacheDir, 0o000);
			try {
				const read = new CacheManager(false).inspectCacheDetail(
					"turn-end-findings",
					env.tmpDir,
				);
				expect({ ...read }).toEqual({
					inspection: "unreadable",
					dataFault: "unreadable",
				});
			} finally {
				fs.chmodSync(cacheDir, mode);
			}
		},
	);

	it.skipIf(!canChmod)(
		"a mode-000 meta file is unreadable and says nothing of the data",
		() => {
			new CacheManager(false).writeCache(
				"turn-end-findings",
				validRecord(),
				env.tmpDir,
			);
			const restores: Array<() => void> = [];
			try {
				applyState("meta", "eacces", restores);
				const read = new CacheManager(false).inspectCacheDetail(
					"turn-end-findings",
					env.tmpDir,
				);
				expect({ ...read }).toEqual({ inspection: "unreadable" });
			} finally {
				for (const restore of restores) restore();
			}
		},
	);
});

describe("syncGitGuardRecord on an unparseable record (#5997)", () => {
	// RECURRENCE GUARDED: #5997. Only a CLEAN write observes anything about the
	// record's blockers (AGENTS.md shape 10): the commit gate's own retire
	// resyncs and a write with no verdict must leave a damaged record and its
	// refusal alone, or the gate would allow a commit on a record it never read.
	function runtime(): RuntimeCoordinator {
		const coordinator = new RuntimeCoordinator();
		coordinator.projectRoot = env.tmpDir;
		coordinator.setTelemetryIdentity({ sessionId: "session-A" });
		return coordinator;
	}

	function damage(bytes: string): void {
		// The record's blocker names a file that exists: another session's section
		// of a deleted file is dropped by any write, which is not what this tests.
		fs.mkdirSync(path.join(env.tmpDir, "src"), { recursive: true });
		fs.writeFileSync(path.join(env.tmpDir, "src", "a.ts"), "const a = 1;\n");
		new CacheManager(false).writeCache(
			"turn-end-findings",
			validRecord(),
			env.tmpDir,
		);
		fs.writeFileSync(files().data, bytes);
	}

	const edited = path.join("src", "b.ts");

	it("replaces the record on a clean write, and the gate then has no record", () => {
		damage('{"content":"x","hasBl');
		const cache = new CacheManager(false);
		const session = runtime();
		expect(evaluateGitGuard(session, cache, env.tmpDir).reason).toContain(
			"(cache_malformed)",
		);
		// An earlier write with no verdict latched the unknown state; the clean
		// write that replaces the record owns that latch too.
		syncGitGuardRecord(session, cache, env.tmpDir, edited, "session", false);
		expect(evaluateGitGuard(session, cache, env.tmpDir).block).toBe(true);
		syncGitGuardRecord(session, cache, env.tmpDir, edited, "session", true);
		expect(fs.existsSync(files().data)).toBe(false);
		expect(evaluateGitGuard(session, cache, env.tmpDir)).toEqual({
			block: false,
		});
		expect(faultRows()).toBe(1);
	});

	it.each([
		["a write with no whole-file verdict", edited, false],
		["a resync with no edited file", undefined, false],
	])("%s leaves the record and the refusal", (_label, file, clean) => {
		damage('{"content":"x","hasBl');
		const before = fs.readFileSync(files().data, "utf-8");
		const cache = new CacheManager(false);
		const session = runtime();
		syncGitGuardRecord(session, cache, env.tmpDir, file, "session", clean);
		expect(fs.readFileSync(files().data, "utf-8")).toBe(before);
		const refusal = evaluateGitGuard(session, cache, env.tmpDir);
		expect(refusal.block).toBe(true);
		expect(refusal.reason).toContain("(cache_malformed)");
	});

	it.each([
		[
			"a parsed value with a wrong-typed field",
			() =>
				fs.writeFileSync(
					files().data,
					JSON.stringify({ ...validRecord(), sessionId: 7 }),
				),
		],
		["a parsed non-object", () => fs.writeFileSync(files().data, "[1,2]")],
		[
			"a readable record whose meta does not parse",
			() => fs.writeFileSync(files().meta, '{"timestamp":"2026-'),
		],
	])("leaves %s on a clean write: it may hold a blocker", (_label, harm) => {
		damage(JSON.stringify(validRecord()));
		harm();
		const before = fs.readFileSync(files().data, "utf-8");
		const cache = new CacheManager(false);
		const session = runtime();
		syncGitGuardRecord(session, cache, env.tmpDir, edited, "session", true);
		expect(fs.readFileSync(files().data, "utf-8")).toBe(before);
		expect(evaluateGitGuard(session, cache, env.tmpDir).block).toBe(true);
	});

	it.skipIf(!canChmod)(
		"leaves an unreadable record on a clean write and latches cache_unreadable",
		() => {
			damage(JSON.stringify(validRecord()));
			const before = fs.readFileSync(files().data, "utf-8");
			fs.chmodSync(files().data, 0o000);
			try {
				const cache = new CacheManager(false);
				const session = runtime();
				syncGitGuardRecord(session, cache, env.tmpDir, edited, "session", true);
				const refusal = evaluateGitGuard(session, cache, env.tmpDir);
				expect(refusal.block).toBe(true);
				expect(refusal.reason).toContain("(cache_unreadable)");
				expect(refusal.reason).toContain("turn-end-findings.json");
				// The repair names the permissions or encoding to fix, not a write.
				expect(refusal.reason).toContain(
					"Fix the permissions or encoding of the unreadable file",
				);
				fs.chmodSync(files().data, 0o600);
				expect(fs.readFileSync(files().data, "utf-8")).toBe(before);
			} finally {
				fs.chmodSync(files().data, 0o600);
			}
		},
	);
});
