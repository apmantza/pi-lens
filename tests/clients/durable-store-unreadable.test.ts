/**
 * #5983: an unreadable or corrupt gate store was read as empty and the next
 * commit overwrote it, so every earlier mark was lost and nothing recorded it.
 *
 * Both gate stores that commit through `commitDurableStore` run the same
 * fixture matrix through their production writer: the diagnostic-disposition
 * store through the real `lens_diagnostic_mark` tool, the actionable-warning
 * suppression store through the real `buildActionableWarningsReport`. Each
 * broken state must (a) leave the file's bytes alone, (b) apply none of its
 * marks, (c) record one `own-store-unreadable` row per store per session,
 * naming the fault the one own-store read (`readOwnJson`, #1741) answered,
 * however many reads and commits meet it.
 *
 * Recurrence these guard: the audit probe (seed 5 marks, break the store,
 * mark one more) ended at `persisted 1`, findings 0-4 shown again, ledger `[]`.
 * The #1741 rows guard the opposite error: a store saved with a UTF-8 BOM, or
 * written by an older release, refused as broken (#5993's accepted p3).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	buildActionableWarningsReport,
	recordFromDispatchDiagnostic,
} from "../../clients/actionable-warnings.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	_resetDeferredForTests,
	_resetStateCacheForTests,
	_setDispositionStatForTests,
	applyDispositions,
	hasAnyDispositionMarks,
} from "../../clients/diagnostic-dispositions.js";
import type { Diagnostic } from "../../clients/dispatch/types.js";
import * as stores from "../../clients/durable-store.js";
import {
	commitDurableStore,
	commitDurableStoreAsync,
} from "../../clients/durable-store.js";
import { getProjectDataDir } from "../../clients/file-utils.js";
import { createLensDiagnosticMarkTool } from "../../tools/lens-diagnostic-mark.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import { removeTempDirSync } from "./test-utils.js";

const SEEDED = [0, 1, 2];
const BOM = "﻿";
const FILE_LINES = Array.from({ length: 8 }, (_, i) => `line ${i}`);
const FILE_TEXT = FILE_LINES.join("\n");

let tmpDir: string;
let previousDataDir: string | undefined;

beforeEach(async () => {
	tmpDir = fs.realpathSync.native(
		fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-store-5983-")),
	);
	previousDataDir = process.env.PILENS_DATA_DIR;
	process.env.PILENS_DATA_DIR = path.join(tmpDir, "data");
	_resetDeferredForTests();
	_resetStateCacheForTests();
	_setDispositionStatForTests(null);
	resetDegradationLedger();
	await installLspServiceDouble({ supportsLSP: () => false });
	fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
	fs.writeFileSync(path.join(tmpDir, "src", "a.ts"), FILE_TEXT);
});

afterEach(() => {
	vi.restoreAllMocks();
	_setDispositionStatForTests(null);
	if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
	else process.env.PILENS_DATA_DIR = previousDataDir;
	removeTempDirSync(tmpDir);
});

function ledgerRows(): { count: number; reasons: string[] } {
	const group = getDegradationSummary().find(
		(g) => g.kind === "own-store-unreadable",
	);
	return {
		count: group?.count ?? 0,
		reasons: (group?.latestReasons ?? []).map((r) => r.reason),
	};
}

/** A store state the matrix can put a seeded store into. */
interface BrokenState {
	name: string;
	/** The fault the kernel answers, which leads the ledger row's reason. */
	fault: "unreadable" | "unparseable" | "wrong-shape";
	/**
	 * Replaces the store at `p`, whose valid bytes are `valid`, and returns what
	 * `snapshot` must read once the state's own repair (if any) has run, so the
	 * test can prove the refusal left it byte for byte.
	 */
	apply(p: string, valid: string): string;
	/** The state is only reachable on this host. */
	available?: () => boolean;
	/** Undoes a state that hides the bytes from the test itself (mode 000). */
	repair?: (p: string) => void;
}

const canChmod = (): boolean =>
	process.platform !== "win32" && process.getuid?.() !== 0;

function writeBroken(p: string, bytes: string): string {
	fs.writeFileSync(p, bytes);
	return bytes;
}

const BROKEN: BrokenState[] = [
	{
		name: "truncated",
		fault: "unparseable",
		apply: (p, valid) =>
			writeBroken(p, valid.slice(0, Math.floor(valid.length / 2))),
	},
	{
		name: "trailing comma",
		fault: "unparseable",
		apply: (p, valid) => writeBroken(p, valid.replace(/\}\s*\}\s*$/, "},}")),
	},
	{
		name: "top-level array",
		fault: "wrong-shape",
		apply: (p) => writeBroken(p, "[]"),
	},
	{
		name: "top-level null",
		fault: "wrong-shape",
		apply: (p) => writeBroken(p, "null"),
	},
	{
		name: "top-level string",
		fault: "wrong-shape",
		apply: (p) => writeBroken(p, '"marks"'),
	},
	{
		name: "record field of the wrong type",
		fault: "wrong-shape",
		apply: (p) => writeBroken(p, '{"dispositions":[],"warnings":"none","x":1}'),
	},
	{
		// EISDIR: a read error that is not ENOENT on every platform.
		name: "a directory in the store's place",
		fault: "unreadable",
		apply: (p) => {
			fs.rmSync(p, { force: true });
			fs.mkdirSync(p);
			return "<dir>";
		},
	},
	{
		name: "mode 000 (EACCES)",
		fault: "unreadable",
		available: canChmod,
		apply: (p, valid) => {
			fs.chmodSync(p, 0o000);
			return valid;
		},
		repair: (p) => fs.chmodSync(p, 0o644),
	},
];

/** States that hold nothing a publish could destroy. */
const NOTHING_TO_LOSE = [
	{ name: "absent", apply: (p: string) => fs.rmSync(p, { force: true }) },
	{ name: "empty", apply: (p: string) => fs.writeFileSync(p, "") },
	{ name: "blank", apply: (p: string) => fs.writeFileSync(p, " \n\t\n") },
	{ name: "an empty object", apply: (p: string) => fs.writeFileSync(p, "{}") },
];

