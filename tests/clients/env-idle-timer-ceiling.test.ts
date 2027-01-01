/**
 * One read for the positive-integer `PI_LENS_*` knobs, with the timer ceiling.
 *
 * Recurrence: AGENTS.md shape 83 (a rule re-derived beside its owner). Eight
 * readers spelled the same `Number.parseInt(process.env.X ?? "", 10)` plus
 * `Number.isSafeInteger(v) && v > 0` guard by hand, and every idle-eviction
 * reader handed the result to `setTimeout` as written. Node arms a delay above
 * 2^31-1 ms (24.8 days) as 1 ms, so an operator who set `2592000000` ("30 days,
 * never evict") got an idle eviction one millisecond after every use: the LSP
 * client, the read guard's state, the reverse-deps index, the project snapshot,
 * the review graph and the MCP word index all went cold at once. The word
 * index's memo backstop had already learned this and clamps; its seven siblings
 * did not.
 *
 * The ninth idle window, the workspace topology's marker and walk caches,
 * spelled the same guard and the first sweep missed it.
 *
 * Each timer cell drives a production arm point (the read guard's
 * `recordWritten`, the reverse-deps cache seed, the project snapshot's
 * authoritative cache, the review-graph workspace cache, the MCP warm word
 * index lease, the topology marker cache, the LSP registry's idle-window
 * readers) and reads the delay the host's `setTimeout` was handed. The contract per raw value: unset, zero,
 * negative and non-numeric values are the default; a whole number is read as
 * written, with an optional `ms` suffix (`12ms` is 12) and surrounding spaces;
 * every other text (`10s`, `2m`, `1e3`, `+7`, `12.5`) is refused and the
 * default applies (#6166, the one text rule in `clients/env-utils.ts`); a value
 * above the ceiling is the ceiling. The count cells (client ceiling, open-document cap,
 * warm-root cap) share the parse and have no ceiling.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	_seedReverseDepsIndexCacheForTests,
	clearReverseDepsIndexCache,
} from "../../clients/dispatch/cascade-reverse-deps.js";
import {
	getLspClientCeiling,
	getLspIdleEvictMs,
	getLspIdleEvictMsForRoot,
	getLspOpenDocumentCap,
} from "../../clients/lsp/client-registry.js";
import {
	_getWarmWordIndexCacheStateForTests,
	_resetWarmWordIndexCacheForTests,
	acquireWarmWordIndex,
} from "../../clients/mcp/analyze.js";
import {
	PROJECT_SNAPSHOT_VERSION,
	_resetProjectSnapshotParseCacheForTests,
	saveProjectSnapshot,
} from "../../clients/project-snapshot.js";
import type { ProjectSnapshot } from "../../clients/project-snapshot.js";
import { createDebounceScheduler } from "../../clients/persist-debounce.js";
import { createReadGuard } from "../../clients/read-guard.js";
import { timerDelay as sharedTimerDelay } from "../../clients/env-utils.js";
import { _setReviewGraphWorkspaceEntryForTests } from "../../clients/review-graph/builder.js";
import {
	getDirectoryMarkers,
	resetWorkspaceTopology,
} from "../../clients/workspace-topology.js";
import { setupTestEnvironment } from "./test-utils.js";

/** Node's largest timer delay; anything above it is armed as 1 ms. */
const NODE_TIMER_CEILING_MS = 2_147_483_647;
const TWENTY_MINUTES = 20 * 60_000;

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	clearReverseDepsIndexCache();
	_resetWarmWordIndexCacheForTests();
	_resetProjectSnapshotParseCacheForTests();
	resetWorkspaceTopology();
});

/**
 * Each raw value with the answer written out by hand: `"default"` or the delay
 * the knob must resolve to. The blank, whitespace, exponent, hex, sign and unit
 * rows are the inputs a template or a shell export produces; the rule reads the
 * whole text as a whole number, so `1e3`, `10s`, `2m` and `0x10` are the
 * default.
 */
const RAW_VALUES: ReadonlyArray<
	readonly [
		label: string,
		raw: string | undefined,
		expected: number | "default",
	]
