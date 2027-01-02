/**
 * #6758: how the two diagnostics reports word a lane, a row and a file that was
 * not checked, and the caps on what they name.
 */
import * as os from "node:os";
import { unconfirmedBlockerNote } from "../clients/finding-delivery-gate.js";
import {
	isAtOrAboveHomeDir,
	realpathOrResolve,
} from "../clients/path-utils.js";
import { showPath, toolBaseDir } from "../clients/path-types.js";
import {
	getServersForFileWithConfig,
	primaryServerId,
} from "../clients/lsp/config.js";
import { isAuxiliary } from "../clients/lsp/server-traits.js";
import type { LSPDiagnostic } from "../clients/lsp/client.js";
import {
	formatCacheAgeOld,
	formatNotRunEntry,
} from "../clients/project-diagnostics/extractors.js";
import { type FreshProjectDiagnosticsResult } from "../clients/project-diagnostics/fresh-fetch.js";
import {
	resolveLensToolName,
	type LensToolHost,
} from "../clients/tool-config.js";
import {
	generatedSkipNotice,
	scanTruncationNotice,
} from "../clients/lens-engine.js";
import type {
	ProjectDiagnostic,
	ProjectDiagnosticsSnapshot,
} from "../clients/project-diagnostics/types.js";
import {
	type FileDiagnosticSummary,
	isBlocking,
} from "../clients/widget-state.js";
import { isAuxiliaryRow } from "../clients/dispatch/auxiliary-summary.js";
import { STALE_LINE_MARKER } from "../clients/stale-marker.js";
import {
	diagnosticItem,
	type NotChecked,
	noteRows,
	type ToolDataItem,
} from "./tool-data.js";

/** #6680: the summarized/filtered counts, in the words the render shows. */
export function auxSessionSuffix(
	details:
		| { auxiliaryOmittedCount?: number; ruleFilteredOutCount?: number }
		| undefined,
): string {
	const omitted = details?.auxiliaryOmittedCount ?? 0;
	const filtered = details?.ruleFilteredOutCount ?? 0;
	if (omitted === 0 && filtered === 0) return "";
	return ` · ${omitted} auxiliary omitted${filtered > 0 ? ` · ${filtered} rule-filtered` : ""}`;
}

/** What a tally reads of one file's sweep answer. */
type LaneAnswer = {
	filePath: string;
	diagnostics?: readonly LSPDiagnostic[];
};

export function notRequestedReason(host: LensToolHost): string {
	return (
		"refreshRunners not requested this call (quick mode) — pass " +
		`refreshRunners=cheap/all/cached to ${resolveLensToolName("lens_diagnostics", host) ?? "diagnostics"} mode=full to run it`
	);
}

/** The rule a project delta row names in its text and in its data. */
export function projectDeltaRule(diagnostic: ProjectDiagnostic): string {
	return diagnostic.rule ?? diagnostic.code ?? diagnostic.runner;
}

/** The rule a warning delta row names in its text and in its data. */
export function deltaWarningRule(w: {
	rule?: string;
	code?: string;
	tool?: string;
}): string | undefined {
	return w.rule ?? w.code ?? w.tool;
}

export function formatProjectDeltaDiagnostic(
	diagnostic: ProjectDiagnostic,
	stale: boolean,
): string {
	// #1944: a demoted row loses the authority marker along with its
	// coordinate. It kept the 🔴 while its line was replaced by the stale
	// marker, which is the same "changed the channel, not the body" defect the
	// turn-end advisory carried — `formatFullMode` (this file, the `d.stale`
	// arm of its marker) already drops the marker for exactly this reason.
	const marker = stale
		? "○"
		: diagnostic.semantic === "blocking" || diagnostic.severity === "error"
			? "🔴"
			: "ℹ";
	const rule = projectDeltaRule(diagnostic);
	const where = stale ? STALE_LINE_MARKER : `L${diagnostic.line ?? "?"}`;
	return `  ${marker} ${where}  ${rule}  ${diagnostic.message}`;
}

