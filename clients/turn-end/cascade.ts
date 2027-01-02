/**
 * The turn end's cascade runs (#6758): which runs are in at this turn end,
 * what is said of each, and what happens to a run when the message is
 * delivered, held or cut. The compute side stays in `clients/dispatch/`, the
 * rendering in `cascade-format.ts`; the composer keeps the order and the caps.
 *
 * One run has one fate per turn end: delivered (the section's hold), put back
 * (`putBack`, the only restore), carried (the settle re-parks what is still in
 * flight) or dropped as superseded.
 */

import {
	cascadeCarrySuffix,
	cascadeStillPresentSince,
	composeCascadeSection,
	forgetCascadePendingNeighbor,
	formatCascadeNeighborDiagnostics,
	markCascadeUnansweredPrimariesDelivered,
	recordDeliveredCascadeNeighbor,
	renderCascadeResult,
	ownCheckCovers,
	settleCascadeWrites,
} from "../cascade-format.js";
import { cascadeSettleWaitMs } from "../cascade-budget.js";
import { logCascade, logCascadeDelivery } from "../cascade-logger.js";
import type {
	CascadeNeighborResult,
	CascadeResult,
	CascadeRun,
	CascadeSectionLayout,
	CascadeSkipReason,
	CascadeUnconfirmedReason,
} from "../cascade-types.js";
import { bounded } from "../deadline-utils.js";
import { toRunnerDisplayPath } from "../dispatch/runner-context.js";
import { HOOK_WALL_BUDGET_MS } from "../hook-budgets.js";
import { dependentKey, dependentsAnsweredSince } from "../late-answer-drain.js";
import { logLatency } from "../latency-logger.js";
import { TOUCH_INCONCLUSIVE_REASON_PHRASE } from "../lsp/diagnostic-binding.js";
import { normalizeMapKey, resolveUnfolded } from "../path-utils.js";
import type { CascadeIndeterminate } from "../review-graph/types.js";
import type { RuntimeCoordinator } from "../runtime-coordinator.js";
import type { SessionScope } from "../session-scope.js";
import type { TestRunnerClient } from "../test-runner-client.js";
import type { TurnEndPart } from "./message.js";
import { showPath, toolBaseDir } from "../path-types.js";

/** What the composer read at entry that the runs are judged and put back with. */
export interface CascadeTurnInput {
	runtime: RuntimeCoordinator;
	cwd: string;
	sessionId: string | undefined;
	signal: AbortSignal | undefined;
	/** The turn's edited files, as the worklist names them and resolved. */
	files: readonly string[];
	worklistFiles: readonly string[];
	turnScope: SessionScope;
	/** `turnScope` captured at entry: it fences both ends of the settle. */
	fence: ReturnType<SessionScope["capture"]>;
	/** The cascade cell captured at entry, where a cut run goes back. */
	cell: Parameters<RuntimeCoordinator["appendCascadeRun"]>[1];
}

/** The composer's message, which the cascade parts go into. */
export interface CascadeMessage {
	testRunnerClient: TestRunnerClient;
	/** Adds the one blocker section. */
	tellSection(part: TurnEndPart): void;
	/** Adds one coverage-gap advisory, with the files it names. */
	tellGap(part: TurnEndPart): void;
}

/** The cascade's share of one turn end, after the runs have settled. */
export interface CascadeTurnEnd {
	/** The results of the runs that are in, for the tests and the record. */
	results: CascadeResult[];
	/** The one file the turn's cascade log rows are filed under. */
	readonly logFilePath: string;
	/** True when an edit or an observation this turn answers for `filePath`. */
	speaksFor(filePath: string): boolean;
	/** The result of the run that observed `filePath` last. */
	shownResultFor(filePath: string): CascadeResult | undefined;
	/** Pushes the section and the coverage advisories and writes the rows. */
	tell(message: CascadeMessage): Promise<void> | undefined;
}

/** The turn's counts, one writer per bucket. */
const newTally = () => ({
	injectedNeighbors: 0,
	injectedDiagnostics: 0,
	suppressedByOwnership: 0,
	testSuggestions: 0,
	carriedRunsRendered: 0,
	labeledAdvisories: 0,
});
type Tally = ReturnType<typeof newTally>;

/**
 * The one way a drained run returns to the next turn end. A cut section hands
 * back the run whole. A cut coverage advisory hands it back without its result
 * (the section rides ahead of every advisory and may have been delivered) and
 * without what the other advisories and the pending record read from it
 * (#4485/#4487), so one cut advisory does not bring back another.
 */
function putBack(
	input: CascadeTurnInput,
	run: CascadeRun,
	cut: "section" | "indeterminate" | "unconfirmed",
): void {
	let restored = run;
	if (cut !== "section") {
		restored = { ...run, result: undefined };
		delete restored.observedNeighborPaths;
		if (cut !== "indeterminate") delete restored.indeterminate;
		if (cut !== "unconfirmed") delete restored.unconfirmed;
	}
	input.runtime.appendCascadeRun(restored, input.cell);
}

/**
 * #5790: what each field of a cascade section's source holds when the section
 * shows no finding. The tables name every field the render reads; their type
 * makes a new field fail the build until it is classified, and
 * `fieldsHoldCleanValues` refuses a key a table does not hold at run time.
 */
type CleanValues<T> = { readonly [K in keyof T]-?: (value: T[K]) => boolean };
const anyValue = (): boolean => true;

const CLEAN_LAYOUT: CleanValues<CascadeSectionLayout> = {
	cwd: anyValue,
	noun: anyValue,
	includeReason: anyValue,
	// The impact header: importers, files to check next, risk flags.
	header: anyValue,
	// Dependents the neighbour budget never walked.
	truncationLine: (value) => value === "",
	// Findings the policy input bound never evaluated (#3157).
	coverageLine: (value) => value === "",
	policySuppressed: (value) => value === 0,
};

const CLEAN_NEIGHBOR: CleanValues<CascadeNeighborResult> = {
	filePath: anyValue,
	reason: anyValue,
	lspTouched: anyValue,
	durationMs: anyValue,
	// A stamp, not a finding.
	checkedAt: anyValue,
	diagnostics: (value) => value.length === 0,
	// The "inconclusive" note is the form this exists for.
	inconclusive: anyValue,
	unconfirmedServerIds: (value) => value === undefined || value.length === 0,
	primaryUnavailable: (value) => value === undefined,
};