interface StoreAdapter {
	name: string;
	storePath(): string;
	/** Writes `SEEDED` marks through the store's production writer. */
	seed(): Promise<void>;
	/** One more production write; resolves whether or not the store refused. */
	commitOnce(): Promise<void>;
	/** How many of `SEEDED` the production reader applies right now. */
	applied(): number;
	/** How many entries the store file holds, or undefined when unreadable. */
	persisted(): number | undefined;
}

const NEW_INDEX = 5;

function diagnostic(i: number): Diagnostic {
	return {
		id: `tree:no-console:${i}`,
		message: `console.log in test block ${i}`,
		filePath: path.join(tmpDir, "src", "a.ts"),
		line: i + 1,
		column: 2,
		severity: "warning",
		semantic: "warning",
		tool: "tree-sitter",
		rule: "no-console-in-tests",
		fixable: true,
		fixKind: "suggestion",
		fixSuggestion: "remove this statement",
	};
}

function countKeys(p: string, field: string): number | undefined {
	try {
		const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as Record<
			string,
			Record<string, unknown> | undefined
		>;
		return Object.keys(parsed[field] ?? {}).length;
	} catch {
		return undefined;
	}
}

const markTool = createLensDiagnosticMarkTool(() => tmpDir);

function markParams(i: number): Record<string, unknown> {
	return {
		filePath: "src/a.ts",
		line: i + 1,
		message: `msg ${i}`,
		rule: "r",
		tool: "t",
		disposition: "false-positive",
	};
}

const dispositions: StoreAdapter = {
	name: "diagnostic dispositions",
	storePath: () =>
		path.join(
			getProjectDataDir(tmpDir),
			"cache",
			"diagnostic-dispositions.json",
		),
	async seed() {
		for (const i of SEEDED) {
			const result = await markTool.execute(
				"seed",
				markParams(i),
				undefined,
				() => {},
				{ cwd: tmpDir },
			);
			expect(result.isError).toBeFalsy();
		}
	},
	async commitOnce() {
		await markTool.execute("more", markParams(NEW_INDEX), undefined, () => {}, {
			cwd: tmpDir,
		});
	},
	applied() {
		const file = path.join(tmpDir, "src", "a.ts");
		const candidates = SEEDED.map((i) => ({
			tool: "t",
			rule: "r",
			message: `msg ${i}`,
			line: i + 1,
			semantic: "blocking",
		}));
		const kept = applyDispositions(candidates, tmpDir, file, FILE_TEXT);
		return candidates.length - kept.length;
	},
	persisted() {
		return countKeys(this.storePath(), "dispositions");
	},
};

let turn = 0;

async function reportWarnings(indices: number[]): Promise<void> {
	turn += 1;
	await buildActionableWarningsReport({
		cwd: tmpDir,
		sessionId: "s",
		turnIndex: turn,
		files: [path.join(tmpDir, "src", "a.ts")],
		modifiedRangesByFile: new Map(),
		dispatchWarnings: indices.flatMap((i) => {
			const record = recordFromDispatchDiagnostic(diagnostic(i), tmpDir);
			return record ? [record] : [];
		}),
		includeLspCodeActions: false,
	});
}

const warnings: StoreAdapter = {
	name: "actionable warnings",
	storePath: () =>
		path.join(
			getProjectDataDir(tmpDir),
			"cache",
			"actionable-warning-state.json",
		),
	async seed() {
		await reportWarnings(SEEDED);
		// There is no verb that writes `suppressed`: hand-editing the store is
		// the only way, which is also how it most often breaks.
		const p = this.storePath();
		const seeded = JSON.parse(fs.readFileSync(p, "utf8")) as {
			warnings: Record<string, { status?: string; reason?: string }>;
		};
		for (const entry of Object.values(seeded.warnings)) {
			entry.status = "suppressed";
			entry.reason = "hand mark";
		}
		fs.writeFileSync(p, JSON.stringify(seeded, null, 2));
	},
	async commitOnce() {
		await reportWarnings([NEW_INDEX]);
	},
	applied() {
		return SEEDED.filter(
			(i) => recordFromDispatchDiagnostic(diagnostic(i), tmpDir)?.suppressed,
		).length;
	},
	persisted() {
		return countKeys(this.storePath(), "warnings");
	},
};

function snapshot(p: string): string {
	const stat = fs.statSync(p);
	return stat.isDirectory() ? "<dir>" : fs.readFileSync(p, "utf8");
}

