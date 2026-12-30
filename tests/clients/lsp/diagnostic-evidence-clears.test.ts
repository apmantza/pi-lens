// flake-shape: in-process-mock — the clears run over a real client state built by the real evidence factory; only the JSON-RPC transport is a double
/**
 * #6234: what each of the evidence store's clears drops, field by field.
 *
 * Recurrence this guards: three hand-written clears each deleted a different
 * subset of eight parallel per-path maps (`clearDiagnosticsForPath`, the
 * `workspace/diagnostic/refresh` handler, `retractUnscannedEmptyPublications`),
 * and a clear that dropped one map too many erased rust-analyzer's push
 * findings (#6012). Each clear's subset is now a column here: a clear that
 * drops one entry fewer or one more turns its row red, and a field added to
 * `DiagnosticEvidence` without a row fails the table check.
 *
 * Every field is seeded for an affected path P and an unaffected path Q, then
 * each clear runs through its real entry: the resync clear and the retained
 * close through their operations (didOpen, didChange and didClose call them),
 * the refresh through the registered `workspace/diagnostic/refresh` handler,
 * and the retraction through `noteServerShowMessage`'s config-failure path.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getProjectDataDir } from "../../../clients/file-utils.js";
import {
	clearDiagnosticsForPath,
	type LSPClientState,
	type LSPDiagnostic,
	noteServerShowMessage,
	setupIncomingHandlers,
} from "../../../clients/lsp/client.js";
import {
	_evidenceStateForTests,
	retainFindingsOnClose,
} from "../../../clients/lsp/diagnostic-evidence.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { evidenceFields } from "../../support/diagnostic-evidence-fields.js";
import { createMockState } from "./mock-client-state.js";

const P = normalizeMapKey("/project/p.ts");
const Q = normalizeMapKey("/project/q.ts");
const SOURCE = "analyzers";
const SEP = "\u0000";

/**
 * #6259 review Zp: the refresh row runs the real handler, which writes an
 * empty workspace cache at `state.root`. Under the mock's `/project` root and
 * the developer's data directory that overwrote a real cache, so every case
 * gets its own root and a test-scoped `PILENS_DATA_DIR`.
 */
let scratch = { dir: "", root: "", data: "" };

type Clear = "resync" | "refresh" | "retract" | "retainedClose";
/** keep: unchanged; drop: the path's entry goes; bump: the number rises. */
type Effect = "keep" | "drop" | "bump";
type Row = Readonly<Record<Clear, Effect>>;

const K: Row = {
	resync: "keep",
	refresh: "keep",
	retract: "keep",
	retainedClose: "keep",
};

/**
 * What each clear does to path P's entry in each field. Q is open for the
 * resync and retraction and closed for the refresh; its only changes are the
 * refresh's whole-map drop of `workspacePullResultCache` and the client-wide
 * `toldRevision` (asserted below).
 * The WeakMaps are keyed by the answer object, so they keep their entry and
 * it goes with the answer.
 */
const ROWS: Readonly<Record<string, Row>> = {
	pushDiagnostics: { ...K, resync: "drop", retract: "drop" },
	pushDiagnosticTimestamps: { ...K, resync: "drop", retract: "drop" },
	pendingDiagnostics: { ...K, resync: "drop", retainedClose: "drop" },
	diagnosticDocVersions: { ...K, resync: "drop", retract: "drop" },
	diagnosticBindings: {
		...K,
		resync: "drop",
		refresh: "drop",
		retract: "drop",
	},
	nonEmptyAnswerPhases: { ...K, resync: "drop" },
	ownNoticeEchoes: { ...K, resync: "drop" },
	// #5775: a resync clears the cache, not what the server has not withdrawn.
	unwithdrawnPushFindings: K,
	// #6592: nor does any clear end what the server's last publish said.
	standingPushFindings: K,
	answeredUnder: K,
	documentPullDiagnostics: { ...K, resync: "drop", refresh: "drop" },
	documentPullDiagnosticTimestamps: { ...K, resync: "drop", refresh: "drop" },
	documentPullDiagnosticsBySource: { ...K, resync: "drop", refresh: "drop" },
	pullResultIds: { ...K, resync: "drop", refresh: "drop" },
	pullGenerations: {
		...K,
		resync: "bump",
		refresh: "bump",
		retainedClose: "bump",
	},
	pullRequestSequences: K,
	pullAnswerSerials: K,
	lastPullRequestSequence: K,
	abandonedPullRequests: K,
	toldRevision: { ...K, refresh: "bump" },
	workspacePullResultCache: { ...K, resync: "drop", refresh: "drop" },
	pullAnswerVersions: K,
	documentPullOutcome: K,
	documentPullRequestedPaths: { ...K, resync: "drop", refresh: "drop" },
	diagnosticsVersion: K,
	diagnosticsVersionsByPath: {
		...K,
		resync: "drop",
		refresh: "drop",
		retract: "drop",
	},
	analyzedVersions: { ...K, resync: "drop" },
	// #6230 L2: the send ledger spans every clear.
	sendLedgers: K,
	expectedPublicationsBeyondSends: K,
};