/** `neighbors` is judged apart: only the owned ones are rendered. */
const CLEAN_RESULT: CleanValues<Omit<CascadeResult, "neighbors">> = {
	filePath: anyValue,
	impact: anyValue,
	// Composed from the fields judged here.
	formatted: anyValue,
	unansweredPrimaries: (value) => value === undefined,
	layout: (value) =>
		value !== undefined && fieldsHoldCleanValues(value, CLEAN_LAYOUT),
};

/** Every key of `value` is in `table`, and every table key holds a clean value. */
function fieldsHoldCleanValues<T extends object>(
	value: T,
	table: CleanValues<T>,
): boolean {
	const checks = table as Record<string, (field: unknown) => boolean>;
	const fields = value as Record<string, unknown>;
	return (
		Object.keys(fields).every((key) => Object.hasOwn(checks, key)) &&
		Object.entries(checks).every(([key, check]) => check(fields[key]))
	);
}

/**
 * #5790: true only when the section `result` renders over `ownedNeighbors`
 * shows no finding: every field the render reads holds its clean value
 * (`CLEAN_RESULT`, `CLEAN_LAYOUT`, `CLEAN_NEIGHBOR`). Its text is then the
 * impact header and the inconclusive note. Any other form keeps the section
 * in the commit gate's record.
 */
export function cascadeSectionShowsNoFinding(
	result: CascadeResult,
	ownedNeighbors: readonly CascadeNeighborResult[],
): boolean {
	const { neighbors: _rendered, ...rest } = result;
	return (
		fieldsHoldCleanValues(rest, CLEAN_RESULT) &&
		ownedNeighbors.every((neighbor) =>
			fieldsHoldCleanValues(neighbor, CLEAN_NEIGHBOR),
		)
	);
}

/**
 * Whether a later write made `run` stale. A superseded run is dropped with a
 * record.
 */
export function keepUnsuperseded(
	runtime: RuntimeCoordinator,
	run: CascadeRun,
): boolean {
	const originSeq = run.origin?.projectSeq;
	const originTurn = run.origin?.turnSeq;
	// A deferred result from AFTER a later write is not current state. Old test
	// fixtures without provenance remain accepted for compatibility.
	//
	// #1443: `turnSeq` alone is NOT a supersede signal, and it used to be an
	// unconditional reject. Every LATE run — one whose compute missed the
	// settle cap and was re-parked by `settleCascadeRuns`, or was appended
	// after this turn's predecessor already
	// consumed (carried across turn_start by `beginTurn`) — is BY DEFINITION
	// from an earlier turn, so `originTurn === runtime.turnIndex` was always
	// false for exactly the runs the carry-over was built to preserve. That
	// contract was dead code: the measured cases were the two
	// highest-fan-out cascades of the day (38 and 40 neighbours).
	//
	// R2 (#1443 follow-up): `projectSeq` alone is NOT a per-file supersede
	// signal — it is GLOBAL, advancing on every pi-observed write anywhere in
	// the project. Rejecting on any mismatch meant an edit to an unrelated
	// file superseded a run that had nothing to do with it, reintroducing the
	// exact 38/40-neighbour loss #1443 was written to fix, one filter down.
	// `getFilesChangedSince` (#451) is the honest per-file signal: a run is
	// superseded only if its own primary file or one of its neighbours was
	// actually rewritten since it launched. A late-but-not-superseded run is
	// surfaced; a superseded one is dropped with a RECORD (never silently),
	// so the loss stays countable.
	if (originSeq !== undefined) {
		const changedSince = runtime.getFilesChangedSince(originSeq);
		if (changedSince.length > 0) {
			const changedSet = new Set(changedSince);
			const primaryKey = normalizeMapKey(resolveUnfolded(run.filePath));
			const neighborKeys = [
				...(run.result?.neighbors ?? []).map((n) => n.filePath),
				...(run.selectedNeighborPaths ?? []),
			].map((filePath) => normalizeMapKey(resolveUnfolded(filePath)));
			const supersededByOwnFile =
				changedSet.has(primaryKey) ||
				neighborKeys.some((k) => changedSet.has(k));
			if (supersededByOwnFile) {
				logCascade({
					phase: "cascade_carry_over_drop",
					filePath: run.filePath,
					neighborCount: run.neighborCount,
					diagnosticCount: run.diagnosticCount,
					reason: "superseded_by_later_write",
					metadata: {
						originProjectSeq: originSeq,
						projectSeq: runtime.projectSeq,
						originTurnSeq: originTurn,
						turnIndex: runtime.turnIndex,
						carriedTurns: run.carriedTurns,
						changedFiles: changedSince,
					},
				});
				logCascadeDelivery(run, "superseded", "dropped", {
					turn: runtime.turnIndex,
				});
				return false;
			}
		}
	}
	return true;
}

/** Waits for the computes, takes the runs and says which of them speak. */
export async function settleTurnCascade(
	input: CascadeTurnInput,
): Promise<CascadeTurnEnd> {
	const { runtime, cwd, turnScope, fence } = input;
	// Drain the deferred cascade computes kicked off this turn (#450). They ran
	// concurrently off the write hot path; wait a bounded time for them here so
	// their runs are available to the merge below. A compute still in flight at
	// the cap is carried over to the next turn_end (never dropped).
	// #4161: the settle takes the parked computes at the call and writes them
	// back after its own await; `generation` fences both ends to this turn's
	// session.
	const cascadeSettleStart = Date.now();
	const cascadeSettleSignal = input.signal;
	const { settled, timedOut } = (await bounded(
		runtime.settleCascadeRuns(
			cascadeSettleWaitMs(),
			{
				trackTurnEndClock: true,
				generation: fence,
			},
			turnScope,
		),
		{
			ms: HOOK_WALL_BUDGET_MS.turn_end,
			signal: cascadeSettleSignal,
			hook: "turn_end",
			label: "settleCascadeRuns",
		},
	)) ?? { settled: 0, timedOut: 0 };
	logLatency({
		type: "phase",
		toolName: "turn_end",
		filePath: cwd,
		phase: "cascade_settle_wait",
		durationMs: Date.now() - cascadeSettleStart,
		metadata: { settled, timedOut },
	});

	// Merge accumulated cascade results from all pipeline runs this turn.
	// Two-pass dedup:
	//   1. Primary-level: dedup by primary file (last writer wins).
	//   2. Neighbor-level: each neighbor is claimed by the latest cascade result
	//      that covers it — suppresses stale neighbor state from earlier writes.
	const t0 = Date.now();
	const cascadeRuns = (
		fence.guardedWrite("turn-end:cascade-runs", () =>
			runtime.consumeCascadeRuns(turnScope),
		) ?? []
	).filter((run) => keepUnsuperseded(runtime, run));
	const indexed = indexRuns(input, cascadeRuns, t0);
	const { editedKeys, lastObserver, primaryUnanswered } = indexed;
	return {
		results: indexed.cascadeResults,
		logFilePath: indexed.cascadeLogFilePath,
		speaksFor: (filePath) => {
			const key = normalizeMapKey(filePath);
			return (
				editedKeys.has(key) ||
				(lastObserver.has(key) && !primaryUnanswered.has(key))
			);
		},
		shownResultFor: (filePath) =>
			lastObserver.get(normalizeMapKey(filePath))?.run.result,
		tell: (message) => tellCascade(input, indexed, message),
	};
}

