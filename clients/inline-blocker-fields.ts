/**
 * The derived fields of an inline-blocker record, from the blocking diagnostics
 * it was rendered from (#1561 F1, #1641 F2).
 *
 * Two writers build `InlineBlockerRecord`s: the pipeline's per-edit verdict
 * (`clients/pipeline.ts`) and the collect-later merge
 * (`BlockerLedger.recordDeferredInlineBlockers`, #3814). The deferred
 * writer once re-derived `lines` without the own-file filter, and a foreign line
 * number retired the whole record at the past-EOF sweep (AGENTS.md shape 24: a
 * second writer that skipped the first writer's normalization). Both writers
 * call these two functions instead.
 */

import * as path from "node:path";
import { isAbsolute } from "node:path";
import type { Diagnostic, OriginUnknownReason } from "./dispatch/types.js";
import { normalizeEphemeralMapKey } from "./path-utils.js";

/**
 * #1561 F1: the source id ONE blocking diagnostic is attributed to. The single
 * derivation `inlineBlockerSources` and the per-source row retirement
 * (`retireInlineBlockerOnConfirmedClean`, #4990) both read, so a verdict's
 * coverage and a row's provenance cannot drift apart.
 */
export function inlineBlockerSourceOf(
	diagnostic: Pick<Diagnostic, "tool">,
): string {
	return diagnostic.tool?.trim() || "unknown";
}

/**
 * #1561 F1: taken from the very diagnostics the record's text was rendered
 * from, so the provenance can never disagree with the text it guards. An
 * untagged diagnostic contributes the literal "unknown", which no verdict
 * claims coverage for — it pins the entry rather than silently widening what an
 * LSP check is allowed to clear.
 */
export function inlineBlockerSources(
	blockers: readonly Diagnostic[],
): string[] {
	return [...new Set(blockers.map(inlineBlockerSourceOf))];
}

/**
 * #1641 review F2: the blocker array is NOT guaranteed to be scoped to THIS
 * file — a chart-wide runner (helm-lint, helm-render) reports blocking
 * diagnostics against other files in the chart (e.g. `values.yaml`) alongside
 * `filePath`. The precedent every per-file runner already follows
 * (dotnet-build.ts, javac.ts) is to drop cross-file rows before they reach a
 * per-file record. Without the filter, a cross-file line count gets attributed
 * to THIS file's past-EOF check and can demote an in-bounds, fully valid
 * blocker for content the diagnostic never described.
 *
 * #1641 review round 2 (LOW): `path.resolve` equality doesn't fold case, and an
 * LSP-sourced diagnostic's `filePath` is stamped with realpath canonical casing
 * (dispatch/runners/lsp.ts -> normalizeMapKey) while `filePath` can arrive
 * lowercase-drive on Windows — the drive-letter class from #1139/#1150. A bare
 * `path.resolve` equality then drops EVERY LSP blocker line and the record
 * silently skips the past-EOF gate. `normalizeEphemeralMapKey` slash-folds and
 * (on win32) lowercase-folds both sides with no filesystem I/O — cheap enough
 * for this per-blocker hot-path filter. `pathsEqual` was deliberately NOT used:
 * it calls `realpathSync` per comparison.
 */
export function inlineBlockerLines(
	blockers: readonly Diagnostic[],
	filePath: string,
): number[] {
	return inlineBlockerPlaces(blockers, filePath).map((place) => place.line);
}

/**
 * #5020: whether a blocker row cites a file other than `filePath`: the one
 * own-file test, shared by the record's line list (`inlineBlockerPlacement`)
 * and the retire seams that treat such a row as another file's claim. The two
 * read it the same way, so a row the line list calls "no line in this file" is
 * the row a retire may judge by its cited file.
 *
 * TOTAL over the rows a record holds: a row with no `filePath` is the record's
 * own, never another file's claim, so no caller needs a `d.filePath &&` guard
 * in front of it. `Diagnostic.filePath` is required, so such a row reaches a
 * record only from outside the type system (a persisted or foreign row, which
 * `InlineBlockerRecord.diagnostics` holds as `Diagnostic[]`); without this
 * clause the `normalizeEphemeralMapKey` below dereferences the absent path
 * (`TypeError: Cannot read properties of undefined (reading 'includes')`), so
 * every caller that can see one would have to repeat the guard (AGENTS.md
 * shape 83: one owner per rule).
 *
 * The widget store (`clients/widget-state.ts`) stamps the same answer on its
 * rows (`WidgetDiagnostic.citedFile`), so it asks this function too, with the
 * raw row it is handed: hence the structural parameter.
 *
 * `root`: the project root a relative cited path is resolved against first.
 * ruff, pyright and spotbugs report the edited file by a project-relative
 * path (`edited.py`), and the inline-blocker policy judges a row after that
 * same resolution (`applyInlineBlockerPolicy`), so a caller that renders or
 * judges a raw row with the policy passes its root (#5714 review r1). Absent,
 * the spelling is compared as given.
 */