> = [
	["unset", undefined, "default"],
	["blank", "", "default"],
	["whitespace", "   ", "default"],
	["zero", "0", "default"],
	["negative", "-1", "default"],
	["non-numeric", "abc", "default"],
	["hex", "0x10", "default"],
	["seven", "7", 7],
	["a padded integer", " 7 ", 7],
	["a leading plus", "+7", "default"],
	["a ms suffix", "12ms", 12],
	["a padded ms suffix", " 12 ms ", 12],
	["seconds", "10s", "default"],
	["minutes", "2m", "default"],
	["a fraction", "12.5", "default"],
	["an exponent", "1e3", "default"],
	["thirty days in ms", "2592000000", NODE_TIMER_CEILING_MS],
	["the ceiling itself", "2147483647", NODE_TIMER_CEILING_MS],
	["an unsafe integer", "99999999999999999999", "default"],
];

/** The delay a timer knob resolves to for a table row. */
function timerDelay(expected: number | "default", defaultMs: number): number {
	return expected === "default" ? defaultMs : expected;
}

/** Every delay `arm` hands the host's `setTimeout`, under a fake clock. */
function delaysArmedBy(arm: () => void): number[] {
	vi.useFakeTimers();
	const spy = vi.spyOn(globalThis, "setTimeout");
	try {
		arm();
		return spy.mock.calls.map((call) => Number(call[1]));
	} finally {
		spy.mockRestore();
		vi.useRealTimers();
	}
}

interface TimerMember {
	/** The site the cell reaches, for a failing row to name. */
	site: string;
	env: string;
	defaultMs: number;
	arm(): void;
}

const reverseDepsIndex = {
	projectRoot: "/workspace",
	generatedAt: "now",
	imports: { "/workspace/a.ts": ["/workspace/b.ts"] },
	importedBy: { "/workspace/b.ts": ["/workspace/a.ts"] },
	source: "review-graph" as const,
};

const TIMER_MEMBERS: readonly TimerMember[] = [
	{
		site: "clients/dispatch/integration.ts reverseDepsIdleEvictMs",
		env: "PI_LENS_REVERSE_DEPS_IDLE_EVICT_MS",
		defaultMs: TWENTY_MINUTES,
		arm: () =>
			_seedReverseDepsIndexCacheForTests("root-a", reverseDepsIndex, 1),
	},
	{
		site: "clients/read-guard.ts idleEvictMs",
		env: "PI_LENS_READ_GUARD_IDLE_EVICT_MS",
		defaultMs: 30 * 60_000,
		arm: () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-idle-rg-"));
			try {
				const file = path.join(dir, "a.ts");
				fs.writeFileSync(file, "export const a = 1;\n");
				createReadGuard("idle-timer-ceiling").recordWritten(file);
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		},
	},
	{
		site: "clients/project-snapshot.ts projectSnapshotIdleEvictMs",
		env: "PI_LENS_PROJECT_SNAPSHOT_IDLE_EVICT_MS",
		defaultMs: TWENTY_MINUTES,
		arm: () => {
			const env = setupTestEnvironment("idle-timer-ceiling-snapshot-");
			const previousDataDir = process.env.PILENS_DATA_DIR;
			process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
			vi.stubEnv("PI_LENS_SNAPSHOT_PERSIST_SYNC", "1");
			try {
				const cwd = path.join(env.tmpDir, "project");
				const snapshot: ProjectSnapshot = {
					version: PROJECT_SNAPSHOT_VERSION,
					projectRoot: cwd,
					generatedAt: new Date().toISOString(),
					seq: 0,
					files: {},
					symbols: {},
					reverseDeps: {},
					cachedExports: [],
				};
				saveProjectSnapshot(cwd, snapshot);
			} finally {
				if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
				else process.env.PILENS_DATA_DIR = previousDataDir;
				env.cleanup();
			}
		},
	},
	{
		site: "clients/review-graph/builder.ts reviewGraphIdleEvictMs",
		env: "PI_LENS_REVIEW_GRAPH_IDLE_EVICT_MS",
		defaultMs: TWENTY_MINUTES,
		arm: () =>
			_setReviewGraphWorkspaceEntryForTests("idle-timer-ceiling", {
				nodes: new Map(),
				edges: [],
			} as never),
	},
	{
		site: "clients/mcp/analyze.ts idleEvictMs",
		env: "PI_LENS_WORD_INDEX_IDLE_EVICT_MS",
		defaultMs: TWENTY_MINUTES,
		arm: () => {
			const env = setupTestEnvironment("idle-timer-ceiling-word-index-");
			const previousDataDir = process.env.PILENS_DATA_DIR;
			process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
			try {
				acquireWarmWordIndex(env.tmpDir).release();
			} finally {
				if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
				else process.env.PILENS_DATA_DIR = previousDataDir;
				env.cleanup();
			}
		},
	},
	{
		site: "clients/workspace-topology.ts topologyIdleEvictMs",
		env: "PI_LENS_WORKSPACE_TOPOLOGY_IDLE_EVICT_MS",
		defaultMs: TWENTY_MINUTES,
		arm: () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-idle-topo-"));
			try {
				getDirectoryMarkers(dir);
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		},
	},
];