/**
 * #646: break the confirmed/unconfirmed LSP-sweep tally down PER primary
 * server id (typescript, pyright, marksman, ...) instead of one flat
 * aggregate count. Mirrors `tools/lsp-diagnostics.ts`'s `primaryServerId`/
 * `tallyConfirmation` split — both tools now use the SAME
 * `primaryServerId` (clients/lsp/config.ts) so a file's classification as
 * "primary language server" vs "auxiliary scanner" agrees between them.
 *
 * Motivating case (#646): a real sweep came back 34/155 unconfirmed, and
 * diagnosing WHICH server was responsible required grepping
 * `~/.pi-lens/latency.log` by hand — it turned out to be 100% one push-only
 * server (marksman). This tally makes that visible directly: `{ marksman:
 * { confirmed: 0, total: 34 }, typescript: { confirmed: 121, total: 121 } }`.
 *
 * Purely an additional reporting dimension — does NOT change what counts as
 * confirmed/unconfirmed (the existing `confirmedLspResults`/
 * `unconfirmedLspResults` partition in `formatFullMode` is unchanged and
 * still the source of truth this reads from).
 */
export function tallyLspByPrimaryServer(
	confirmed: LaneAnswer[],
	unconfirmed: LaneAnswer[],
): Map<string, { confirmed: number; total: number }> {
	const byServer = new Map<string, { confirmed: number; total: number }>();
	const bump = (filePath: string, wasConfirmed: boolean) => {
		const id = primaryServerId(filePath) ?? "unknown";
		const entry = byServer.get(id) ?? { confirmed: 0, total: 0 };
		entry.total += 1;
		if (wasConfirmed) entry.confirmed += 1;
		byServer.set(id, entry);
	};
	for (const result of confirmed) bump(result.filePath, true);
	for (const result of unconfirmed) bump(result.filePath, false);
	return byServer;
}

/**
 * Render the per-server tally from `tallyLspByPrimaryServer` as a short
 * clause, e.g. "typescript: 121/121, marksman: 0/34" — sorted so the
 * worst-confirmed server (the one most likely to be why a sweep looks
 * unconfirmed) is called out first.
 */
export function formatLspServerBreakdown(
	byServer: Map<string, { confirmed: number; total: number }>,
): string {
	return [...byServer.entries()]
		.sort((a, b) => {
			const rateA = a[1].confirmed / a[1].total;
			const rateB = b[1].confirmed / b[1].total;
			return rateA - rateB;
		})
		.map(([id, { confirmed, total }]) => `${id}: ${confirmed}/${total}`)
		.join(", ");
}

/**
 * #646: split a raw LSP-sweep result set's diagnostics into "primary" (the
 * real language server, e.g. typescript/pyright) vs "auxiliary" (cross-
 * cutting scanners attached via clientScope "all" — ast-grep, opengrep,
 * zizmor, typos, marksman, ...), the same separation `lsp_diagnostics`
 * already applies to its own findings rendering (see
 * `tools/lsp-diagnostics.ts`'s `collectBatchDiagnostics`). Computed from the
 * raw per-file LSP results (not the merged widget-state summaries further
 * down `formatFullMode`) so it doesn't disturb the existing merge/dedup
 * logic those summaries feed into.
 */
export function tallyLspPrimaryVsAuxiliary(results: LaneAnswer[]): {
	primary: number;
	auxiliary: number;
} {
	let primary = 0;
	let auxiliary = 0;
	// #2776/#6680: the delivering server's role is read off the server
	// selection the sweep itself used (`getServersForFileWithConfig`), not
	// only off the static registry `isAuxiliaryRow` consults — a selected
	// server the static list does not carry (a config-defined server, a
	// test-injected one) keeps its declared role here instead of falling
	// through to the tool-id guess and counting as primary.
	const roleByServerId = new Map<string, Map<string, boolean>>();
	const auxiliaryByServerId = (
		filePath: string,
		serverId: string,
	): boolean | undefined => {
		let byId = roleByServerId.get(filePath);
		if (byId === undefined) {
			byId = new Map(
				getServersForFileWithConfig(filePath).map((server) => [
					server.id,
					isAuxiliary(server),
				]),
			);
			roleByServerId.set(filePath, byId);
		}
		return byId.get(serverId);
	};
	for (const result of results) {
		for (const diagnostic of result.diagnostics ?? []) {
			// #1488: role, not "is it the file's primary server" — a second
			// language-role server (deno beside typescript) is primary even
			// though it is not `primaryServerId(file)`.
			const selected =
				diagnostic.serverId !== undefined
					? auxiliaryByServerId(result.filePath, diagnostic.serverId)
					: undefined;
			if (selected ?? isAuxiliaryRow(diagnostic)) auxiliary += 1;
			else primary += 1;
		}
	}
	return { primary, auxiliary };
}