describe.each([dispositions, warnings])("$name store (#5983)", (adapter) => {
	it("applies every seeded mark before anything breaks (the control)", async () => {
		await adapter.seed();
		expect(adapter.applied()).toBe(SEEDED.length);
		expect(ledgerRows().count).toBe(0);
	});

	describe.each(BROKEN)("when the store is $name", (state) => {
		it("refuses, keeps its bytes, records once", async (ctx) => {
			ctx.skip(state.available?.() === false, "not reachable on this host");
			await adapter.seed();
			const p = adapter.storePath();
			const expected = state.apply(p, fs.readFileSync(p, "utf8"));
			_resetStateCacheForTests();

			await adapter.commitOnce();
			await adapter.commitOnce();

			state.repair?.(p);
			expect(snapshot(p)).toBe(expected);
			expect(ledgerRows().count).toBe(1);
		});

		it("applies no marks, records the read once", async (ctx) => {
			ctx.skip(state.available?.() === false, "not reachable on this host");
			await adapter.seed();
			const p = adapter.storePath();
			const valid = fs.readFileSync(p, "utf8");
			state.apply(p, valid);
			_resetStateCacheForTests();

			expect(adapter.applied()).toBe(0);
			expect(adapter.applied()).toBe(0);
			expect(adapter.applied()).toBe(0);

			state.repair?.(p);
			expect(ledgerRows().count).toBe(1);
			expect(ledgerRows().reasons[0]?.split(" ")[0]).toBe(state.fault);
		});

		it("re-arms the record at session reset", async (ctx) => {
			ctx.skip(state.available?.() === false, "not reachable on this host");
			await adapter.seed();
			const p = adapter.storePath();
			state.apply(p, fs.readFileSync(p, "utf8"));
			_resetStateCacheForTests();
			adapter.applied();
			expect(ledgerRows().count).toBe(1);

			// The production cache stays as it is: a session reset clears the ledger
			// and nothing else, and the cached empty state must still answer for the
			// broken file (the r1 cache served it silently from session two on).
			resetDegradationLedger();
			expect(ledgerRows().count).toBe(0);
			adapter.applied();
			adapter.applied();
			state.repair?.(p);
			expect(ledgerRows().count).toBe(1);
		});
	});

	describe.each(NOTHING_TO_LOSE)("when the store is $name", (state) => {
		it("commits and records nothing", async () => {
			await adapter.seed();
			const p = adapter.storePath();
			state.apply(p);
			_resetStateCacheForTests();

			await adapter.commitOnce();

			expect(adapter.persisted()).toBe(1);
			expect(ledgerRows().count).toBe(0);
		});
	});

	// #1741: the store read decodes like every other JSON read, so a store a
	// hand edit saved with a BOM (Visual Studio, PowerShell 5.1) keeps its marks.
	// Recurrence: #5993 read it with a bare `JSON.parse`, refused it as
	// unparseable, and hid nothing it held.
	it("reads a store saved with a UTF-8 BOM as itself and commits over it", async () => {
		await adapter.seed();
		const p = adapter.storePath();
		fs.writeFileSync(p, BOM + fs.readFileSync(p, "utf8"));
		_resetStateCacheForTests();

		expect(adapter.applied()).toBe(SEEDED.length);
		await adapter.commitOnce();
		expect(adapter.persisted()).toBe(SEEDED.length + 1);
		expect(adapter.applied()).toBe(SEEDED.length);
		expect(ledgerRows().count).toBe(0);
	});

	it("serves the marks again once the file is rewritten valid, with no restart", async () => {
		await adapter.seed();
		const p = adapter.storePath();
		const valid = fs.readFileSync(p, "utf8");
		fs.writeFileSync(p, valid.slice(0, 10));
		_resetStateCacheForTests();
		expect(adapter.applied()).toBe(0);

		fs.writeFileSync(p, valid);
		expect(adapter.applied()).toBe(SEEDED.length);

		await adapter.commitOnce();
		expect(adapter.persisted()).toBe(SEEDED.length + 1);
	});

	it("sees a chmod repair that rewrites nothing", async (ctx) => {
		ctx.skip(!canChmod(), "chmod 000 is not effective on this host");
		// A permission repair can leave both the bytes and timestamps unchanged.
		await adapter.seed();
		const p = adapter.storePath();
		fs.chmodSync(p, 0o000);
		_resetStateCacheForTests();
		expect(adapter.applied()).toBe(0);

		fs.chmodSync(p, 0o644);
		expect(adapter.applied()).toBe(SEEDED.length);
	});
});

describe("the refusal's surface (#5983)", () => {
	it("notices permission loss and repair within one ctime tick", async (ctx) => {
		ctx.skip(!canChmod(), "chmod 000 is not effective on this host");
		await dispositions.seed();
		const p = dispositions.storePath();
		// Keep the real mode and read errors, but model a coarse filesystem clock.
		const reads = vi.spyOn(stores, "readDurableStore");
		const { ctimeMs } = fs.statSync(p);
		_setDispositionStatForTests((file) =>
			Object.assign(fs.statSync(file), { ctimeMs }),
		);
		expect(dispositions.applied()).toBe(SEEDED.length);
		fs.chmodSync(p, 0o000);
		expect(dispositions.applied()).toBe(0);
		expect(ledgerRows().count).toBe(1);
		fs.chmodSync(p, 0o644);
		expect(dispositions.applied()).toBe(SEEDED.length);
		expect(dispositions.applied()).toBe(SEEDED.length);
		expect(ledgerRows().count).toBe(1);
		// Only the two mode changes should reload the store.
		expect(reads.mock.calls.map(([file]) => file)).toEqual([p, p]);
	});

	it("returns an error naming the file when the mark is refused", async () => {
		await dispositions.seed();
		const p = dispositions.storePath();
		const valid = fs.readFileSync(p, "utf8");
		fs.writeFileSync(p, valid.slice(0, 20));
		_resetStateCacheForTests();

		const result = await markTool.execute(
			"call",
			markParams(NEW_INDEX),
			undefined,
			() => {},
			{ cwd: tmpDir },
		);

		expect(result.isError).toBe(true);
		const text = (result.content[0] as { text: string }).text;
		expect(text).toContain("false-positive was not recorded");
		expect(text).toContain(p);
		expect(text).toContain("left unchanged");
		expect(fs.readFileSync(p, "utf8")).toBe(valid.slice(0, 20));
	});

	it("says a refused suppress kept its inline comment", async () => {
		await dispositions.seed();
		const p = dispositions.storePath();
		fs.writeFileSync(p, "{ not json");
		_resetStateCacheForTests();

		const result = await markTool.execute(
			"call",
			{ ...markParams(NEW_INDEX), disposition: "suppress" },
			undefined,
			() => {},
			{ cwd: tmpDir },
		);

		expect(result.isError).toBe(true);
		expect((result.content[0] as { text: string }).text).toContain(
			"inline pi-lens-ignore comment was already written",
		);
		expect(fs.readFileSync(path.join(tmpDir, "src", "a.ts"), "utf8")).toContain(
			"pi-lens-ignore: r",
		);
		expect(fs.readFileSync(p, "utf8")).toBe("{ not json");
	});

	it("records a stat error that is not ENOENT, also after a cached ENOENT", () => {
		// Recurrence: a cached ENOENT returned before the stat code was read, so a
		// parent directory that turned unsearchable afterwards recorded nothing.
		const eacces = Object.assign(new Error("denied"), { code: "EACCES" });
		const enoent = Object.assign(new Error("none"), { code: "ENOENT" });
		_setDispositionStatForTests((() => {
			throw enoent;
		}) as unknown as typeof fs.statSync);
		expect(hasAnyDispositionMarks(tmpDir)).toBe(false);
		expect(hasAnyDispositionMarks(tmpDir)).toBe(false);
		expect(ledgerRows().count).toBe(0);

		_setDispositionStatForTests((() => {
			throw eacces;
		}) as unknown as typeof fs.statSync);
		expect(hasAnyDispositionMarks(tmpDir)).toBe(false);
		expect(ledgerRows().count).toBe(1);
		expect(hasAnyDispositionMarks(tmpDir)).toBe(false);
		expect(ledgerRows().count).toBe(1);
		expect(ledgerRows().reasons[0]).toContain("EACCES");

		// A session reset re-arms the row while the stat error stays.
		resetDegradationLedger();
		expect(hasAnyDispositionMarks(tmpDir)).toBe(false);
		expect(ledgerRows().count).toBe(1);

		// The directory becomes searchable and the store absent again: no new row.
		resetDegradationLedger();
		_setDispositionStatForTests((() => {
			throw enoent;
		}) as unknown as typeof fs.statSync);
		expect(hasAnyDispositionMarks(tmpDir)).toBe(false);
		expect(ledgerRows().count).toBe(0);
	});
});