export function isCrossFileBlocker(
	d: { filePath?: string | undefined },
	filePath: string,
	root?: string,
): boolean {
	if (!d.filePath) return false;
	const cited =
		root !== undefined && !isAbsolute(d.filePath)
			? path.resolve(root, d.filePath)
			: d.filePath;
	return normalizeEphemeralMapKey(cited) !== normalizeEphemeralMapKey(filePath);
}

/** One place a blocker is cited in `filePath`: the line, and the rule that
 *  reported it. */
export interface InlineBlockerPlace {
	line: number;
	rule: string;
}

/**
 * #5008 review r3 (F6): the counted blockers these bytes cannot place, split by
 * WHY. Both causes have a line; only the first one has it in THIS file.
 */
export interface UnplacedBlockerCounts {
	/** Carried from older bytes of this file: the line exists, but not here. */
	movedLine: number;
	/** Another file's row (a chart-wide runner naming `values.yaml` while the
	 *  template is processed), or a blocker with no line at all. */
	noLineInThisFile: number;
}

/**
 * #5008: the places a blocker set is cited at, one per blocker that HAS a place
 * in these bytes, plus the counted remainder by cause. `inlineBlockerLines` is
 * the places' line column, so the record's line list and the agent-facing
 * `Still unfixed` line cannot disagree about which blockers are placeable, and
 * the rendered count cannot disagree with the list it counts (AGENTS.md shape
 * 83: one owner per rule).
 *
 * `rule` falls back to the same source id `inlineBlockerSourceOf` derives, so an
 * untagged blocker reads as `unknown` rather than citing an empty rule.
 */
export function inlineBlockerPlacement(
	blockers: readonly Diagnostic[],
	filePath: string,
): { places: InlineBlockerPlace[]; unplaced: UnplacedBlockerCounts } {
	const places: InlineBlockerPlace[] = [];
	let movedLine = 0;
	for (const d of blockers) {
		// Another file's row (#1641) and a blocker with no line are both "no line
		// in this file"; only a stale carry of THIS file has a line to report.
		// A row that cites no file at all is this record's own (`isCrossFileBlocker`
		// is total), so it is placed when it carries a line.
		if (isCrossFileBlocker(d, filePath)) continue;
		if (typeof d.line !== "number") continue;
		if (d.positionStale) {
			// #4509 (N3): a stale entry's line is from older bytes, so it cites
			// none: the past-EOF sweep would retire the whole record on it.
			movedLine += 1;
			continue;
		}
		places.push({
			line: d.line,
			rule: d.rule?.trim() || inlineBlockerSourceOf(d),
		});
	}
	return {
		places,
		unplaced: {
			movedLine,
			noLineInThisFile: blockers.length - places.length - movedLine,
		},
	};
}

export function inlineBlockerPlaces(
	blockers: readonly Diagnostic[],
	filePath: string,
): InlineBlockerPlace[] {
	return inlineBlockerPlacement(blockers, filePath).places;
}

/**
 * #5008: the bounded place list every one-line blocker text ends with. `total` is the whole
 * blocker population (what the record and the commit gate count), and every one
 * of them is accounted for exactly once: a shown place, the `+N more`
 * remainder, or one of the two counted causes `inlineBlockerPlacement` names.
 * At most five places are shown.
 */
export function formatBlockerPlaces(
	blockers: readonly Diagnostic[],
	filePath: string,
): string {
	const { places, unplaced } = inlineBlockerPlacement(blockers, filePath);
	const shown = places
		.slice(0, MAX_SHOWN_PLACES)
		.map((place) => `L${place.line} ${shortBlockerRule(place.rule)}`);
	const more = places.length - shown.length;
	if (more > 0) shown.push(`+${more} more`);
	const parts: string[] = [];
	if (shown.length > 0) parts.push(` (${shown.join(", ")})`);
	// Review r2 (CodeRabbit PRRT_kwDORt8rec6x4fNi): the count names its SCOPE.
	// Review r3 (F6): and each cause gets its own clause, because they disagree
	// about whether this file has a line at all. A same-file stale carry has one
	// (from older bytes), so counting it as "no line in this file" denied what
	// the row holds; another file's row and a line-less blocker have none here.
	// Verify r4: positionStale only says the carry could not re-place the row in
	// these bytes (the line may be unchanged, e.g. past the hash cap), so the
	// clause claims that and not a move.
	if (unplaced.movedLine > 0)
		parts.push(
			`; ${unplaced.movedLine} whose line could not be re-placed in these bytes`,
		);
	if (unplaced.noLineInThisFile > 0)
		parts.push(`; ${unplaced.noLineInThisFile} with no line in this file`);
	return parts.join("");
}