/** One row for each file no check completed on, every one of them. */
export function uncheckedRows(
	summaries: readonly FileDiagnosticSummary[],
	cwd: string,
): NotChecked[] {
	return summaries.flatMap((s) =>
		noteRows(
			showPath(toolBaseDir(cwd), s.filePath).toString(),
			s.uncheckedReason,
		),
	);
}

/** The data of one line of the delta report; a demoted line has no coordinate. */
export function deltaItem(
	file: string,
	owner: unknown,
	rule: string | undefined,
	stale: boolean,
): ToolDataItem {
	const w = owner as {
		line?: number;
		column?: number;
		severity?: string;
		message: string;
	};
	return diagnosticItem(file, {
		line: stale ? undefined : w.line,
		col: w.column,
		severity: w.severity,
		rule,
		message: w.message,
		stale,
	});
}

/** One actionable/quality delta row's data, from its record. */
export function deltaWarningItem(file: string, owner: unknown): ToolDataItem {
	const w = owner as {
		rule?: string;
		code?: string;
		tool?: string;
		stale?: boolean;
	};
	return deltaItem(file, owner, deltaWarningRule(w), w.stale === true);
}

/** One project delta row's data and error tier, from its record. */
export function deltaProjectItem(
	file: string,
	owner: unknown,
): { data: ToolDataItem; error: boolean } {
	const { diagnostic, stale } = owner as {
		diagnostic: ProjectDiagnostic;
		stale: boolean;
	};
	return {
		data: deltaItem(file, diagnostic, projectDeltaRule(diagnostic), stale),
		error:
			diagnostic.severity === "error" || diagnostic.semantic === "blocking",
	};
}

/** Files a report names as not checked before it says `+N more`. */
const MAX_UNCHECKED_NAMED = 5;

/**
 * #5287: the line a file-diagnostics report ends with for files whose check
 * never completed (`FileDiagnosticSummary.uncheckedReason`): a kind nothing
 * can check, a generated file, `--no-lsp` TypeScript, a primary still running.
 * "No issues" is a statement about checked files only, so these are named, with
 * their reasons, instead of being counted into it. Empty when every file was
 * checked. Bounded: at most {@link MAX_UNCHECKED_NAMED} files are named.
 */
export function uncheckedFilesLine(
	summaries: readonly FileDiagnosticSummary[],
	cwd: string,
	host: LensToolHost = "pi",
): string {
	const unchecked = summaries.filter((s) => s.uncheckedReason !== undefined);
	if (unchecked.length === 0) return "";
	const shown = unchecked.slice(0, MAX_UNCHECKED_NAMED);
	const named = shown.map(
		(s) => `${showPath(toolBaseDir(cwd), s.filePath)}: ${s.uncheckedReason}`,
	);
	const more = unchecked.length - named.length;
	// #5784, #5788 review F1: the delivery gate's sentence for the file's
	// blocking rows a carry marked as from an earlier check, read off each
	// row's marker: a row a check found fresh on the latest write gets none,
	// and each marked row names its own settle path.
	const notes = shown.flatMap((s) => {
		const display = showPath(toolBaseDir(cwd), s.filePath).toString();
		const note = unconfirmedBlockerNote(
			s.diagnostics.filter(isBlocking),
			display,
			{ on: "its latest write", host },
		);
		return note === undefined ? [] : [`\n  ${display}: ${note}`];
	});
	return `⚠ ${unchecked.length} file${unchecked.length === 1 ? "" : "s"} not checked, so no findings is not a clean result: ${named.join("; ")}${more > 0 ? `; +${more} more` : ""}.${notes.join("")}`;
}

/**
 * The lane notes of a `mode=full` report, and the rows each is written from.
 */