/** The turn's runs, indexed for every reader below. */
type SettledRuns = ReturnType<typeof indexRuns>;

function indexRuns(
	input: CascadeTurnInput,
	cascadeRuns: CascadeRun[],
	t0: number,
) {
	const { runtime, cwd } = input;
	const cascadeResults = cascadeRuns.flatMap((r) =>
		r.result ? [r.result] : [],
	);
	// Fix B (#3167): which results belong to a CARRIED run — the label is
	// per-result at render time, so the run→result pairing must survive the
	// flatMap above (which discards the wrapper).
	// Fix B (#3168 F6): the success-path record — latency.log could not show
	// the feature ever rendered without it (the only phases were the drop/
	// settle records). One bounded record per turn, emitted after both render
	// sections below.
	const carriedMetaByResult = new Map<
		CascadeResult,
		{ carriedTurns: number; observedAt: number | undefined }
	>();
	// #3813: the run behind each result, so a section the cap cuts can hand
	// exactly the runs it rendered back to the coordinator.
	const runByResult = new Map<CascadeResult, CascadeRun>();
	for (const r of cascadeRuns) {
		if (r.result) runByResult.set(r.result, r);
		if (r.result && (r.carriedTurns ?? 0) > 0 && r.carriedTurns !== undefined) {
			carriedMetaByResult.set(r.result, {
				carriedTurns: r.carriedTurns,
				observedAt: r.checkedAt,
			});
		}
	}
	// #1550 class sweep: every cascade record below summarises `cascadeResults`
	// — runs, which carry their own paths and can be carried across turns
	// (#1443) — so labelling them with the turn's first EDITED file is the same
	// mis-attribution the `cascade_indeterminate` fix removes. On a read-only
	// drain turn `files` is empty and the old `?? cwd` fallback stamped a bare
	// DIRECTORY as the record's file. These three are turn-level AGGREGATES (no
	// per-file cause is claimed), so one label suffices; the edited file and cwd
	// stay as fallbacks.
	const cascadeLogFilePath =
		cascadeResults[0]?.filePath ?? input.files[0] ?? cwd;
	// #4487: the turn the pending record labels and records against.
	const cascadeTurn = runtime.turnIndex;
	// #4487: an edited file's own dispatch reports its errors (with #4484,
	// the ones still observed as well as the new ones); the cascade record
	// keeps none for it. #5804: only when a language server answered for that
	// write. A write with no answer (inconclusive, crashed, timed out,
	// superseded, never dispatched) says nothing about the errors the record
	// holds, so they stay, carried to this turn_end (`settleCascadeWrites`).
	const settleAt = Date.now();
	const { answered: editedKeys, carried: carriedKeys } = settleCascadeWrites(
		input.worklistFiles,
		settleAt,
	);
	// The latest result per primary (last writer wins).
	const seen = new Map<string, CascadeResult>();
	for (const result of cascadeResults) {
		seen.set(normalizeMapKey(result.filePath), result);
	}
	const keptResults = new Set(seen.values());
	// #4487: the run that observed each neighbour last this turn. Iterating
	// in reverse lets the latest claim it first. A run covers a neighbour its
	// result lists or its `observedNeighborPaths` names, so a later clean run
	// (which has no result) supersedes an earlier result's errors too. Each
	// neighbour then renders at most once per turn, from its last observer.
	const lastObserver = new Map<string, { run: CascadeRun; filePath: string }>();
	for (const run of [...cascadeRuns].reverse()) {
		if (run.result && !keptResults.has(run.result)) continue;
		for (const neighborPath of [
			...(run.result?.neighbors ?? []).map((n) => n.filePath),
			...(run.observedNeighborPaths ?? []),
		]) {
			const nk = normalizeMapKey(neighborPath);
			if (!lastObserver.has(nk))
				lastObserver.set(nk, { run, filePath: neighborPath });
		}
	}
	// #5034 r3 (F8): a neighbour listed because no primary answered for it (its
	// `fallbackFor` alternate's rows, or none) was delivered, not observed. Its
	// rows never replace the pending record, and the record's line still renders.
	// The compute never adds such a neighbour to `observedNeighborPaths`.
	const primaryUnanswered = new Set<string>();
	for (const [nk, { run }] of lastObserver) {
		if (
			run.result?.neighbors.some(
				(n) =>
					normalizeMapKey(n.filePath) === nk &&
					n.primaryUnavailable !== undefined,
			)
		)
			primaryUnanswered.add(nk);
	}
	// #4487: a fresh clean observation clears the neighbour's pending errors
	// at once; errors are recorded only when the section showing them is
	// delivered (the cascade section's hold below).
	for (const [nk, { run, filePath }] of lastObserver) {
		const observedClean =
			run.observedNeighborPaths?.some((p) => normalizeMapKey(p) === nk) &&
			!run.result?.neighbors.some(
				(n) => normalizeMapKey(n.filePath) === nk && n.diagnostics.length > 0,
			);
		if (observedClean) forgetCascadePendingNeighbor(filePath);
	}
	return {
		cascadeRuns,
		cascadeResults,
		carriedMetaByResult,
		runByResult,
		cascadeLogFilePath,
		cascadeTurn,
		settleAt,
		editedKeys,
		carriedKeys,
		seen,
		lastObserver,
		primaryUnanswered,
		t0,
	};
}

/** What the section shows, filled result by result. */
const newSection = () => ({
	parts: [] as string[],
	sectionRuns: [] as CascadeRun[],
	// #4487: the neighbour errors this section shows, recorded as pending
	// when it is delivered.
	sectionObservations: [] as Array<{
		filePath: string;
		diagnostics: CascadeResult["neighbors"][number]["diagnostics"];
		checkedAt: number | undefined;
		editSentAt: number | undefined;
	}>,
	// #4403 round 5 (V1): the servers whose "no language server answered"
	// line this section shows. They are marked delivered only when the
	// section reaches the agent (the delivery hold below), so a run
	// superseded at this turn_end, or a cut section, does not use up the
	// line.
	shownUnansweredServerIds: new Set<string>(),
	sectionPrimaries: [] as string[],
	// Round 6 (W2): the kept lines head the section (`renderCascadeResult`).
	unansweredLines: [] as string[],
	// #5790: whether the section shows a finding (see `TurnEndPart.noFinding`).
	sectionShowsFinding: false,
});
type Section = ReturnType<typeof newSection>;