const finding = (message: string): LSPDiagnostic => ({
	message,
	severity: 1,
	range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
});

interface Seeded {
	state: LSPClientState;
	/** The stored answer objects the WeakMaps are keyed by, per path. */
	answers: Map<string, { push: LSPDiagnostic[]; pull: LSPDiagnostic[] }>;
	/** Fired when a pending receipt's quiet window ends. */
	fired: ReturnType<typeof vi.fn>;
}

/** A client state with an entry in every evidence field for P and Q. P's
 *  stored push answer is empty (what the retraction drops); Q's is a finding. */
function seed(options: { openQ: boolean }): Seeded {
	// The receipts' timers are fake: the cancel test advances them by hand.
	vi.useFakeTimers();
	const state = createMockState({
		serverId: "zizmor",
		serverRole: "auxiliary",
		root: scratch.root,
	});
	const fired = vi.fn();
	const answers = new Map<
		string,
		{ push: LSPDiagnostic[]; pull: LSPDiagnostic[] }
	>();
	const evidence = _evidenceStateForTests(state);
	for (const p of [P, Q]) {
		const push = p === P ? [] : [finding("q push")];
		const pull = [finding(`${p} pull`)];
		answers.set(p, { push, pull });
		state.documentVersions.set(p, 2);
		if (p === P || options.openQ) state.openDocuments.add(p);
		evidence.pushDiagnostics.set(p, push);
		evidence.pushDiagnosticTimestamps.set(p, 100);
		evidence.pendingDiagnostics.set(p, {
			timer: setTimeout(() => fired(p), 10_000),
			hasEligibleFinding: () => false,
		});
		evidence.diagnosticDocVersions.set(p, 2);
		evidence.diagnosticBindings.set(p, { version: 2, contentHash: "h" });
		(evidence.nonEmptyAnswerPhases ??= new Map()).set(p, "phase");
		(evidence.ownNoticeEchoes ??= new Map()).set(p, {
			uri: `file://${p}`,
			sentVersion: 2,
			flushed: false,
			sawNonEmpty: false,
		});
		(evidence.unwithdrawnPushFindings ??= new Set()).add(p);
		(evidence.standingPushFindings ??= new Set()).add(p);
		(evidence.answeredUnder ??= new WeakMap()).set(push, 1);
		evidence.documentPullDiagnostics.set(p, pull);
		evidence.documentPullDiagnosticTimestamps.set(p, 100);
		evidence.documentPullDiagnosticsBySource?.set(
			p,
			new Map([
				["", pull],
				[SOURCE, pull],
			]),
		);
		evidence.pullResultIds.set(p, "r0");
		evidence.pullResultIds.set(`${p}${SEP}${SOURCE}`, "r1");
		evidence.pullGenerations?.set(p, 0);
		evidence.pullRequestSequences?.set(p, 2);
		evidence.pullAnswerSerials?.set(p, 2);
		(evidence.abandonedPullRequests ??= new Map()).set(p, [
			{ told: 0, request: Promise.resolve() },
		]);
		evidence.workspacePullResultCache.set(p, {
			uri: `file://${p}`,
			resultId: "w",
			diagnostics: pull,
		});
		(evidence.pullAnswerVersions ??= new WeakMap()).set(pull, 3);
		(evidence.documentPullRequestedPaths ??= new Set()).add(p);
		evidence.diagnosticsVersionsByPath.set(p, 5);
		(evidence.analyzedVersions ??= new Map()).set(p, 2);
		evidence.expectedPublicationsBeyondSends.set(p, 1);
		evidence.sendLedgers.set(p, {
			answered: 0,
			credited: true,
			readThrough: false,
			ambiguous: false,
			lastSentAt: 0,
			storedAnswer: {
				kind: "versionless",
				pairedSend: 3,
				unattributed: false,
			},
		});
	}
	evidence.diagnosticsVersion = 7;
	evidence.lastPullRequestSequence = 3;
	evidence.toldRevision = 2;
	evidence.documentPullOutcome = "answered";
	return { state, answers, fired };
}