describe("a disposition store an older release wrote (#1741)", () => {
	// Recurrence: a store read that refuses a shape an older writer produced
	// hides every mark the upgrade carried (shape 57). The fixtures are the
	// stores 4.1.6 and 4.4.4 wrote, copied verbatim (their READMEs).
	const X_TEXT = "export const target = bad();";
	const FIXTURES = path.join(
		path.dirname(fileURLToPath(import.meta.url)),
		"..",
		"fixtures",
	);
	const OLD_STORES = [
		{
			version: "4.1.6",
			file: path.join(FIXTURES, "data-dir-4.1.6", "alias-mark", "cache"),
		},
		{
			version: "4.4.4",
			file: path.join(FIXTURES, "data-dir-4.4.4", "dispatch-mark", "cache"),
		},
	];
	const candidate = {
		tool: "eslint",
		rule: "no-bad",
		message: "bad call",
		line: 1,
		semantic: "blocking",
	};

	it.each(OLD_STORES)(
		"applies the $version store's mark and keeps it across a commit",
		async ({ file }) => {
			const xFile = path.join(tmpDir, "src", "x.ts");
			fs.writeFileSync(xFile, X_TEXT);
			const p = dispositions.storePath();
			fs.mkdirSync(path.dirname(p), { recursive: true });
			fs.copyFileSync(path.join(file, "diagnostic-dispositions.json"), p);
			_resetStateCacheForTests();

			expect(applyDispositions([candidate], tmpDir, xFile, X_TEXT)).toEqual([]);
			await dispositions.commitOnce();
			expect(dispositions.persisted()).toBe(2);
			expect(applyDispositions([candidate], tmpDir, xFile, X_TEXT)).toEqual([]);
			expect(ledgerRows().count).toBe(0);
		},
	);
});

describe("commitDurableStore, the seam itself (#5983)", () => {
	// A strict shape: absent is the empty store, a non-object root is refused.
	// The seam, not the store, decides what a refusal looks like.
	const shape = {
		validate: (parsed: unknown): { n?: number } | undefined =>
			typeof parsed === "object" && parsed !== null
				? (parsed as { n?: number })
				: undefined,
		empty: (): { n?: number } => ({}),
	};
	const options = (p: string) => ({
		path: p,
		shape,
		merge: (current: { n?: number }) => ({ n: (current.n ?? 0) + 1 }),
		serialize: (value: { n?: number }) => JSON.stringify(value),
		waitMs: 500,
		retryMs: 5,
		timeoutMessage: "lock",
	});

	it("reads a missing store as the shape's empty value, and publishes", () => {
		const p = path.join(tmpDir, "seam-absent.json");
		expect(commitDurableStore(options(p))).toEqual({
			kind: "written",
			value: { n: 1 },
		});
		expect(fs.readFileSync(p, "utf8")).toBe('{"n":1}');
	});

	it("refuses a value the shape rejects as wrong-shape", () => {
		const p = path.join(tmpDir, "seam-shape.json");
		fs.writeFileSync(p, "7");
		const outcome = commitDurableStore(options(p));
		expect(outcome).toMatchObject({ kind: "refused" });
		expect((outcome as { error: unknown }).error).toMatchObject({
			name: "DurableStoreUnreadableError",
			fault: "wrong-shape",
			storePath: p,
		});
		expect(fs.readFileSync(p, "utf8")).toBe("7");
	});

	it("refuses unparseable content and releases the lock", () => {
		const p = path.join(tmpDir, "seam-bad.json");
		fs.writeFileSync(p, '{"n":1,}');
		const outcome = commitDurableStore(options(p));
		expect(outcome).toMatchObject({ kind: "refused" });
		expect((outcome as { error: unknown }).error).toMatchObject({
			name: "DurableStoreUnreadableError",
			fault: "unparseable",
			storePath: p,
		});
		expect(fs.readFileSync(p, "utf8")).toBe('{"n":1,}');

		// The lock was released by the refusal: a repaired store commits at once.
		fs.writeFileSync(p, '{"n":4}');
		expect(commitDurableStore(options(p))).toEqual({
			kind: "written",
			value: { n: 5 },
		});
	});

	it("refuses a read error that is not ENOENT as unreadable", () => {
		const p = path.join(tmpDir, "seam-dir.json");
		fs.mkdirSync(p);
		const outcome = commitDurableStore(options(p));
		expect(outcome).toMatchObject({ kind: "refused" });
		expect((outcome as { error: unknown }).error).toMatchObject({
			name: "DurableStoreUnreadableError",
			fault: "unreadable",
			storePath: p,
		});
		expect(fs.statSync(p).isDirectory()).toBe(true);
	});

	it.skipIf(!canChmod())(
		"keeps the async variant's raw read error: its callers read `.code`",
		async () => {
			// writeProbeCache logs `err.code`; wrapping the async read would blank it.
			const p = path.join(tmpDir, "seam-async.json");
			fs.writeFileSync(p, '{"n":1}');
			fs.chmodSync(p, 0o000);
			const outcome = await commitDurableStoreAsync({
				...options(p),
				deserialize: (contents: string | undefined) =>
					contents === undefined
						? {}
						: (JSON.parse(contents) as { n?: number }),
				staleMs: 60_000,
			});
			expect(outcome).toMatchObject({ kind: "refused" });
			expect((outcome as { error: NodeJS.ErrnoException }).error).toMatchObject(
				{ code: "EACCES" },
			);
			fs.chmodSync(p, 0o644);
		},
	);
});