/** Adds one result's lines to the section, for the neighbours it saw last. */
function addResult(
	settled: SettledRuns,
	section: Section,
	tally: Tally,
	result: CascadeResult,
): void {
	const {
		lastObserver,
		cascadeTurn,
		carriedMetaByResult,
		runByResult,
		editedKeys,
		primaryUnanswered,
	} = settled;
	const ownedNeighbors = result.neighbors.filter(
		(n) => lastObserver.get(normalizeMapKey(n.filePath))?.run.result === result,
	);
	const ownsAny = ownedNeighbors.length > 0;
	let rendered =
		ownsAny && result.formatted
			? renderCascadeResult(result, section.shownUnansweredServerIds)
			: undefined;
	// #4487: render again from the result's layout when it no longer owns
	// every neighbour (a later observer shows the rest), or when an error
	// it shows was first delivered on an earlier turn.
	const layout = result.layout;
	if (rendered && layout) {
		const since = (
			n: CascadeResult["neighbors"][number],
			d: CascadeResult["neighbors"][number]["diagnostics"][number],
		) => cascadeStillPresentSince(n.filePath, d, cascadeTurn);
		const relabel = ownedNeighbors.some((n) =>
			n.diagnostics.some((d) => since(n, d) !== undefined),
		);
		if (relabel || ownedNeighbors.length < result.neighbors.length) {
			// @delivery-surface: runtime-turn:cascade-blocker
			const block = formatCascadeNeighborDiagnostics(
				layout.cwd,
				ownedNeighbors,
				{
					noun: layout.noun,
					includeReason: layout.includeReason,
					stillPresentSince: since,
				},
			);
			rendered = {
				...rendered,
				text: composeCascadeSection(block, layout),
			};
		}
	}
	if (rendered && (rendered.text || rendered.lines.length > 0)) {
		section.unansweredLines.push(...rendered.lines);
		if (!cascadeSectionShowsNoFinding(result, ownedNeighbors))
			section.sectionShowsFinding = true;
		if (rendered.text) {
			// Fix B (#3167/#3168): a carried run's re-rendered blocker is
			// labeled so the agent can tell it from a fresh observation —
			// with the run's own observation age (#3168 F3).
			const carryMeta = carriedMetaByResult.get(result);
			const carrySuffix = cascadeCarrySuffix(
				carryMeta?.carriedTurns,
				carryMeta?.observedAt,
			);
			section.parts.push(
				carrySuffix ? `${rendered.text}\n${carrySuffix}` : rendered.text,
			);
			if (carrySuffix) tally.carriedRunsRendered += 1;
		}
		const sectionRun = runByResult.get(result);
		if (sectionRun) section.sectionRuns.push(sectionRun);
		// #4617: the section speaks for the run's primary file (a neighbour
		// error it shows is in `affectedFiles` already).
		section.sectionPrimaries.push(result.filePath);
		for (const n of ownedNeighbors) {
			if (n.diagnostics.length === 0) continue;
			// #4495 round 3: a neighbour pi edited this turn is reported by
			// its own dispatch; the record keeps nothing for it, even when a
			// run read it before the edit. #5804: `editedKeys` holds only the
			// files whose write a language server answered for.
			// #6776: and only when that answer came after the edit this run is of.
			if (
				editedKeys.has(normalizeMapKey(n.filePath)) &&
				ownCheckCovers(n.filePath, sectionRun?.editSentAt)
			)
				continue;
			if (primaryUnanswered.has(normalizeMapKey(n.filePath))) continue;
			section.sectionObservations.push({
				filePath: n.filePath,
				diagnostics: n.diagnostics,
				checkedAt: n.checkedAt ?? sectionRun?.checkedAt,
				editSentAt: sectionRun?.editSentAt,
			});
		}
		tally.injectedNeighbors += ownedNeighbors.length;
		tally.injectedDiagnostics += ownedNeighbors.reduce(
			(s, n) => s + n.diagnostics.length,
			0,
		);
	} else if (!ownsAny && result.formatted) {
		tally.suppressedByOwnership++;
	}
}

/** Suggests tests for the neighbours with errors. */
function addTestSuggestions(
	input: CascadeTurnInput,
	settled: SettledRuns,
	sinks: CascadeMessage,
	section: Section,
	tally: Tally,
): void {
	const { cwd } = input;
	const { cascadeResults, cascadeLogFilePath } = settled;
	// Suggest tests for cascade neighbors (files with diagnostics)
	const neighborFilesWithErrors = cascadeResults
		.flatMap((r) => r.neighbors)
		.filter((n) => n.diagnostics.length > 0)
		.map((n) => n.filePath);
	const uniqueNeighborFiles = [...new Set(neighborFilesWithErrors)];
	if (
		uniqueNeighborFiles.length > 0 &&
		typeof sinks.testRunnerClient.suggestTestFiles === "function"
	) {
		const testSuggestions = sinks.testRunnerClient.suggestTestFiles(
			uniqueNeighborFiles,
			cwd,
		);
		tally.testSuggestions = testSuggestions.length;
		// #1446 item 2: this path previously emitted nothing to any log — a
		// zero-suggestion outcome (neighbors had errors but no test file
		// resolved for any of them) is the more interesting case, so it is
		// recorded on the same phase rather than only logging on a hit.
		logCascade({
			phase: "cascade_test_targets",
			filePath: cascadeLogFilePath,
			neighborCount: uniqueNeighborFiles.length,
			metadata: {
				neighborFiles: uniqueNeighborFiles.slice(0, 10),
				suggestedTestFiles: testSuggestions.slice(0, 10).map((s) => s.testFile),
				runner: testSuggestions[0]?.runner,
				truncated: testSuggestions.length > 10,
				zeroSuggestions: testSuggestions.length === 0,
			},
		});
		if (testSuggestions.length > 0) {
			const testLines = testSuggestions
				.slice(0, 5)
				.map(
					(s) => `  ${showPath(toolBaseDir(cwd), s.testFile)} (${s.runner})`,
				);
			let testSection = `🧪 Likely tests for affected neighbors:\n${testLines.join("\n")}`;
			if (testSuggestions.length > 5) {
				testSection += `\n  ... and ${testSuggestions.length - 5} more`;
			}
			section.parts.push(testSection);
			section.sectionShowsFinding = true;
			// #4617: the lines name test files, so the joined section speaks for
			// them too (the "and N more" line stands for the whole list).
			section.sectionPrimaries.push(...testSuggestions.map((s) => s.testFile));
		}
	}
}