/** How many places one line names; the rest are a count. */
export const MAX_SHOWN_PLACES = 5;

/** Longest rule id rendered beside a place, so five places stay one line. */
const MAX_SHOWN_RULE_CHARS = 32;

/** #5008: the rule id beside a place, bounded so five places fit one line. */
function shortBlockerRule(rule: string): string {
	return rule.length > MAX_SHOWN_RULE_CHARS
		? `${rule.slice(0, MAX_SHOWN_RULE_CHARS - 1)}\u2026`
		: rule;
}

/** #5784: a sentence appended to a line, with its leading space, or nothing. */
export function noteSuffix(note: string | undefined): string {
	return note === undefined ? "" : ` ${note}`;
}

/**
 * The one line for blockers the agent was already told in full: the ones the
 * delta held back (#4484), and at turn end the ones the transcript still shows
 * (#6599), where `where` names the file. Bounded: at most five places, then a
 * count. #5008: each place carries its rule id, and a blocker the count includes
 * but these bytes cannot place is named rather than dropped. A record without
 * rows counts as one blocker. `untold` of them no text holds in full yet: they
 * are never "reported earlier".
 */
export function stillUnfixedLine(
	blockers: readonly Diagnostic[],
	filePath: string,
	note: string | undefined,
	where = "",
	untold = 0,
): string {
	const count = Math.max(1, blockers.length);
	const told =
		untold === 0 ? " reported earlier" : `, ${untold} not told in full yet`;
	return `🔴 Still unfixed${where}: ${count} blocker${count === 1 ? "" : "s"}${told}${formatBlockerPlaces(blockers, filePath)}.${noteSuffix(note)}`;
}

/**
 * #6603: why a recorded blocker stands although its own tool went silent, in
 * one clause: the tool that still reports it, or the one whose answer is due.
 * `undefined` for any other row, and for one whose other tool gave no verdict
 * on the last write (`unconfirmedBy` words that).
 */
export function restatementClause(
	d: Partial<
		Pick<Diagnostic, "tool" | "serverId" | "heldBy" | "unconfirmedBy">
	>,
): string | undefined {
	const name = (id: string | undefined) =>
		id === undefined || id === "lsp" ? "the language server" : id;
	const own = d.tool === "lsp" ? name(d.serverId) : (d.tool ?? "its tool");
	const repeated = d.heldBy?.find((h) => !h.owes);
	if (repeated === undefined)
		return d.heldBy?.length
			? `${own} is silent; waiting for ${d.heldBy.map((h) => name(h.serverId ?? h.runnerId)).join(", ")}`
			: undefined;
	return d.unconfirmedBy === undefined
		? `${own} is silent; ${name(repeated.serverId ?? repeated.runnerId)} still reports it`
		: undefined;
}

/** Why pi-lens cannot say whether a linter finding is old, as an agent reads it. */
const ORIGIN_UNKNOWN_WHY = {
	"no-answer": "pi-lens has no verdict from it on the old text",
	"over-limit":
		"pi-lens checks the old text of four files at a time, each up to 1 MB",
	"no-capture": undefined,
} as const satisfies Record<OriginUnknownReason, string | undefined>;

/** The short label a row carries where the sentence would hide its message. */
export function originUnknownLabel(d: {
	originUnknown?: OriginUnknownReason | undefined;
}): string | undefined {
	// `withUnknownOrigin` never stamps `no-capture`.
	return d.originUnknown ? "age unknown" : undefined;
}

/**
 * #4483: which of these blockers may be older than the session's first edit,
 * and why pi-lens does not know: one sentence per tool and reason.
 */
export function originUnknownNotes(
	blockers: readonly {
		tool?: string | undefined;
		line?: number | undefined;
		originUnknown?: OriginUnknownReason | undefined;
	}[],
): string[] {
	const notes = new Map<
		string,
		{ tool: string; why: string; at: Set<string> }
	>();
	for (const { tool = "a linter", line, originUnknown } of blockers) {
		const why = originUnknown && ORIGIN_UNKNOWN_WHY[originUnknown];
		if (!why) continue;
		const key = `${tool} ${why}`;
		const note = notes.get(key) ?? { tool, why, at: new Set() };
		note.at.add(line === undefined ? "a finding" : `L${line}`);
		notes.set(key, note);
	}
	return [...notes.values()].map(({ tool, why, at }) => {
		const shown = [...at].slice(0, MAX_SHOWN_PLACES);
		if (at.size > shown.length) shown.push(`+${at.size - shown.length} more`);
		return `pi-lens does not know whether ${shown.join(", ")} (${tool}) ${at.size === 1 ? "is" : "are"} older than this session's first edit: ${why}.`;
	});
}