// ---------------------------------------------------------------------------
// Slice 0 owner contract (#6381): explicit commit outcomes and truthful
// recovery records. Every cell drives the real owner over a real fixture and
// reads disk + the drained latency sink after the call.
// ---------------------------------------------------------------------------
import {
	acquireBoundedPidFileLock,
	acquireQuarantinePidFileLock,
} from "../../clients/bounded-pid-file-lock.js";
import {
	clearLatencyLog,
	flushLatencyLog,
	getLatencyLogPath,
} from "../../clients/latency-logger.js";
import type {
	DurableStoreCommitOutcome,
	DurableStoreMergeResult,
	DurableStoreShape,
} from "../../clients/durable-store.js";
import {
	_resetRecentTouchesForTests,
	appendRecentTouches,
} from "../../clients/recent-touches.js";
import { readNdjsonRows } from "../support/ndjson-rows.js";
import { withEnv } from "../support/with-env.js";

type Rec = { n?: number };
type CommitOpts = {
	shape?: DurableStoreShape<Rec>;
	deserialize?: (contents: string | undefined) => Rec;
	merge?: (current: Rec) => DurableStoreMergeResult<Rec>;
	serialize?: (value: Rec) => string | Uint8Array;
	afterWriteLocked?: (value: Rec) => void | Promise<void>;
	onContention?: "throw" | "skip-log";
	logContention?: () => void;
	waitMs?: number;
	timeoutMessage?: string;
};

/** Accepted JSON nested deep enough to overflow `structuredClone` (depth 2000). */
function nestedJson(depth: number): string {
	let body = "{}";
	for (let i = 0; i < depth; i += 1) body = `{"x":${body}}`;
	return body;
}

function recShape(
	extra: Partial<DurableStoreShape<Rec>> = {},
): DurableStoreShape<Rec> {
	return {
		validate: (parsed: unknown): Rec | undefined =>
			typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
				? (parsed as Rec)
				: undefined,
		empty: (): Rec => ({}),
		...extra,
	};
}

function syncCommit(
	p: string,
	opts: CommitOpts = {},
): DurableStoreCommitOutcome<Rec> {
	const base = {
		path: p,
		shape: opts.shape ?? recShape(),
		merge: opts.merge ?? ((current: Rec) => ({ n: (current.n ?? 0) + 1 })),
		serialize: opts.serialize ?? ((value: Rec) => JSON.stringify(value)),
		waitMs: opts.waitMs ?? 25,
		retryMs: 5,
		timeoutMessage: opts.timeoutMessage ?? "store lock timeout",
		...(opts.afterWriteLocked
			? { afterWriteLocked: opts.afterWriteLocked }
			: {}),
	};
	if (opts.onContention === "skip-log")
		return commitDurableStore({
			...base,
			onContention: "skip-log",
			logContention: opts.logContention ?? (() => {}),
		});
	return commitDurableStore({ ...base, onContention: "throw" });
}

async function asyncCommit(
	p: string,
	opts: CommitOpts = {},
): Promise<DurableStoreCommitOutcome<Rec>> {
	const base = {
		path: p,
		deserialize:
			opts.deserialize ??
			((contents: string | undefined) =>
				contents === undefined ? {} : (JSON.parse(contents) as Rec)),
		merge: opts.merge ?? ((current: Rec) => ({ n: (current.n ?? 0) + 1 })),
		serialize: opts.serialize ?? ((value: Rec) => JSON.stringify(value)),
		waitMs: opts.waitMs ?? 25,
		retryMs: 5,
		staleMs: 60_000,
		timeoutMessage: opts.timeoutMessage ?? "store lock timeout",
		...(opts.afterWriteLocked
			? { afterWriteLocked: opts.afterWriteLocked }
			: {}),
	};
	if (opts.onContention === "skip-log")
		return commitDurableStoreAsync({
			...base,
			onContention: "skip-log",
			logContention: opts.logContention ?? (() => {}),
		});
	return commitDurableStoreAsync({ ...base, onContention: "throw" });
}

async function holdLock(
	variant: "sync" | "async",
	p: string,
): Promise<() => void | Promise<void>> {
	fs.mkdirSync(path.dirname(p), { recursive: true });
	if (variant === "sync")
		return acquireBoundedPidFileLock(`${p}.lock`, {
			waitMs: 1_000,
			retryMs: 5,
			timeoutMessage: "test hold",
		});
	return acquireQuarantinePidFileLock(`${p}.lock`, {
		waitMs: 1_000,
		retryMs: 5,
		staleMs: 60_000,
		timeoutMessage: "test hold",
	});
}