/** The one blocker section, its hold and its rows. */
function tellSection(
	input: CascadeTurnInput,
	settled: SettledRuns,
	sinks: CascadeMessage,
	tally: Tally,
): void {
	const { runtime } = input;
	const {
		cascadeResults,
		cascadeLogFilePath,
		cascadeTurn,
		settleAt,
		carriedKeys,
		seen,
	} = settled;
	if (cascadeResults.length === 0) return;
	const shown = newSection();
	for (const result of seen.values()) addResult(settled, shown, tally, result);
	addTestSuggestions(input, settled, sinks, shown, tally);
	const {
		parts,
		sectionRuns,
		sectionObservations,
		shownUnansweredServerIds,
		sectionPrimaries,
		unansweredLines,
		sectionShowsFinding,
	} = shown;
	if (unansweredLines.length > 0) parts.unshift(unansweredLines.join("\n"));
	if (parts.length > 0) {
		const section = parts.join("\n\n");
		const shownServerIds = [...shownUnansweredServerIds];
		const hold: TurnEndPart["hold"] = {
			// #6296 r6: this onHeld restore lands through the turn-entry
			// cascade cell and fences itself in writeCascadeCell, never the
			// coordinator's holdScope; every other callback keeps holdScope.
			onDelivered: () => {
				for (const run of sectionRuns) {
					logCascadeDelivery(run, "delivered", "delivered", {
						turn: runtime.turnIndex,
					});
				}
				markCascadeUnansweredPrimariesDelivered(shownServerIds);
				// #4487: peek-then-commit. What the agent was shown is pending
				// until a fresh observation clears it. #4495 round 3: stamped
				// with the run's read bound, never the delivery time, which
				// would postdate a write landing between the read and now. A
				// run with no read bound records 0, so it never passes the
				// freshness gate as unchanged. #5804: a file pi wrote with no
				// server answer is stamped no earlier than the settle, like the
				// record the settle kept for it (#5812 verify F4).
				for (const o of sectionObservations) {
					const readBound = o.checkedAt ?? 0;
					recordDeliveredCascadeNeighbor(
						o.filePath,
						o.diagnostics,
						cascadeTurn,
						carriedKeys.has(normalizeMapKey(o.filePath))
							? Math.max(readBound, settleAt)
							: readBound,
						o.editSentAt ?? readBound,
					);
				}
			},
			onHeldSelfFenced: true,
			onHeld: () => {
				for (const run of sectionRuns) putBack(input, run, "section");
			},
		};
		sinks.tellSection({
			text: section,
			speaksFor: { cites: sectionPrimaries },
			noFinding: !sectionShowsFinding,
			hold,
		});
		// #1446 item 1: proves the cascade section reached the blocker tier —
		// i.e. it was QUEUED for persistence into the turn-end advisory — not
		// that it reached the agent. The counters alone (cascade_result,
		// cascade_turn_end) never confirmed even that much, only computation.
		// Actual delivery happens later, via consumeTurnEndFindings/
		// peekTurnEndFindings, and can still be suppressed after this point
		// (e.g. allFilesDeleted, cross-turn dedup, or the session ending
		// before the next turn_end drains it) — this record does not prove
		// the agent ever saw the text.
		logCascade({
			phase: "cascade_injected",
			filePath: cascadeLogFilePath,
			neighborCount: tally.injectedNeighbors,
			diagnosticCount: tally.injectedDiagnostics,
			metadata: {
				sectionChars: section.length,
				testSuggestionCount: tally.testSuggestions,
				suppressedByOwnership: tally.suppressedByOwnership,
			},
		});
	}
	logCascade({
		phase: "cascade_turn_end",
		filePath: cascadeLogFilePath,
		neighborCount: cascadeResults.reduce((s, r) => s + r.neighbors.length, 0),
		diagnosticCount: cascadeResults.reduce(
			(s, r) => s + r.neighbors.reduce((ns, n) => ns + n.diagnostics.length, 0),
			0,
		),
		metadata: {
			fileCount: cascadeResults.length,
			mergedResults: seen.size,
		},
	});
}

// Fix B (#3167/#3168 F4): a coverage advisory computed from a CARRIED
// indeterminate run describes the previous turn's evidence — label it so
// the absence-of-coverage statement is not read as current. A MIXED
// bucket (some carried, some fresh) is left UNLABELED: a Math.max
// suffix on the finished multi-line advisory would attach the carry to
// a file that was not carried.
function withCarryLabel(
	tally: Tally,
	advisory: string | undefined,
	runs: ReadonlyArray<{ carriedTurns?: number; checkedAt?: number }>,
): string | undefined {
	if (advisory === undefined) return undefined;
	const carried = runs.filter((r) => (r.carriedTurns ?? 0) > 0);
	if (carried.length === 0 || carried.length !== runs.length) {
		return advisory;
	}
	// #3168 F13: the bucket's age is the OLDEST carried observation, and
	// only when EVERY carried run carries one. A `Math.min` sentinel
	// (`?? Number.MAX_SAFE_INTEGER`) silently ignored the unstamped runs
	// and stated a confident age for a bucket that contains an unaged
	// one; one missing stamp collapses the age half to the helper's
	// neutral "scan age unknown" wording instead.
	const stamps = carried.map((r) => r.checkedAt);
	const observedAt = stamps.every((s): s is number => s !== undefined)
		? Math.min(...stamps)
		: undefined;
	const suffix = cascadeCarrySuffix(carried[0]?.carriedTurns, observedAt);
	if (!suffix) return advisory;
	tally.labeledAdvisories += 1;
	// #3168 F11: newline, as the blocker path does above. A space join
	// welded the suffix onto the LAST bullet of a multi-bullet advisory,
	// so the carry label read as a property of that one file.
	return `${advisory}\n${suffix}`;
}