describe("idle-eviction PI_LENS knobs never arm a timer past Node's ceiling", () => {
	it.each(
		TIMER_MEMBERS.flatMap((member) =>
			RAW_VALUES.map(
				([label, raw, expected]) =>
					[member.site, label, raw, expected, member] as const,
			),
		),
	)(
		"%s reads %s as the contract says",
		(_site, _label, raw, expected, member) => {
			if (raw === undefined) vi.stubEnv(member.env, undefined);
			else vi.stubEnv(member.env, raw);
			const delays = delaysArmedBy(member.arm);
			expect(delays).toContain(timerDelay(expected, member.defaultMs));
			expect(Math.max(...delays)).toBeLessThanOrEqual(NODE_TIMER_CEILING_MS);
		},
	);
});

describe("the LSP registry's idle windows read through the same parse", () => {
	const GENERIC = "PI_LENS_LSP_IDLE_EVICT_MS";
	const LEGACY = "PI_LENS_TS_IDLE_EVICT_MS";
	const EPHEMERAL = "PI_LENS_EPHEMERAL_LSP_IDLE_EVICT_MS";

	it.each(RAW_VALUES)(
		"the generic window reads %s as the contract says",
		(_label, raw, expected) => {
			vi.stubEnv(LEGACY, undefined);
			vi.stubEnv(GENERIC, raw);
			expect(getLspIdleEvictMs()).toBe(timerDelay(expected, TWENTY_MINUTES));
		},
	);

	it.each(RAW_VALUES)(
		"the legacy spelling reads %s as the contract says when the generic one is unset",
		(_label, raw, expected) => {
			vi.stubEnv(GENERIC, undefined);
			vi.stubEnv(LEGACY, raw);
			expect(getLspIdleEvictMs()).toBe(timerDelay(expected, TWENTY_MINUTES));
		},
	);

	it.each(RAW_VALUES)(
		"the ephemeral-checkout window reads %s as the contract says",
		(_label, raw, expected) => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-idle-eph-"));
			try {
				// The shape `ephemeral-root.test.ts` classifies as a tmp checkout.
				fs.mkdirSync(path.join(root, ".git", "objects"), { recursive: true });
				fs.writeFileSync(
					path.join(root, ".git", "HEAD"),
					"ref: refs/heads/main\n",
				);
				vi.stubEnv(EPHEMERAL, raw);
				expect(getLspIdleEvictMsForRoot(root)).toBe(
					timerDelay(expected, 60_000),
				);
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		},
	);
});