describe.each(["sync", "async"] as const)(
	"%s commit outcomes (#6381 slice 0)",
	(variant) => {
		const run = (p: string, opts: CommitOpts = {}) =>
			variant === "sync" ? syncCommit(p, opts) : asyncCommit(p, opts);

		it("writes atomically, returns the written value, runs the hook once", async () => {
			const p = path.join(tmpDir, "write.json");
			const hook = vi.fn();
			const outcome = await run(p, { afterWriteLocked: hook });
			expect(outcome).toEqual({ kind: "written", value: { n: 1 } });
			expect(fs.readFileSync(p, "utf8")).toBe('{"n":1}');
			expect(hook).toHaveBeenCalledTimes(1);
			expect(hook).toHaveBeenCalledWith({ n: 1 });
		});

		it("skips existing and absent stores without publishing or running the hook", async () => {
			const existing = path.join(tmpDir, "skip-existing.json");
			fs.writeFileSync(existing, '{"n":3}');
			const existingHook = vi.fn();
			const skipped = await run(existing, {
				merge: () => stores.DURABLE_STORE_SKIP,
				afterWriteLocked: existingHook,
			});
			expect(skipped).toEqual({ kind: "skipped", current: { n: 3 } });
			expect(fs.readFileSync(existing, "utf8")).toBe('{"n":3}');
			expect(existingHook).not.toHaveBeenCalled();

			const absent = path.join(tmpDir, "skip-absent.json");
			const absentHook = vi.fn();
			const skippedAbsent = await run(absent, {
				merge: () => stores.DURABLE_STORE_SKIP,
				afterWriteLocked: absentHook,
			});
			expect(skippedAbsent).toEqual({ kind: "skipped", current: {} });
			expect(fs.existsSync(absent)).toBe(false);
			expect(absentHook).not.toHaveBeenCalled();
		});

		it("returns the locked prior value from a skip whose merge mutates its draft", async () => {
			const p = path.join(tmpDir, "skip-mutated-draft.json");
			fs.writeFileSync(p, '{"n":1}');
			const outcome = await run(p, {
				merge: (current) => {
					current.n = 42;
					return stores.DURABLE_STORE_SKIP;
				},
			});
			expect(outcome).toEqual({ kind: "skipped", current: { n: 1 } });
			expect(fs.readFileSync(p, "utf8")).toBe('{"n":1}');
		});

		it("returns a fresh empty value from an absent skip whose merge mutates its draft", async () => {
			const p = path.join(tmpDir, "skip-mutated-absent.json");
			const outcome = await run(p, {
				merge: (current) => {
					current.n = 42;
					return stores.DURABLE_STORE_SKIP;
				},
			});
			expect(outcome).toEqual({ kind: "skipped", current: {} });
			expect(fs.existsSync(p)).toBe(false);
		});

		it("commits a store nested deeper than structuredClone instead of throwing", async () => {
			const p = path.join(tmpDir, "deep-write.json");
			const deep = nestedJson(2000);
			fs.writeFileSync(p, `{"n":1,"extra":${deep}}`);
			const outcome = await run(p, { merge: () => ({ n: 2 }) });
			expect(outcome).toEqual({ kind: "written", value: { n: 2 } });
			expect(fs.readFileSync(p, "utf8")).toBe('{"n":2}');
		});

		it("returns the locked deep prior value from a skip instead of throwing", async () => {
			const p = path.join(tmpDir, "deep-skip.json");
			const deep = nestedJson(2000);
			const stored = `{"n":1,"extra":${deep}}`;
			fs.writeFileSync(p, stored);
			const outcome = await run(p, { merge: () => stores.DURABLE_STORE_SKIP });
			expect(outcome.kind).toBe("skipped");
			if (outcome.kind !== "skipped") throw new Error("expected skipped");
			// Walked iteratively: JSON.stringify over 2000 levels overflows the
			// worker stack on Windows, hiding whether the product returned the value.
			expect(outcome.current.n).toBe(1);
			let node: unknown = (outcome.current as Rec & { extra?: unknown }).extra;
			let depth = 0;
			while (depth < 2000 && typeof node === "object" && node !== null) {
				const record = node as Record<string, unknown>;
				if (Object.keys(record).length !== 1 || !("x" in record)) break;
				node = record.x;
				depth += 1;
			}
			expect(depth).toBe(2000);
			expect(node).toEqual({});
			expect(fs.readFileSync(p, "utf8")).toBe(stored);
		});

		it("deletes an existing file and treats an absent delete as satisfied, never running the hook", async () => {
			const existing = path.join(tmpDir, "delete-existing.json");
			fs.writeFileSync(existing, '{"n":3}');
			const hook = vi.fn();
			const deleted = await run(existing, {
				merge: () => stores.DURABLE_STORE_DELETE,
				afterWriteLocked: hook,
			});
			expect(deleted).toEqual({ kind: "deleted" });
			expect(fs.existsSync(existing)).toBe(false);
			expect(hook).not.toHaveBeenCalled();

			const absent = path.join(tmpDir, "delete-absent.json");
			const absentHook = vi.fn();
			const deletedAbsent = await run(absent, {
				merge: () => stores.DURABLE_STORE_DELETE,
				afterWriteLocked: absentHook,
			});
			expect(deletedAbsent).toEqual({ kind: "deleted" });
			expect(fs.existsSync(absent)).toBe(false);
			expect(absentHook).not.toHaveBeenCalled();
		});

		it("reports contention without reading, writing, or running the hook", async () => {
			const p = path.join(tmpDir, "contended.json");
			fs.writeFileSync(p, '{"n":7}');
			const release = await holdLock(variant, p);
			try {
				const log = vi.fn();
				const deferred = await run(p, {
					merge: () => ({ n: 99 }),
					onContention: "skip-log",
					logContention: log,
					waitMs: 15,
					timeoutMessage: "contended",
				});
				expect(deferred).toEqual({
					kind: "contention",
					deferred: true,
					error: undefined,
				});
				expect(log).toHaveBeenCalledTimes(1);

				const thrown = await run(p, {
					merge: () => ({ n: 99 }),
					waitMs: 15,
					timeoutMessage: "contended",
				});
				expect(thrown).toMatchObject({
					kind: "contention",
					deferred: false,
					error: expect.any(Error),
				});
				expect((thrown as { error: Error }).error.message).toBe("contended");
				expect(fs.readFileSync(p, "utf8")).toBe('{"n":7}');
			} finally {
				await release();
			}
		});

		it("refuses an unreadable store and leaves its bytes unchanged", async () => {
			const p = path.join(tmpDir, "refused.json");
			fs.writeFileSync(p, "{bad");
			const hook = vi.fn();
			const outcome = await run(p, {
				deserialize: (contents) => JSON.parse(contents ?? "{}") as Rec,
				afterWriteLocked: hook,
			});
			expect(outcome).toMatchObject({
				kind: "refused",
				error: expect.any(Error),
			});
			if (variant === "sync")
				expect((outcome as { error: unknown }).error).toMatchObject({
					name: "DurableStoreUnreadableError",
					fault: "unparseable",
					storePath: p,
				});
			else
				expect((outcome as { error: Error }).error).toBeInstanceOf(SyntaxError);
			expect(fs.readFileSync(p, "utf8")).toBe("{bad");
			expect(hook).not.toHaveBeenCalled();
		});

		it("reports a hook failure as published data, never as rollback", async () => {
			const p = path.join(tmpDir, "hook-failure.json");
			const boom = new Error("hook boom");
			const hook = vi.fn(() => {
				throw boom;
			});
			const outcome = await run(p, { afterWriteLocked: hook });
			expect(outcome).toEqual({
				kind: "hook-failed",
				error: boom,
				value: { n: 1 },
				dataPublished: true,
			});
			expect(fs.readFileSync(p, "utf8")).toBe('{"n":1}');
			expect(hook).toHaveBeenCalledTimes(1);
		});

		it("reports failed phases for merge, serialize, write, and delete", async () => {
			const mergeBoom = new Error("merge boom");
			const mergePath = path.join(tmpDir, "merge-fail.json");
			const mergeOutcome = await run(mergePath, {
				merge: () => {
					throw mergeBoom;
				},
			});
			expect(mergeOutcome).toEqual({
				kind: "failed",
				phase: "merge",
				error: mergeBoom,
				dataPublished: false,
			});
			expect(fs.existsSync(mergePath)).toBe(false);

			const serializeBoom = new Error("serialize boom");
			const serializePath = path.join(tmpDir, "serialize-fail.json");
			const serializeOutcome = await run(serializePath, {
				serialize: () => {
					throw serializeBoom;
				},
			});
			expect(serializeOutcome).toEqual({
				kind: "failed",
				phase: "serialize",
				error: serializeBoom,
				dataPublished: false,
			});
			expect(fs.existsSync(serializePath)).toBe(false);

			const writePath = path.join(tmpDir, "write-fail.json");
			const writeOutcome = await run(writePath, {
				merge: () => {
					fs.rmSync(writePath, { force: true });
					fs.mkdirSync(writePath, { recursive: true });
					fs.writeFileSync(path.join(writePath, "occupied"), "x");
					return { n: 1 };
				},
			});
			expect(writeOutcome).toMatchObject({
				kind: "failed",
				phase: "write",
				dataPublished: false,
			});
			expect(fs.statSync(writePath).isDirectory()).toBe(true);

			const deletePath = path.join(tmpDir, "delete-fail.json");
			fs.writeFileSync(deletePath, '{"n":1}');
			const deleteOutcome = await run(deletePath, {
				merge: () => {
					fs.rmSync(deletePath, { force: true });
					fs.mkdirSync(deletePath, { recursive: true });
					fs.writeFileSync(path.join(deletePath, "occupied"), "x");
					return stores.DURABLE_STORE_DELETE;
				},
			});
			expect(deleteOutcome).toMatchObject({
				kind: "failed",
				phase: "delete",
				dataPublished: false,
			});
			expect(fs.statSync(deletePath).isDirectory()).toBe(true);
		});
	},
);