function buildAdvisory(
	cwd: string,
	runs: readonly CascadeRun[],
	frame: {
		lead: (fileCount: number, reasons: string) => string;
		fallbackDetail: (r: CascadeRun) => string;
	},
	/** #4617: receives the run paths the advisory names. */
	named: string[],
): string | undefined {
	if (runs.length === 0) return undefined;
	const byDetail = new Map<string, string[]>();
	const runPathOf = new Map<string, string>();
	for (const r of runs) {
		const detail = r.indeterminate?.detail ?? frame.fallbackDetail(r);
		const files = byDetail.get(detail) ?? [];
		const display = showPath(toolBaseDir(cwd), r.filePath).toString();
		files.push(display);
		runPathOf.set(display, r.filePath);
		byDetail.set(detail, files);
	}
	const lines: string[] = [];
	for (const [detail, filesRaw] of byDetail) {
		const files = [...new Set(filesRaw)];
		// The line shows five files per reason; the rest are counted, not named.
		for (const display of files.slice(0, 5)) {
			named.push(runPathOf.get(display) ?? display);
		}
		const shown = files.slice(0, 5).join(", ");
		const more = files.length > 5 ? ` (+${files.length - 5} more)` : "";
		lines.push(`  • ${detail}: ${shown}${more}`);
	}
	const fileCount = new Set(runs.map((r) => normalizeMapKey(r.filePath))).size;
	const reasons = [...byDetail.keys()].join("; ");
	return `${frame.lead(fileCount, reasons)}\n${lines.join("\n")}`;
}

type SayGap = (
	advisory: string | undefined,
	named: string[],
	runs: readonly CascadeRun[],
	cut: "indeterminate" | "unconfirmed",
) => void;

/** One line per reason family for the runs that could not compute impact. */
function tellUncomputed(
	input: CascadeTurnInput,
	settled: SettledRuns,
	tally: Tally,
	sayGap: SayGap,
): void {
	const { cwd } = input;
	const { cascadeRuns } = settled;
	const say = (
		runs: readonly CascadeRun[],
		frame: Parameters<typeof buildAdvisory>[2],
	): void => {
		/** #4617: the files the advisory names. */
		const named: string[] = [];
		const advisory = withCarryLabel(
			tally,
			buildAdvisory(cwd, runs, frame, named),
			runs,
		);
		sayGap(advisory, named, runs, "indeterminate");
	};
	// #1023: surface an HONEST note whenever a cascade run could not compute
	// downstream impact (degraded/over-cap graph, missing node, a thrown compute,
	// or a deliberately budget-truncated neighbor set) — never a silent all-clear
	// (#533). This goes to the ADVISORY tier,
	// NOT the blocker tier: in an over-cap monorepo the graph is `skipped` on
	// every edit, so a blocker would fire hard and never clear turn state every
	// turn (over-escalation — the mirror of the silent-all-clear bug). Advisory
	// still reaches the agent, just without the blocker mechanics. Keyed strictly
	// off the `indeterminate` marker threaded by the compute; a healthy build
	// with a genuinely empty dependent set carries no marker and stays silent
	// (over-correction guard).
	const indeterminateRuns = cascadeRuns.filter((r) => r.indeterminate);
	if (indeterminateRuns.length === 0) return;
	// #1104 (review P3 on PR #1143, rides with the resultId main body): this
	// preamble used to hardcode a graph-unavailability frame for EVERY
	// indeterminate reason. That's accurate for `graph_degraded`/
	// `missing_node`/`error` (the graph really couldn't produce a dependent
	// set), but `lsp_binding_rejected` is a DIFFERENT failure shape — the
	// graph WAS available and dependents WERE derived; only their LSP
	// diagnostics display was withheld because a fallback snapshot's content
	// binding didn't match current disk. Saying "the review graph was
	// unavailable" for that case mis-attributes the cause. Bucket by reason
	// family so each gets its own accurate frame.
	// #1445: `excluded_by_role` (test files excluded from the graph BY DESIGN,
	// #260) is never agent-facing — it is not a graph failure, and #1080
	// already excludes test-role files from every neighbor surface, so "a
	// clean result does not cover them" would itself be a false claim. It
	// stays visible in the `cascade_indeterminate` log below (metadata-only,
	// info-level) so the log can tell an intentional exclusion from a real
	// graph gap, but it never reaches `buildAdvisory`/the agent.
	const graphRuns = indeterminateRuns.filter(
		(r) =>
			r.indeterminate?.reason !== "lsp_binding_rejected" &&
			r.indeterminate?.reason !== "excluded_by_role" &&
			r.indeterminate?.reason !== "budget_truncated" &&
			r.indeterminate?.reason !== "unresolved_reference" &&
			r.indeterminate?.budget === undefined,
	);
	// #5055: the graph WAS available and found its dependents; only files that
	// reference a changed symbol by an ambiguous name were left unplaced. Its
	// own frame, for the same reason as the binding bucket: "the review graph
	// was unavailable" would misname the cause.
	const referenceRuns = indeterminateRuns.filter(
		(r) =>
			r.indeterminate?.reason === "unresolved_reference" &&
			r.indeterminate?.budget === undefined,
	);
	const bindingRuns = indeterminateRuns.filter(
		(r) =>
			r.indeterminate?.reason === "lsp_binding_rejected" &&
			r.indeterminate?.budget === undefined,
	);
	// Budget coverage can be merged into a graph or binding marker, so its
	// advisory bucket follows the evidence rather than replacing that reason.
	const budgetRuns = indeterminateRuns.filter(
		(r) =>
			r.indeterminate?.reason === "budget_truncated" ||
			r.indeterminate?.budget !== undefined,
	);

	// Factual/informational phrasing — this rides the advisory tier, whose
	// heading says "(optional)", so an imperative
	// ("review dependents manually") would contradict it. The #533 substance
	// stays: a clean cascade result does NOT cover these files' dependents.
	say(graphRuns, {
		lead: (fileCount, reasons) =>
			`Cascade could not compute downstream impact for ${fileCount} edited file(s) this turn — ` +
			`the review graph was unavailable (${reasons}), so their dependents were not ` +
			`cascade-checked and a clean cascade result does not cover them.`,
		fallbackDetail: (r) =>
			r.indeterminate?.reason === "missing_node"
				? "changed file not in the review graph"
				: "review graph unavailable",
	});

	say(referenceRuns, {
		// The bullet below carries the cause and the files, so the lead
		// does not say it again.
		lead: (fileCount) =>
			`Cascade could not place every dependent of ${fileCount} edited file(s) this turn, ` +
			`so a clean cascade result does not cover them.`,
		fallbackDetail: () =>
			"some files reference a changed symbol by an ambiguous name",
	});

	say(bindingRuns, {
		lead: (fileCount, reasons) =>
			`Cascade identified dependents for ${fileCount} edited file(s) this turn, but their ` +
			`diagnostics could not be freshly confirmed (${reasons}) and were withheld — a clean ` +
			`cascade result does not cover them.`,
		fallbackDetail: () => "cascade diagnostics withheld (binding rejected)",
	});

	say(budgetRuns, {
		lead: (fileCount, reasons) =>
			`Cascade checked the selected neighbors for ${fileCount} edited file(s) this turn, ` +
			`but some eligible dependents were not checked because the cascade budget ` +
			`was exhausted (${reasons}); a clean cascade result does not cover them.`,
		fallbackDetail: (r) => cascadeCapScope(r.indeterminate),
	});

	const fileCount = new Set(
		indeterminateRuns.map((r) => normalizeMapKey(r.filePath)),
	).size;
	// #1550: attribute each reason to the file that PRODUCED it. This record
	// used to stamp `filePath: files[0] ?? cwd` — the turn's first EDITED file
	// — and a bare `reasons` array with no file association. The two sets are
	// disjoint: a run can be carried across turns (#1443), and an edited file
	// can skip the graph entirely (markdown/JSON return `non_code` before
	// computeImpactCascade ever runs). So the log blamed a file that could not
	// have produced the reason — a markdown file credited with `missing_node`,
	// a non-test source file credited with `excluded_by_role` — and the defect
	// read as "concentrated on test files" only because the first edited file
	// of a turn usually is one. `fileCount` and the agent-facing advisory
	// already keyed off `r.filePath`; only this record's labels did not.
	const byFile = indeterminateRuns.map((r) => ({
		file: toRunnerDisplayPath(cwd, r.filePath),
		reason: r.indeterminate?.reason,
		...(r.indeterminate?.detail && { detail: r.indeterminate.detail }),
		...(r.indeterminate?.budget && { budget: r.indeterminate.budget }),
		...(r.indeterminate?.diagnostic && {
			diagnostic: r.indeterminate.diagnostic,
		}),
		...(r.indeterminate?.unplacedReferrerCount !== undefined && {
			unplacedReferrerCount: r.indeterminate.unplacedReferrerCount,
		}),
	}));
	logCascade({
		phase: "cascade_indeterminate",
		// The first indeterminate run's own file. `files[0] ?? cwd` survives only
		// as a last resort for a run with no path at all.
		filePath: indeterminateRuns[0]?.filePath ?? input.files[0] ?? cwd,
		metadata: {
			fileCount,
			reasons: indeterminateRuns.map((r) => r.indeterminate?.reason),
			byFile: byFile.slice(0, 20),
			...(byFile.length > 20 && { byFileTruncated: byFile.length - 20 }),
		},
	});
}