describe("the count knobs share the parse and take no ceiling", () => {
	/** The timer table with the ceiling rows read as written: a count has none. */
	const COUNT_VALUES: ReadonlyArray<
		readonly [
			label: string,
			raw: string | undefined,
			expected: number | "default",
		]
	> = RAW_VALUES.map(([label, raw, expected]) => [
		label,
		raw,
		expected === NODE_TIMER_CEILING_MS && raw !== undefined
			? Number(raw)
			: expected,
	]);

	it.each(COUNT_VALUES)(
		"the client ceiling reads %s as the contract says",
		(_label, raw, expected) => {
			vi.stubEnv("PI_LENS_LSP_CLIENT_CEILING", raw);
			expect(getLspClientCeiling()).toBe(
				expected === "default" ? 24 : expected,
			);
		},
	);

	it.each(COUNT_VALUES)(
		"the open-document cap reads %s as the contract says",
		(_label, raw, expected) => {
			vi.stubEnv("PI_LENS_LSP_OPEN_DOCUMENT_CAP", raw);
			expect(getLspOpenDocumentCap()).toBe(
				expected === "default" ? 256 : expected,
			);
		},
	);

	it.each([
		["unset", undefined, 8],
		["zero", "0", 8],
		["negative", "-1", 8],
		["non-numeric", "abc", 8],
		["two", "2", 2],
		["a trailing word", "3roots", 8],
		["a ms suffix", "3ms", 3],
	] as const)(
		"the warm word-index root cap reads %s as the contract says",
		(_label, raw, expected) => {
			vi.stubEnv("PI_LENS_WORD_INDEX_MAX_WARM_ROOTS", raw);
			const env = setupTestEnvironment("idle-timer-ceiling-roots-");
			const previousDataDir = process.env.PILENS_DATA_DIR;
			process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
			try {
				for (let i = 0; i < 10; i++) {
					const root = path.join(env.tmpDir, `root-${i}`);
					fs.mkdirSync(root, { recursive: true });
					acquireWarmWordIndex(root).release();
				}
				expect(_getWarmWordIndexCacheStateForTests().size).toBe(expected);
			} finally {
				if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
				else process.env.PILENS_DATA_DIR = previousDataDir;
				env.cleanup();
			}
		},
	);
});

// ATCkO, #4907 round 7: the ceiling is a bound on FINITE computed delays. A
// non-finite reading must behave as it did before #4907 — pass to the arm
// site unchanged — because a callee may own the fallback for one: the
// installer's spawn budget reaches `safeSpawnAsync`, which rejects a
// non-finite timeout and uses its 30 s fallback. `Math.min` would have
// turned `Infinity` into the ceiling and armed a 24.8-day install lock hold.
it("the shared timer delay passes a non-finite argument through unchanged", () => {
	// `Number("1e309")` is Infinity, so one row covers both spellings.
	expect(sharedTimerDelay(Number.POSITIVE_INFINITY)).toBe(
		Number.POSITIVE_INFINITY,
	);
	expect(sharedTimerDelay(-Number.POSITIVE_INFINITY)).toBe(
		-Number.POSITIVE_INFINITY,
	);
	expect(sharedTimerDelay(Number.NaN)).toBe(Number.NaN);
});

it("the shared timer delay still clamps a finite delay past the ceiling", () => {
	expect(sharedTimerDelay(NODE_TIMER_CEILING_MS + 1)).toBe(
		NODE_TIMER_CEILING_MS,
	);
	expect(sharedTimerDelay(NODE_TIMER_CEILING_MS)).toBe(NODE_TIMER_CEILING_MS);
	expect(sharedTimerDelay(1_500)).toBe(1_500);
	expect(sharedTimerDelay(0)).toBe(0);
	expect(sharedTimerDelay(-5)).toBe(-5);
});

describe("the persist debounce never arms a timer past Node's ceiling (#4907)", () => {
	// The shared sink under `PI_LENS_WORD_INDEX_PERSIST_DEBOUNCE_MS` and
	// `PI_LENS_GRAPH_PERSIST_DEBOUNCE_MS`: a 30-day debounce fired its write 1 ms
	// after the edit, one write per edit and no coalescing. Each reader keeps its
	// own parse (zero writes at once); the sink clamps the delay.
	it("a thirty-day debounce is armed at the ceiling, and zero still writes at once", () => {
		const written: string[] = [];
		const scheduler = createDebounceScheduler<string>({
			write: (key) => written.push(key),
			debounceMs: () => 2_592_000_000,
		});
		const delays = delaysArmedBy(() => scheduler.schedule("k", "payload"));
		expect(delays).toContain(NODE_TIMER_CEILING_MS);
		expect(Math.max(...delays)).toBeLessThanOrEqual(NODE_TIMER_CEILING_MS);
		expect(written).toEqual([]);

		const immediate = createDebounceScheduler<string>({
			write: (key) => written.push(key),
			debounceMs: () => 0,
		});
		immediate.schedule("z", "payload");
		expect(written).toEqual(["z"]);
		scheduler.flushAll();
	});
});