describe("durable-store accepted deep JSON", () => {
	it("appends to a recent-touches record nested deeper than structuredClone", async () => {
		const record = path.join(getProjectDataDir(tmpDir), "recent-touches.json");
		fs.mkdirSync(path.dirname(record), { recursive: true });
		fs.writeFileSync(record, `{"entries":[],"extra":${nestedJson(2000)}}`);
		_resetRecentTouchesForTests();
		try {
			await appendRecentTouches({
				cwd: tmpDir,
				reason: "format",
				paths: [path.join(tmpDir, "src", "a.ts")],
			});
		} finally {
			_resetRecentTouchesForTests();
		}
		const parsed = JSON.parse(fs.readFileSync(record, "utf8")) as {
			entries?: Array<{ path: string; reason: string }>;
		};
		expect(parsed.entries).toHaveLength(1);
		expect(parsed.entries?.[0]?.reason).toBe("format");
		expect(parsed.entries?.[0]?.path).toContain("a.ts");
	});
});

describe("durable-store recovery records truthfully (GimxV)", () => {
	async function sinkRows(): Promise<Record<string, unknown>[]> {
		await flushLatencyLog();
		const read = readNdjsonRows(getLatencyLogPath());
		expect(read.skipped, "unparseable latency.log lines").toBe(0);
		return read.rows.flatMap((row) => {
			const typed = row as {
				phase?: string;
				metadata?: Record<string, unknown>;
			};
			return typed.phase === "degradation_ledger" &&
				typed.metadata?.kind === "own-store-unreadable"
				? [typed.metadata]
				: [];
		});
	}

	async function withSink<T>(body: () => T | Promise<T>): Promise<T> {
		const restore = withEnv({ PI_LENS_TEST_MODE: "0" });
		clearLatencyLog();
		await flushLatencyLog();
		resetDegradationLedger();
		try {
			return await body();
		} finally {
			restore();
		}
	}

	it("records repaired, not refusal text, when a certified fault is replaced", async () => {
		await withSink(async () => {
			const p = path.join(tmpDir, "recover-write.json");
			fs.writeFileSync(p, "{bad");
			const outcome = commitDurableStore({
				path: p,
				shape: recShape({ recoverFaults: ["unparseable"] }),
				merge: (current) => ({ n: (current.n ?? 0) + 1 }),
				serialize: (value) => JSON.stringify(value),
				waitMs: 25,
				retryMs: 5,
				timeoutMessage: "lock",
			});
			expect(outcome).toEqual({ kind: "written", value: { n: 1 } });
			expect(fs.readFileSync(p, "utf8")).toBe('{"n":1}');
			expect(await sinkRows()).toEqual([
				expect.objectContaining({
					fault: "unparseable",
					outcome: "repaired",
				}),
			]);
			const reason =
				getDegradationSummary().find(
					(group) => group.kind === "own-store-unreadable",
				)?.latestReasons[0]?.reason ?? "";
			expect(reason).toContain("recovered");
			expect(reason).not.toContain("refuses to overwrite");
		});
	});

	it("records repair-not-published when a certified fault skip leaves the damaged bytes", async () => {
		await withSink(async () => {
			const p = path.join(tmpDir, "recover-skip.json");
			fs.writeFileSync(p, "{bad");
			const outcome = commitDurableStore({
				path: p,
				shape: recShape({ recoverFaults: ["unparseable"] }),
				merge: () => stores.DURABLE_STORE_SKIP,
				serialize: (value) => JSON.stringify(value),
				waitMs: 25,
				retryMs: 5,
				timeoutMessage: "lock",
			});
			expect(outcome).toEqual({ kind: "skipped", current: {} });
			expect(fs.readFileSync(p, "utf8")).toBe("{bad");
			expect(await sinkRows()).toEqual([
				expect.objectContaining({
					fault: "unparseable",
					outcome: "repair-not-published",
				}),
			]);
		});
	});

	it("records refused for an uncertified fault and leaves the file untouched", async () => {
		await withSink(async () => {
			const p = path.join(tmpDir, "recover-refused.json");
			fs.writeFileSync(p, "{bad");
			const outcome = commitDurableStore({
				path: p,
				shape: recShape({ recoverFaults: ["wrong-shape"] }),
				merge: (current) => ({ n: (current.n ?? 0) + 1 }),
				serialize: (value) => JSON.stringify(value),
				waitMs: 25,
				retryMs: 5,
				timeoutMessage: "lock",
			});
			expect(outcome).toMatchObject({
				kind: "refused",
				error: {
					name: "DurableStoreUnreadableError",
					fault: "unparseable",
					storePath: p,
				},
			});
			expect(fs.readFileSync(p, "utf8")).toBe("{bad");
			expect(await sinkRows()).toEqual([
				expect.objectContaining({
					fault: "unparseable",
					outcome: "refused",
				}),
			]);
			const reason =
				getDegradationSummary().find(
					(group) => group.kind === "own-store-unreadable",
				)?.latestReasons[0]?.reason ?? "";
			expect(reason).toContain("refuses to overwrite");
		});
	});

	it("records repaired when the repaired bytes published before a hook failure, and repair-not-published when the repair write failed", async () => {
		await withSink(async () => {
			const hookPath = path.join(tmpDir, "recover-hook.json");
			fs.writeFileSync(hookPath, "{bad");
			clearLatencyLog();
			await flushLatencyLog();
			resetDegradationLedger();
			const hookOutcome = commitDurableStore({
				path: hookPath,
				shape: recShape({ recoverFaults: ["unparseable"] }),
				merge: (current) => ({ n: (current.n ?? 0) + 1 }),
				serialize: (value) => JSON.stringify(value),
				waitMs: 25,
				retryMs: 5,
				timeoutMessage: "lock",
				afterWriteLocked: () => {
					throw new Error("hook");
				},
			});
			expect(hookOutcome).toMatchObject({
				kind: "hook-failed",
				dataPublished: true,
			});
			expect(fs.readFileSync(hookPath, "utf8")).toBe('{"n":1}');
			expect(await sinkRows()).toEqual([
				expect.objectContaining({ outcome: "repaired" }),
			]);

			const failPath = path.join(tmpDir, "recover-fail.json");
			fs.writeFileSync(failPath, "{bad");
			clearLatencyLog();
			await flushLatencyLog();
			resetDegradationLedger();
			const failOutcome = commitDurableStore({
				path: failPath,
				shape: recShape({ recoverFaults: ["unparseable"] }),
				merge: (current) => ({ n: (current.n ?? 0) + 1 }),
				serialize: () => {
					throw new Error("serialize");
				},
				waitMs: 25,
				retryMs: 5,
				timeoutMessage: "lock",
			});
			expect(failOutcome).toMatchObject({
				kind: "failed",
				phase: "serialize",
				dataPublished: false,
			});
			expect(fs.readFileSync(failPath, "utf8")).toBe("{bad");
			expect(await sinkRows()).toEqual([
				expect.objectContaining({ outcome: "repair-not-published" }),
			]);
		});
	});

	it("records repair-not-published then repaired once each when a skip precedes a repair", async () => {
		await withSink(async () => {
			const p = path.join(tmpDir, "recover-skip-then-repair.json");
			fs.writeFileSync(p, "{bad");
			const base = {
				path: p,
				shape: recShape({ recoverFaults: ["unparseable"] }),
				serialize: (value: Rec) => JSON.stringify(value),
				waitMs: 25,
				retryMs: 5,
				timeoutMessage: "lock",
			};
			const skip = () =>
				commitDurableStore({
					...base,
					merge: () => stores.DURABLE_STORE_SKIP,
				});
			expect(skip()).toEqual({ kind: "skipped", current: {} });
			expect(skip()).toEqual({ kind: "skipped", current: {} });
			expect(fs.readFileSync(p, "utf8")).toBe("{bad");
			expect(
				commitDurableStore({
					...base,
					merge: (current: Rec) => ({ n: (current.n ?? 0) + 1 }),
				}),
			).toEqual({ kind: "written", value: { n: 1 } });
			expect(fs.readFileSync(p, "utf8")).toBe('{"n":1}');
			expect(await sinkRows()).toEqual([
				expect.objectContaining({
					fault: "unparseable",
					outcome: "repair-not-published",
				}),
				expect.objectContaining({
					fault: "unparseable",
					outcome: "repaired",
				}),
			]);
		});
	});

	it("records refused then repaired once each when a lookup precedes a repair", async () => {
		await withSink(async () => {
			const p = path.join(tmpDir, "recover-lookup-then-repair.json");
			fs.writeFileSync(p, "{bad");
			const shape = recShape({ recoverFaults: ["unparseable"] });
			expect(stores.readDurableStore(p, shape)).toEqual({});
			expect(fs.readFileSync(p, "utf8")).toBe("{bad");
			expect(
				commitDurableStore({
					path: p,
					shape,
					merge: (current: Rec) => ({ n: (current.n ?? 0) + 1 }),
					serialize: (value: Rec) => JSON.stringify(value),
					waitMs: 25,
					retryMs: 5,
					timeoutMessage: "lock",
				}),
			).toEqual({ kind: "written", value: { n: 1 } });
			expect(fs.readFileSync(p, "utf8")).toBe('{"n":1}');
			expect(await sinkRows()).toEqual([
				expect.objectContaining({
					fault: "unparseable",
					outcome: "refused",
				}),
				expect.objectContaining({
					fault: "unparseable",
					outcome: "repaired",
				}),
			]);
		});
	});

	it("records repair-not-published and keeps the read error when a certified fault's empty() throws", async () => {
		await withSink(async () => {
			const p = path.join(tmpDir, "recover-empty-throws.json");
			fs.writeFileSync(p, "{bad");
			const boom = new Error("empty boom");
			const outcome = commitDurableStore({
				path: p,
				shape: recShape({
					recoverFaults: ["unparseable"],
					empty: () => {
						throw boom;
					},
				}),
				merge: (current: Rec) => ({ n: (current.n ?? 0) + 1 }),
				serialize: (value: Rec) => JSON.stringify(value),
				waitMs: 25,
				retryMs: 5,
				timeoutMessage: "lock",
			});
			expect(outcome).toEqual({
				kind: "failed",
				phase: "read",
				error: boom,
				dataPublished: false,
			});
			expect(fs.readFileSync(p, "utf8")).toBe("{bad");
			expect(await sinkRows()).toEqual([
				expect.objectContaining({
					fault: "unparseable",
					outcome: "repair-not-published",
				}),
			]);
		});
	});
});