/** Agent-facing text for an indeterminate run without its own detail (#6924 F1). */
export function cascadeIndeterminateDetail(
	indeterminate: CascadeIndeterminate,
): string {
	if (indeterminate.detail) return indeterminate.detail;
	if (indeterminate.reason === "missing_node")
		return "changed file not in the review graph";
	return indeterminate.reason;
}

/** Scope wording for a capped dependent check, shared by reply and turn end (#6924 F2). */
export function cascadeCapScope(indeterminate?: CascadeIndeterminate): string {
	const budget = indeterminate?.budget;
	if (!budget)
		return indeterminate?.detail ?? "check limited to some dependents";
	if (budget.truncatedCount > 0) {
		const base = `check limited to the ${budget.selectedCount} most connected of ${budget.eligibleCount} files that depend on this one`;
		return budget.transitiveTruncated
			? `${base}; transitive expansion was capped`
			: base;
	}
	if (budget.transitiveTruncated) {
		return `check limited to ${budget.selectedCount} dependent(s); transitive expansion was capped`;
	}
	return indeterminate?.detail ?? "check limited to some dependents";
}

/** One server's unanswered dependents of `primaries`, as the agent reads it. */
export function unconfirmedGap(
	group: { serverId: string; reason: CascadeUnconfirmedReason; waitMs: number },
	primaries: string[],
	paths: string[],
): string {
	const capped = (items: string[], max: number): string =>
		items.length > max
			? `${items.slice(0, max).join(", ")} (+${items.length - max} more)`
			: items.join(", ");
	const within = group.waitMs > 0 ? ` within ${group.waitMs} ms` : "";
	const dependents = capped(primaries, 3);
	const phrase =
		group.reason === "binding-rejected"
			? "the answer was bound to different bytes"
			: (TOUCH_INCONCLUSIVE_REASON_PHRASE[
					group.reason as keyof typeof TOUCH_INCONCLUSIVE_REASON_PHRASE
				] ?? group.reason);
	// #6924 F3: drop the trailing "within the wait/its budget" when waitMs is known.
	const timed = within
		? `${phrase.replace(/ within (?:the wait|its) budget$/u, "")}${within}`
		: phrase;
	// #5040: one sentence per cause. A reused pre-edit answer DID arrive,
	// so the no-answer wording would be false for it.
	const cause =
		group.reason === "pre-edit-answer"
			? `Cascade asked ${group.serverId} about ${paths.length} dependent(s) of ${dependents}, ` +
				`but its cached answer predates this edit; a clean cascade result does not cover them.`
			: group.reason === "no-answer"
				? `Cascade sent ${paths.length} dependent(s) of ${dependents} to ${group.serverId}, ` +
					`but no answer arrived${within}; a clean cascade result does not cover them.`
				: `Cascade asked ${group.serverId} about ${paths.length} dependent(s) of ${dependents}, ` +
					`but ${timed}; a clean cascade result does not cover them.`;
	return `${cause}\n  • ${group.serverId}: ${capped(paths, 5)}`;
}