export function analyzerNotes(input: {
	extracted: FreshProjectDiagnosticsResult;
	projectRunnersRequested: boolean;
	host: LensToolHost;
	explicitFiles: readonly string[] | undefined;
	cwd: string;
	projectSnapshot: ProjectDiagnosticsSnapshot | undefined;
	rawProjectSnapshot: ProjectDiagnosticsSnapshot | undefined;
	projectScan: { scannedNow: boolean } | undefined;
	refreshRunners: unknown;
}) {
	const {
		extracted,
		projectRunnersRequested,
		host,
		explicitFiles,
		cwd,
		projectSnapshot,
		rawProjectSnapshot,
		projectScan,
		refreshRunners,
	} = input;
	// #533/#585: a heavyweight analyzer (knip/jscpd/madge/gitleaks/govulncheck/
	// trivy/dead-code) that contributed nothing this run is either COLD (not
	// applicable to this project / tool unavailable — see fresh-fetch.ts's
	// per-analyzer gates) or genuinely clean; `cold` only ever lists the
	// former. Silently folding "not applicable" into "no issues found" would be
	// exactly the false-empty #533 is about. Named per #511/#514's
	// actionable-warning shape: say what's cold and what would warm it, only
	// when the caller actually asked for runner state (extracted.cold is
	// always [] otherwise).
	// #585: an aborted fresh-fetch (Escape / the mode=full wall-clock ceiling)
	// reports its still-in-flight analyzers separately from a genuine
	// not-applicable/unavailable skip — "stopped mid-scan, unknown" is a
	// different, more honest reason than "not applicable to this project", and
	// conflating them would suggest re-running mode=full is pointless when it
	// isn't (a re-run may well complete for that analyzer).
	const abortedIds = new Set(extracted.abortedIds ?? []);
	const genuinelyColdIds = extracted.cold.filter((id) => !abortedIds.has(id));
	const partialIds = extracted.partial ?? [];
	// #747: an unsafe analysis root (cwd at/above $HOME) skips ALL heavyweight
	// analyzers before anything spawns — rendering that as the per-analyzer
	// "not applicable / unavailable" list would send the caller chasing seven
	// wrong reasons. One note with the real one instead.
	// #1623: prefer the SPECIFIC reason captured at each gate
	// (`extracted.coldReasons`) over a generic guess — `formatNotRunEntry`
	// falls back to `warmTriggerFor` only for an id this call's `coldReasons`
	// doesn't cover (e.g. a caller-supplied `cold` list from an older cache
	// shape). Single formatter (extractors.ts) so this note's wording can't
	// drift from any other caller that renders the same `cold` list.
	// #1623 fix-round F5: the "not requested" (quick-mode) batch shares ONE
	// reason (`notRequestedReason`) across every id — `formatNotRunEntry`
	// repeating that same ~130-char sentence per id makes the note nearly
	// unreadable, and the "not applicable / unavailable this run" header
	// below is a dishonest label for it: these lanes ARE applicable and
	// available, this call just never asked for them. Render that batch as
	// its own compact note — bare ids, the shared reason stated once — and
	// keep the detailed per-id format for genuinely cold lanes, where each
	// id's reason really does differ (not a git repo vs binary unavailable
	// vs retry cooldown, ...).
	const coldNote = extracted.unsafeRoot
		? `\n\nheavyweight analyzers skipped: the analysis root resolves at or above the home directory, so a fresh knip/jscpd/madge/gitleaks/govulncheck/trivy/dead-code scan would walk every unrelated tree under it. Supply a project directory below the home ceiling. Absence of their findings is NOT a clean verdict.`
		: extracted.analysisRootError
			? `\n\nheavyweight analyzers skipped: ${extracted.analysisRootError}. Supply an existing project directory below the home ceiling. Absence of their findings is NOT a clean verdict.`
			: !projectRunnersRequested && genuinelyColdIds.length > 0
				? `\n\nnot run this call (quick mode): ${genuinelyColdIds.join(", ")}. ${notRequestedReason(host)}. Absence of their findings is NOT a clean verdict.`
				: genuinelyColdIds.length > 0
					? `\n\ncold (not applicable / unavailable this run): ${genuinelyColdIds
							.map((id) => formatNotRunEntry(id, extracted.coldReasons))
							.join(
								", ",
							)}. These analyzers have not contributed to this result — absence of their findings is NOT a clean verdict.`
					: "";
	const partialNote =
		partialIds.length > 0
			? `\n\n⚠ partial coverage (findings included): ${partialIds
					.map(
						(id) =>
							`${id} — ${extracted.partialReasons?.[id] ?? "coverage is incomplete"}`,
					)
					.join(
						", ",
					)}. Coverage is incomplete, so absence of findings is NOT a clean verdict.`
			: "";
	// #1004: unlike every other analyzer above (knip/jscpd/madge/gitleaks/
	// govulncheck/opengrep/trivy/dead-code all run a FRESH whole-project scan
	// per the fresh-fetch.ts header, so "clean" there really does mean "the
	// whole project was checked this call"), test-runner has no whole-project
	// run to trigger: its cache only ever reflects the (targeted,
	// cascade-aware) test file(s) touched by the MOST RECENT edit's turn_end
	// fire (`runtime-turn.ts`). Folding it into `runners`/`diagnostics` with no
	// distinguishing note — as opposed to when it's cold, which already gets
	// `coldNote` above — would let a caller mistake "test-runner ran
	// project-wide and is clean" for "it only ever saw the 2 files edited an
	// hour ago", exactly the false-empty/false-confidence #533 this whole
	// module exists to prevent. Fires whenever test-runner CONTRIBUTED
	// (`runners`), independent of whether it also has cold/failed entries this
	// call — a caller needs this caveat on every mode=full response where
	// test-runner findings are present, not only some.
	const testRunnerEditScopedNote = extracted.runners.includes("test-runner")
		? `\n\ntest-runner coverage is edit-scoped, NOT a full-project run: its findings only reflect the test file(s) touched by the most recent edit's turn_end fire, not a fresh whole-project test suite run (mode=full never re-runs the suite — see fresh-fetch.ts). Absence of test-runner findings elsewhere in the project is NOT a clean verdict, and presence here does not mean "just checked" — it may be from several turns ago.`
		: "";
	const failedAnalyzers = extracted.failed ?? [];
	const failedNote =
		failedAnalyzers.length > 0
			? `\n\nfailed (ran, but no trustworthy result): ${failedAnalyzers
					.map(({ id, summary }) => `${id} — ${summary}`)
					.join(
						", ",
					)}. These analyzers were not cached and will be retried; absence of their findings is NOT a clean verdict.`
			: "";
	// #747/#250: the cheap project-diagnostics scan (scanProjectDiagnostics) and
	// the LSP workspace sweep (collectWorkspaceDiagnosticFiles) both refuse to
	// WALK from a cwd at/above $HOME — from there, walking would enumerate every
	// unrelated tree under home. An explicit `paths` file list (explicitFiles)
	// bypasses both walks, so it is never unsafe. Their empty results in that
	// case are "walked nothing", not "clean" — say so, matching the fresh-fetch
	// unsafeRoot note above.
	// By real path on both sides, the same verdict the two walks reach (#4911).
	const walkUnsafeRoot =
		explicitFiles === undefined &&
		isAtOrAboveHomeDir(realpathOrResolve(cwd), realpathOrResolve(os.homedir()));
	const walkUnsafeRootNote = walkUnsafeRoot
		? `\n\nproject file walk skipped: the working directory resolves at or above the home directory, so the cheap project scan and the LSP workspace sweep would each enumerate every unrelated tree under it. Re-run from inside a project directory. Absence of their findings is NOT a clean verdict.`
		: "";
	// #784: the cheap project scan's `scanTruncated` flag (#760) reached this
	// seam already but nothing rendered it, so a capped scan read as a
	// complete clean sweep. Say so explicitly, same wording the MCP
	// `pilens_project_scan` tool uses.
	const scanTruncatedNoticeText = projectSnapshot
		? scanTruncationNotice(projectSnapshot)
		: undefined;
	const scanTruncatedNote = scanTruncatedNoticeText
		? `\n\n${scanTruncatedNoticeText}`
		: "";
	// #1107 phase 2: same "reached the seam, nothing rendered it" gap as #784
	// above, for the generated-name/dir skip counters.
	const generatedSkipNoticeText = projectSnapshot
		? generatedSkipNotice(projectSnapshot, host)
		: undefined;
	const generatedSkipNote = generatedSkipNoticeText
		? `\n\n${generatedSkipNoticeText}`
		: "";
	// #1623: the cheap in-process project scan (tree-sitter/fact-rules/
	// ast-grep) is a THIRD lane `coldNote` never covers (it isn't one of
	// `ANALYZER_IDS` — that list is fetch-fetch.ts's heavyweight analyzers
	// only). It has three distinct states, all of which must render — the
	// fix-round F2 finding: with `refreshRunners=cached` and no snapshot ever
	// written yet, BOTH of the two notes below used to stay empty (one gated
	// on `scannedAt` being present, the other on the "not requested" branch
	// this call isn't in), so the original #1623 silence survived in exactly
	// this mode. `cheapScanScannedAtMs` centralizes the one bit every branch
	// needs: whether the stored snapshot has a usable timestamp (#1623
	// fix-round F4 — a corrupt/missing `scannedAt` must not compute a NaN
	// age, mirroring `./cache.ts`'s `Number.isFinite` guard).
	const cheapScanScannedAtMs = rawProjectSnapshot?.scannedAt
		? Date.parse(rawProjectSnapshot.scannedAt)
		: undefined;
	const cheapScanStatusNote = !projectRunnersRequested
		? `\n\ncheap project scan (tree-sitter/fact-rules/ast-grep): not run this call (${notRequestedReason(host)}).`
		: refreshRunners === "cached"
			? projectScan?.scannedNow
				? "\n\ncheap project scan (tree-sitter/fact-rules/ast-grep): run this call — the stored scan came from another pi-lens version."
				: cheapScanScannedAtMs !== undefined &&
					  Number.isFinite(cheapScanScannedAtMs)
					? `\n\ncheap project scan (tree-sitter/fact-rules/ast-grep): served from cache, ${formatCacheAgeOld(
							Date.now() - cheapScanScannedAtMs,
						)} — not re-run this call.`
					: `\n\ncheap project scan (tree-sitter/fact-rules/ast-grep): not run (no cached scan; refresh with refreshRunners=cheap/all to populate).`
			: "";
	const abortedNote =
		abortedIds.size > 0
			? `\n\nstopped mid-scan (still running in the background, not reflected in this result): ${[
					...abortedIds,
				].join(
					", ",
				)}. Not a clean verdict for these — re-run mode=full to pick up their result once it's cached.`
			: "";
	// #585: mode=full now fetches these analyzers fresh rather than reading a
	// possibly-stale session_start cache — say so honestly, with per-analyzer
	// elapsed time, since this can legitimately take a while (trivy's own
	// ~180s ceiling).
	// #1623: `extracted.cachedAgeMs` marks ids that are a cache-read BY DESIGN
	// (today, only test-runner — see fresh-fetch.ts) rather than a fresh
	// execution this call. Exclude those from "fetched fresh" below — folding
	// a cache replay into the same list as a genuine run is exactly the
	// misread the second #1623 dogfood pass reported (a cached result read as
	// "just ran"). They get their own note with an actual age instead.
	const cachedAgeMs = extracted.cachedAgeMs ?? {};
	const timingEntries = Object.entries(extracted.timings ?? {}).filter(
		([id]) => !(id in cachedAgeMs),
	);
	const freshNote =
		timingEntries.length > 0
			? `\n\nfetched fresh this call: ${timingEntries
					.map(([id, ms]) => `${id} (${Math.round(ms)}ms)`)
					.join(", ")}.`
			: "";
	const cachedAgeEntries = Object.entries(cachedAgeMs);
	const cachedAgeNote =
		cachedAgeEntries.length > 0
			? `\n\nserved from cache this call (not re-run): ${cachedAgeEntries
					.map(([id, ms]) => `${id} (${formatCacheAgeOld(ms)})`)
					.join(", ")}.`
			: "";
	// The same lanes as rows of `notChecked`, each with the reason its note gives.
	const idRows = (ids: readonly string[], reason: (id: string) => string) =>
		ids.map((id) => ({ what: id, reason: reason(id) }));
	const cheapScanRan =
		projectRunnersRequested &&
		(refreshRunners !== "cached" ||
			projectScan?.scannedNow === true ||
			Number.isFinite(cheapScanScannedAtMs));
	const gaps: NotChecked[] = [
		...(extracted.unsafeRoot || extracted.analysisRootError
			? noteRows("heavyweight analyzers", coldNote)
			: idRows(genuinelyColdIds, (id) =>
					projectRunnersRequested
						? formatNotRunEntry(id, extracted.coldReasons)
						: notRequestedReason(host),
				)),
		...idRows(
			partialIds,
			(id) => extracted.partialReasons?.[id] ?? "coverage is incomplete",
		),
		...failedAnalyzers.map(({ id, summary }) => ({
			what: id,
			reason: summary,
		})),
		...idRows([...abortedIds], () => abortedNote.trim()),
		...noteRows("test-runner", testRunnerEditScopedNote),
		...noteRows("project walk", walkUnsafeRootNote),
		...noteRows("project scan", scanTruncatedNote),
		...noteRows("generated files", generatedSkipNote),
		...noteRows("project scan", cheapScanRan ? "" : cheapScanStatusNote),
	];
	return {
		gaps,
		partialIds,
		coldNote,
		partialNote,
		testRunnerEditScopedNote,
		failedAnalyzers,
		failedNote,
		walkUnsafeRoot,
		walkUnsafeRootNote,
		scanTruncatedNote,
		generatedSkipNote,
		cheapScanStatusNote,
		abortedNote,
		freshNote,
		cachedAgeMs,
		cachedAgeNote,
	};
}