/**
 * A retained entry's value: `keep` means the value is unchanged, not only the
 * key (#6259 review Zl: a close replacing P's binding with `{version: 0}`
 * read `has:true` before and after). The stored answers are compared by
 * identity, since the WeakMaps are keyed by them.
 */
function valueOf(seeded: Seeded, p: string, entry: unknown): string {
	const answers = seeded.answers.get(p);
	if (entry === answers?.push) return "<push answer>";
	if (entry === answers?.pull) return "<pull answer>";
	return inspect(entry, { depth: 4, sorted: true });
}

/** One field's entry for a path, as a comparable string. */
function view(seeded: Seeded, field: string, p: string): string {
	const value = (seeded.state.evidence as unknown as Record<string, unknown>)[
		field
	];
	const answers = seeded.answers.get(p);
	if (value instanceof WeakMap) {
		const key = field === "answeredUnder" ? answers?.push : answers?.pull;
		if (key === undefined || !value.has(key)) return "weak:false";
		return `weak:true ${valueOf(seeded, p, value.get(key))}`;
	}
	if (value instanceof Map) {
		if (field === "pullResultIds") {
			const named = `${p}${SEP}${SOURCE}`;
			const ids = `ids:${String(value.has(p))},${String(value.has(named))}`;
			return ids === "ids:false,false"
				? ids
				: `${ids} ${String(value.get(p))}|${String(value.get(named))}`;
		}
		const entry = value.get(p);
		if (typeof entry === "number") return `n:${entry}`;
		if (!value.has(p)) return "has:false";
		return `has:true ${valueOf(seeded, p, entry)}`;
	}
	if (field === "toldRevision") return `n:${String(value)}`;
	if (value instanceof Set) return `has:${String(value.has(p))}`;
	return `v:${String(value)}`;
}

/** The views of an entry that is gone: every key of the path, for
 *  `pullResultIds` the bare key and the source key both. */
const GONE = /^(?:has:false|weak:false|ids:false,false)$/;

/**
 * Any change that is neither a rise nor a full drop reads as `partial`, so a
 * clear that drops only some of a path's keys cannot pass as a drop (#6259
 * review CR2: a resync deleting only the bare `pullResultIds` key passed).
 */
function effectOf(before: string, after: string): Effect | "partial" {
	if (before === after) return "keep";
	const b = /^n:(-?\d+)$/.exec(before);
	const a = /^n:(-?\d+)$/.exec(after);
	if (b && a && Number(a[1]) > Number(b[1])) return "bump";
	return GONE.test(after) ? "drop" : "partial";
}

function handler<T>(calls: unknown[][], method: string): T {
	const callback = calls.find(([name]) => name === method)?.[1];
	if (typeof callback !== "function")
		throw new Error(`${method} handler missing`);
	return callback as T;
}

const RUN: Readonly<Record<Clear, (s: LSPClientState) => Promise<void>>> = {
	resync: async (state) => clearDiagnosticsForPath(state, P),
	// The real handler also clears the on-disk workspace cache at
	// `state.root`; it must land in this test's data directory (Zp).
	refresh: async (state) => {
		setupIncomingHandlers(state, {});
		const requests = vi.mocked(state.connection.onRequest).mock.calls;
		await handler<() => Promise<unknown>>(
			requests,
			"workspace/diagnostic/refresh",
		)();
		const cacheFile = path.join(
			getProjectDataDir(state.root),
			"cache",
			"lsp-workspace-diagnostics.json",
		);
		expect(cacheFile.startsWith(`${scratch.data}${path.sep}`)).toBe(true);
		expect(JSON.parse(fs.readFileSync(cacheFile, "utf8"))).toMatchObject({
			entries: {},
		});
	},
	retract: async (state) =>
		noteServerShowMessage(state, {
			type: 1,
			message:
				"Fatal error: failed to load config from https://example.invalid/p/default",
		}),
	retainedClose: async (state) => retainFindingsOnClose(state, P),
};