/** The dependents that were asked about and did not answer, then the rows. */
async function tellUnconfirmed(
	input: CascadeTurnInput,
	settled: SettledRuns,
	tally: Tally,
	sayGap: SayGap,
	unconfirmedRuns: CascadeRun[],
): Promise<void> {
	const { runtime, cwd } = input;
	const { cascadeRuns, editedKeys, lastObserver, cascadeLogFilePath } = settled;
	// Aliased so this `bounded()` site keys apart from the scanner read's.
	const answeredSignal = input.signal;
	const answeredLate =
		(await bounded(
			dependentsAnsweredSince(
				cwd,
				input.sessionId ?? runtime.telemetrySessionId,
			),
			{
				ms: HOOK_WALL_BUDGET_MS.turn_end,
				signal: answeredSignal,
				hook: "turn_end",
				label: "dependents-answered",
			},
		)) ?? new Set<string>();
	const runOrder = new Map(cascadeRuns.map((r, i) => [r, i]));
	// #5040: keyed by server AND reason, because one server can leave one
	// neighbour unanswered and another holding a pre-edit answer in the same
	// turn — merging the two would word one cause's paths with the other's
	// sentence (defect shape 24).
	const byServer = new Map<
		string,
		{
			serverId: string;
			reason: CascadeUnconfirmedReason;
			waitMs: number;
			primaries: Set<string>;
			paths: Map<string, string>;
			/** #4617: display path to the path the line names. */
			raw: Map<string, string>;
		}
	>();
	for (const run of unconfirmedRuns) {
		for (const group of run.unconfirmed?.servers ?? []) {
			for (const neighborPath of group.paths) {
				const nk = normalizeMapKey(neighborPath);
				if (editedKeys.has(nk) && ownCheckCovers(neighborPath, run.editSentAt))
					continue;
				if (answeredLate.has(dependentKey(group.serverId, neighborPath)))
					continue;
				const observer = lastObserver.get(nk)?.run;
				if (
					observer &&
					(runOrder.get(observer) ?? -1) > (runOrder.get(run) ?? -1)
				)
					continue;
				// A record from before #5040 carries no reason; it is the #4485
				// no-answer shape it was written as.
				const reason: CascadeUnconfirmedReason = group.reason ?? "no-answer";
				const bucketKey = `${reason}:${group.serverId}`;
				const bucket = byServer.get(bucketKey) ?? {
					serverId: group.serverId,
					reason,
					waitMs: group.waitMs,
					primaries: new Set<string>(),
					paths: new Map<string, string>(),
					raw: new Map<string, string>(),
				};
				bucket.waitMs = Math.max(bucket.waitMs, group.waitMs);
				const primaryDisplay = showPath(
					toolBaseDir(cwd),
					run.filePath,
				).toString();
				const neighborDisplay = showPath(
					toolBaseDir(cwd),
					neighborPath,
				).toString();
				bucket.primaries.add(primaryDisplay);
				bucket.paths.set(nk, neighborDisplay);
				bucket.raw.set(primaryDisplay, run.filePath);
				bucket.raw.set(neighborDisplay, neighborPath);
				byServer.set(bucketKey, bucket);
			}
		}
	}
	const blocks: string[] = [];
	/** #4617: the files the lines name, as `capped` shows them. */
	const unconfirmedNamed: string[] = [];
	let pathCount = 0;
	for (const bucket of byServer.values()) {
		const paths = [...bucket.paths.values()];
		for (const display of [
			...[...bucket.primaries].slice(0, 3),
			...paths.slice(0, 5),
		]) {
			unconfirmedNamed.push(bucket.raw.get(display) ?? display);
		}
		pathCount += paths.length;
		blocks.push(unconfirmedGap(bucket, [...bucket.primaries], paths));
	}
	if (blocks.length > 0) {
		const pendingAdvisory = withCarryLabel(
			tally,
			blocks.join("\n"),
			unconfirmedRuns,
		);
		sayGap(pendingAdvisory, unconfirmedNamed, unconfirmedRuns, "unconfirmed");
		logCascade({
			phase: "cascade_unconfirmed_rendered",
			filePath: cascadeLogFilePath,
			metadata: {
				// `servers` stays the distinct server count it was before the
				// buckets were keyed by cause; `groups` counts the cause buckets.
				servers: new Set([...byServer.values()].map((b) => b.serverId)).size,
				groups: byServer.size,
				paths: pathCount,
				runs: unconfirmedRuns.length,
			},
		});
	}
}

function logMerge(
	input: CascadeTurnInput,
	settled: SettledRuns,
	tally: Tally,
): void {
	const { cwd } = input;
	const { cascadeRuns, cascadeResults, cascadeLogFilePath, t0 } = settled;
	// Fix B (#3168 F6): the success-path record — see the counters above.
	if (tally.carriedRunsRendered > 0 || tally.labeledAdvisories > 0) {
		logCascade({
			phase: "cascade_carry_rendered",
			filePath: cascadeLogFilePath,
			metadata: {
				carriedRunsRendered: tally.carriedRunsRendered,
				labeledAdvisories: tally.labeledAdvisories,
			},
		});
	}

	const cascadeSkipped: Record<CascadeSkipReason, number> = {
		blockers: 0,
		non_code: 0,
		no_neighbors: 0,
		clean: 0,
		indeterminate: 0,
		error: 0,
	};
	for (const r of cascadeRuns) {
		if (r.skipReason)
			cascadeSkipped[r.skipReason] = (cascadeSkipped[r.skipReason] ?? 0) + 1;
	}
	logLatency({
		type: "phase",
		toolName: "turn_end",
		filePath: cwd,
		phase: "cascade_merge",
		durationMs: Date.now() - t0,
		metadata: {
			runsTotal: cascadeRuns.length,
			resultCount: cascadeResults.length,
			neighborCount: cascadeRuns.reduce((s, r) => s + r.neighborCount, 0),
			diagnosticCount: cascadeRuns.reduce((s, r) => s + r.diagnosticCount, 0),
			skipped: cascadeSkipped,
		},
	});
}

/**
 * Words the settled runs: the section, then the coverage advisories. Returns a
 * promise only when the unconfirmed notes have to look at the late answers.
 */
function tellCascade(
	input: CascadeTurnInput,
	settled: SettledRuns,
	sinks: CascadeMessage,
): Promise<void> | undefined {
	const tally = newTally();
	tellSection(input, settled, sinks, tally);
	/** Pushes one coverage-gap advisory; a cut one hands its runs back. */
	const sayGap: SayGap = (advisory, named, runs, cut) => {
		if (advisory === undefined) return;
		sinks.tellGap({
			text: advisory,
			speaksFor: { cites: named },
			hold: {
				onHeldSelfFenced: true,
				onHeld: () => {
					for (const run of runs) putBack(input, run, cut);
				},
			},
		});
	};
	tellUncomputed(input, settled, tally, sayGap);
	// #4485: selected neighbours a run touched but got no answer for within
	// its bound. One advisory line per server, aggregated over the turn's
	// runs: a neighbour a later run observed drops out, and so does one the
	// turn edited (its own dispatch answers for it). Advisory tier, the
	// #1023 doctrine: an unanswered neighbour is a coverage gap, not a
	// finding. Not repeated next turn: the drain below tells a late answer, and
	// one that came before this line (#6745) is not a gap any more.
	const unconfirmedRuns = settled.cascadeRuns.filter((r) => r.unconfirmed);
	if (unconfirmedRuns.length === 0) {
		logMerge(input, settled, tally);
		return undefined;
	}
	return tellUnconfirmed(input, settled, tally, sayGap, unconfirmedRuns).then(
		() => logMerge(input, settled, tally),
	);
}