const ownerSource = fs.readFileSync(
	path.resolve(
		path.dirname(fileURLToPath(import.meta.url)),
		"../../../clients/lsp/diagnostic-evidence.ts",
	),
	"utf8",
);

describe("the evidence store's clears drop their named subsets (#6234)", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6259-clears-"));
		scratch = {
			dir,
			root: path.join(dir, "project"),
			data: path.join(dir, "data"),
		};
		fs.mkdirSync(scratch.root);
		vi.stubEnv("PILENS_DATA_DIR", scratch.data);
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
		fs.rmSync(scratch.dir, { recursive: true, force: true });
	});

	it("has one row per DiagnosticEvidence field", () => {
		expect(Object.keys(ROWS).sort()).toEqual(
			[...evidenceFields(ownerSource).all].sort(),
		);
	});

	it("seeds an entry in every field for both paths", () => {
		const seeded = seed({ openQ: true });
		for (const field of Object.keys(ROWS)) {
			for (const p of [P, Q]) {
				// The presence prefix only: a retained value may hold `false`.
				expect(view(seeded, field, p), `${field} ${p}`).not.toMatch(
					/^(?:has:false|weak:false|v:undefined|ids:(?!true,true ))/,
				);
			}
		}
	});

	it.each(Object.keys(RUN) as Clear[])(
		"%s drops exactly its column for the path and leaves the other path",
		async (clear) => {
			const seeded = seed({ openQ: clear !== "refresh" });
			const fields = Object.keys(ROWS);
			const before = new Map(
				fields.map((f) => [f, [view(seeded, f, P), view(seeded, f, Q)]]),
			);
			await RUN[clear](seeded.state);
			const got: Record<string, Effect | "partial"> = {};
			const want: Record<string, Effect> = {};
			const gotQ: Record<string, Effect | "partial"> = {};
			const wantQ: Record<string, Effect> = {};
			for (const f of fields) {
				const [bp, bq] = before.get(f) ?? ["", ""];
				got[f] = effectOf(bp, view(seeded, f, P));
				want[f] = ROWS[f]?.[clear] ?? "keep";
				gotQ[f] = effectOf(bq, view(seeded, f, Q));
				wantQ[f] =
					clear === "refresh" && f === "workspacePullResultCache"
						? "drop"
						: clear === "refresh" && f === "toldRevision"
							? "bump"
							: "keep";
			}
			expect(got).toEqual(want);
			expect(gotQ).toEqual(wantQ);
		},
	);

	it("cancels the dropped receipt's timer, so it never stores late (#1412)", async () => {
		for (const clear of ["resync", "retainedClose"] as const) {
			const seeded = seed({ openQ: true });
			await RUN[clear](seeded.state);
			await vi.advanceTimersByTimeAsync(10_000);
			expect(seeded.fired.mock.calls, clear).toEqual([[Q]]);
		}
	});
});

// The public evidence view types diagnostic elements recursively readonly, so
// an outside write to a stored diagnostic fails tsc (no source census needed).
function _assertReadonlyDiagnosticElements(state: LSPClientState): void {
	const pushed = state.evidence.pushDiagnostics.get("x")?.[0];
	if (pushed) {
		// @ts-expect-error diagnostic message is readonly on the public view
		pushed.message = "changed";
		// @ts-expect-error diagnostic range is readonly on the public view
		pushed.range.start.line = 1;
	}
	const pulled = state.evidence.documentPullDiagnostics.get("x")?.[0];
	if (pulled) {
		// @ts-expect-error diagnostic message is readonly on the public view
		pulled.message = "changed";
	}
	const related = pushed?.relatedInformation?.[0];
	if (related) {
		// @ts-expect-error relatedInformation is a readonly array on the public view
		pushed.relatedInformation.splice(0, 1);
		// @ts-expect-error related-information message is readonly on the public view
		related.message = "changed";
		// @ts-expect-error related-information range is readonly on the public view
		related.location.range.start.line = 1;
	}
}
void _assertReadonlyDiagnosticElements;
