/**
 * #5905: what pi-lens tells the agent (session guidance, findings, test
 * failures, notes) is an entry of pi's own session transcript, and the active
 * branch answers "was it delivered?".
 *
 * pi-lens used to add its text to one provider request. No session entry held
 * it, so a resume, a restart or the next prompt lost it (#6552), and pi-lens
 * kept its own record of what it had told. Now pi replays the text, and this
 * module holds the two halves of the exchange: it builds the entry, and it
 * reads the branch back by the ids in `details.deliveries`. pi does not report whether it
 * took an entry that a handler returned: a later handler can replace the list,
 * and pi drops a whole list it cannot validate. So nothing is delivered until
 * the branch holds its id.
 *
 * The state table is in `docs/invariants/session-telemetry.md`.
 */
import type {
	EntryRenderer,
	ExtensionAPI,
	ExtensionContext,
	MessageRenderer,
} from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "./deps/pi-tui.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { DEAD_LINE_ANNOTATION } from "./demoted-finding-render.js";
import { normalizeRuleId } from "./dispatch/rule-id-normalize.js";
import {
	asksOldErrorFixes,
	inFileBeforeNote,
	isOld,
	errorGoneAt,
	noteAnsweredErrors,
	noteCutWarnings,
	noteDroppedWarnings,
	unreadIds,
} from "./dispatch/late-delta.js";
import {
	type Diagnostic,
	isReportedError,
	type RunnerResult,
} from "./dispatch/types.js";
import type { RenderedFor } from "./dispatch/utils/format-utils.js";
import { errorClassName } from "./error-class.js";
import { hashText } from "./finding-identity.js";
import { statFindingPath } from "./freshness.js";
import {
	formatBlockerPlaces,
	inlineBlockerLines,
	isCrossFileBlocker,
	MAX_SHOWN_PLACES,
} from "./inline-blocker-fields.js";
import { recordOwnJsonFault } from "./json-cache-read.js";
import { normalizeMapKey, pathsEqual } from "./path-utils.js";
import { fitLines, fittedLines } from "./tui-fit.js";
import { isFields, isText } from "./turn-end-deliveries.js";

export const FINDING_CUSTOM_TYPE = "pilens:finding";
/**
 * #6623: the terminal's line for what pi-lens added to a tool result. A custom
 * entry: it never reaches the model, and `readTranscript` does not read it.
 */
export const TOLD_LINE_ENTRY_TYPE = "pilens:told";
/** The answers that landed as a run settled; the user has always seen these. */
export const LATE_FINDINGS_CUSTOM_TYPE = "late-auxiliary-findings";

/** What one text tells of one file's blockers. Only `toldBlocker` builds it. */
export interface ToldBlocker {
	/** Relative to the session's cwd, as the text names it. */
	file: string;
	/**
	 * The findings whose own row the text prints, joined by a space: each its
	 * `findingIds` id, "@" and the line the row names.
	 */
	id: string;
	errors: number;
	/**
	 * #6599: the file's other open findings, which an earlier text printed, in
	 * the same form, each with the line the agent last read for it.
	 */
	still?: string | undefined;
	/**
	 * #6623: the text calls them outdated. The last text on a file decides: live
	 * findings and outdated ones never count as told for each other.
	 */
	stale?: true | undefined;
}

/**
 * #6599: a full text whose short form says "the same as before". The reader
 * takes that for the last one, so only the last text on a topic counts: with
 * A, B and A again, the third is told in full.
 */
export interface ToldTopic {
	/** What the short form leaves open: a file, a language, a batch's failures. */
	topic: string;
	/** `hashText` of all that must be equal. */
	id: string;
}

const ROW_KINDS = ["error", "typo", "warn", "style"] as const;

/** #6623: one late linter row, as far as the transcript needs to know it. */
export interface ToldRow {
	/** The file and rule, "/", the message, "@" and the place the row names. */
	id: string;
	kind: (typeof ROW_KINDS)[number];
	/** As the row names it. */
	file: string;
	/**
	 * When the file was last written, as the row was judged. A later write ends
	 * what the row told: reported again, it is news. Absent: it never counts.
	 */
	mtimeMs?: number | undefined;
	/** #6625: told by the one line that stands for errors told in full before. */
	short?: true | undefined;
	/**
	 * #6623: told only by its place and rule (the first listed row of a capped
	 * message). Counts as told for the same write, never as its full text.
	 */
	cut?: true | undefined;
}

const rowKind = (finding: Diagnostic): ToldRow["kind"] => {
	if (
		finding.tool === "typos" ||
		(finding.rule ?? finding.id).startsWith("typos:")
	)
		return "typo";
	if (isReportedError(finding)) return "error";
	return finding.severity === "warning" ? "warn" : "style";
};

/**
 * #6623: names one late row by what it prints. The place is part of it: a row
 * that moved names a line the agent does not hold. The ast-grep server's
 * `ast-grep:<id>` and napi's `<id>` with its `[category]` label are one row.
 */
export function toldRow(
	finding: Diagnostic,
	file: string,
	filePath: string,
): ToldRow {
	const rule = finding.rule ?? finding.id;
	const message =
		finding.tool === "ast-grep-napi"
			? finding.message.replace(/^\[[^\]]*\] /, "")
			: finding.message;
	const facts = statFindingPath(filePath);
	return {
		// The path, not the shown name: two packages can name theirs alike.
		id: `${hashText(
			JSON.stringify([normalizeMapKey(filePath), normalizeRuleId(rule)]),
		)}/${hashText(message.trim())}@${finding.line ?? 1}:${finding.column ?? 1}`,
		kind: rowKind(finding),
		file,
		...(facts.state === "present" ? { mtimeMs: facts.mtimeMs } : {}),
	};
}

/** Call for each finished late answer of a checker, a clean one too. */
export function noteLateAnswer(
	filePath: string,
	checker: string,
	findings: readonly Diagnostic[],
): void {
	const ownKey = normalizeMapKey(filePath);
	const byPath = new Map<string, { path: string; rows: Diagnostic[] }>();
	const add = (path: string, one?: Diagnostic): void => {
		const key = normalizeMapKey(path);
		const group = byPath.get(key);
		if (group) {
			if (one) group.rows.push(one);
		} else byPath.set(key, { path, rows: one ? [one] : [] });
	};
	for (const one of findings) add(one.filePath ?? filePath, one);
	// The answer's own file is recorded even when it reported nothing.
	if (!byPath.has(ownKey)) add(filePath);
	for (const { path, rows } of byPath.values()) {
		const facts = statFindingPath(path);
		if (facts.state !== "present") continue;
		const errors = rows.filter(isReportedError);
		noteAnsweredErrors(
			path,
			checker,
			new Set(errors.map((one) => rowFinding(toldRow(one, "", path)))),
			facts.mtimeMs,
		);
	}
}

/** Call for a run that is dropped, for an edit replaced the text it judged. */
export function noteDroppedRun(
	filePath: string,
	result: Pick<RunnerResult, "diagnostics" | "lineHashes">,
): void {
	const ownKey = normalizeMapKey(filePath);
	const byPath = new Map<string, { path: string; rows: Diagnostic[] }>();
	for (const one of result.diagnostics) {
		if (one.lateDelta !== undefined || isReportedError(one)) continue;
		const path = one.filePath ?? filePath;
		const key = normalizeMapKey(path);
		const group = byPath.get(key);
		if (group) group.rows.push(one);
		else byPath.set(key, { path, rows: [one] });
	}
	for (const [key, { path, rows }] of byPath)
		noteDroppedWarnings(
			path,
			rows.map((one) => toldRow(one, "", path).id),
			key === ownKey ? result.lineHashes : undefined,
		);
}

/** The finding a row names, wherever it stands. */
const rowFinding = ({ id }: ToldRow): string => id.split("@")[0] ?? id;
const rowPlace = ({ id }: ToldRow): string => id.split("@")[1] ?? "";
const rowRule = (finding: string): string => finding.split("/")[0] ?? "";

/** What was told as a warning is news as an error. */
const covers = (
	told: Pick<ToldRow, "kind"> | undefined,
	row: ToldRow,
): boolean =>
	told !== undefined && (row.kind !== "error" || told.kind === "error");

export type DeliverySource =
	| "session-guidance"
	| "turn-end"
	| "reminder"
	| "test-findings"
	| "agent-nudge"
	| "late-findings";

/** One waiting text an entry carries. The id names it until it is settled. */
export interface EntryDelivery {
	id: string;
	source: DeliverySource;
}

interface FindingDetails {
	deliveries: { id: string; source: DeliverySource | "tool-result" }[];
	blockers?: ToldBlocker[] | undefined;
	/** Files whose blocker the text calls resolved. */
	resolved?: string[] | undefined;
	/** `sectionId` of each paragraph of the commit gate's record, and of each general text, in the text. */
	sections?: string[] | undefined;
	topics?: ToldTopic[] | undefined;
	/** #6623: the late linter rows the text prints whole. */
	rows?: ToldRow[] | undefined;
}

export interface FindingMessage {
	customType: string;
	content: string;
	display: boolean;
	details: FindingDetails;
}

/**
 * #6599: one id per finding: its tool, rule and exact message, and the other
 * file it names. The line is not part of it: an edit above moves a finding
 * without making it news, and its short line has the new place. So the tool
 * result and the turn end name a finding alike, however each words the block
 * around it.
 */
export function findingIds(
	rows: readonly Pick<Diagnostic, "tool" | "rule" | "message" | "filePath">[],
	owner: RenderedFor,
): string[] {
	return rows.map((row) => {
		const other = isCrossFileBlocker(row, owner.editedFile, owner.root);
		return hashText(
			JSON.stringify([
				row.tool,
				row.rule,
				row.message,
				other ? row.filePath : "",
			]),
		);
	});
}

/** One open finding of a file, as the texts and the transcript name it. */
export interface OpenFinding {
	id: string;
	/** Its line in this file, or "" when these bytes cannot place it. */
	line: string;
	/** What a row that states it in full prints; each renderer has one form. */
	rows: readonly string[];
}

/** A finding the transcript shows; an entry from before #6599 names no line. */
export interface ToldFinding {
	id: string;
	line: string | undefined;
}

/** One the transcript shows, and the line it was last named at. */
export type ShownFinding = OpenFinding & { was: string | undefined };

export const openFindings = <T extends Diagnostic>(
	rows: readonly T[],
	owner: RenderedFor,
): (OpenFinding & { row: T })[] => {
	const ids = findingIds(rows, owner);
	return rows.map((row, index) => {
		const { message, rule, column } = row;
		const at = row.line || 1;
		return {
			id: ids[index] ?? "",
			line: inlineBlockerLines([row], owner.editedFile).join(""),
			rows: [
				`L${at}: ${message}`,
				`L${at} ${DEAD_LINE_ANNOTATION}: ${message}`,
				`:${row.line}:${column} [${rule}] ${message}`,
				...(row.line ? [] : [message]),
			].map(oneLine),
			row,
		};
	});
};

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * A file's open findings against the ones the transcript shows: those no
 * replayed text prints, and those the short line can stand for. Equal findings
 * are told apart by their lines only. A moved one goes first in the short line:
 * its places go to what the agent does not know.
 */
export function splitTold<T extends OpenFinding>(
	findings: readonly T[],
	shown: readonly ToldFinding[],
): { fresh: T[]; still: (T & ShownFinding)[]; known: boolean } {
	const left = [...shown];
	const take = (admits: (one: ToldFinding) => boolean) => {
		const at = left.findIndex(admits);
		return at < 0 ? undefined : left.splice(at, 1)[0];
	};
	const inPlace = new Set(
		findings.filter(({ id, line }) =>
			take((one) => one.id === id && one.line === line),
		),
	);
	const fresh: T[] = [];
	const moved: (T & ShownFinding)[] = [];
	for (const finding of findings) {
		if (inPlace.has(finding)) continue;
		const before = take(({ id }) => id === finding.id);
		if (before) moved.push({ ...finding, was: before.line });
		else fresh.push(finding);
	}
	const still = [...inPlace].map((one) => ({ ...one, was: one.line }));
	return {
		fresh,
		still: [...moved, ...still],
		known: inPlace.size === findings.length && left.length === 0,
	};
}

/** The fresh rows a text prints, each match consumed once. */
function printedOpenFindings<F extends OpenFinding>(
	text: string,
	told: { fresh: readonly F[]; cut?: boolean | undefined },
): F[] {
	let seen = oneLine(text);
	const printed = told.fresh.filter(({ rows }) => {
		const row = rows.find((one) => seen.includes(one));
		// Taken out, so that an equal finding needs a row of its own.
		if (row !== undefined) seen = seen.replace(row, () => "\n");
		return row !== undefined;
	});
	// A row longer than the cap is never whole. Its start is all the agent can
	// get, and if it did not count it would come back at every prompt.
	if (told.cut && printed.length === 0) printed.push(...told.fresh.slice(0, 1));
	return printed;
}

/** The rows a text prints as blocker findings, in the same order as {@link toldBlocker}. */
export function toldBlockerRows<F extends OpenFinding & { row: Diagnostic }>(
	text: string,
	told: { file: string; fresh: readonly F[]; cut?: boolean | undefined },
): ToldRow[] {
	return printedOpenFindings(text, told).map(({ row }) =>
		toldRow(row, told.file, row.filePath ?? told.file),
	);
}

/**
 * What `text` tells of one file. The one place that decides it, for every
 * surface: a finding counts only when the text as sent prints its row, and a
 * new line of an earlier one only when the short line prints it.
 */
export function toldBlocker(
	text: string,
	told: {
		file: string;
		/** Rendered as rows. */
		fresh: readonly OpenFinding[];
		/** Rendered by `stillUnfixedLine`, in its order. */
		still: readonly ShownFinding[];
		/** That line, when the text was made with one. */
		stillLine?: string | undefined;
		/** The message cap cut the text. */
		cut?: boolean | undefined;
		stale?: boolean | undefined;
	},
): ToldBlocker {
	const { file, fresh, still, stillLine } = told;
	const printed = printedOpenFindings(text, told);
	const lineShown = stillLine !== undefined && text.includes(stillLine);
	let places = 0;
	return {
		file,
		id: printed.map(({ id, line }) => `${id}@${line}`).join(" "),
		errors: Math.max(1, fresh.length + still.length),
		still: still
			.map(({ id, line, was }) => {
				const named =
					lineShown && (line === "" || ++places <= MAX_SHOWN_PLACES);
				const at = named ? line : was;
				return at === undefined ? id : `${id}@${at}`;
			})
			.join(" "),
		...(told.stale ? { stale: true } : {}),
	};
}

/** Names one paragraph of the commit gate's record (`recordedBlockerText`), or one general text. */
export const sectionId = (paragraph: string): string => hashText(paragraph);

/** What the reader of one session's transcript can ask. */
export interface TranscriptView {
	/** pi took the entry: the active branch holds it, compacted away or not. */
	committed(deliveryId: string): boolean;
	/** The next request replays the entry: on the branch, and not compacted. */
	visible(deliveryId: string): boolean;
	/**
	 * The file's findings that the next request replays and no later text ends,
	 * each with the line it was last named at. `stale` asks for the ones it
	 * calls outdated.
	 */
	shownFindings(file: string, stale?: boolean): readonly ToldFinding[];
	/**
	 * The next request replays this late linter row (`toldRow`), and its file was
	 * not written since the row was told. A warning's row does not count for the
	 * same finding as an error.
	 */
	showsRow(row: ToldRow): boolean;
	/**
	 * #6623: the transcript told this row at its own place at an earlier write,
	 * whole or cut. Never-told rows are listed before these.
	 */
	toldBefore(row: ToldRow): boolean;
	/**
	 * #6625: the places of the errors like this one whose full row the next
	 * request replays, told before the file's last write: one for each such
	 * error. A row told since tells its own place only ({@link showsRow}). None
	 * when they were told before `goneAt`: that error was fixed and is back.
	 */
	shownInFull(row: ToldRow, goneAt?: number): readonly string[];
	/**
	 * #6623: every finding of these rows, as often as they hold it, already
	 * started a request since the user's last prompt, wherever it stood then. A
	 * fix that fails each time would otherwise keep the agent running.
	 */
	startedRequest(rows: readonly ToldRow[]): boolean;
	/** The next request replays this paragraph or general text. */
	showsSection(id: string): boolean;
	/** The last text on `topic` that the next request replays is this one. */
	showsLast(told: ToldTopic): boolean;
}

type SessionReader = Pick<
	ExtensionContext["sessionManager"],
	"getBranch" | "buildContextEntries"
>;

const isTold = (value: unknown): value is ToldBlocker =>
	isFields(value) &&
	isText(value.file) &&
	isText(value.id) &&
	typeof value.errors === "number" &&
	(value.still === undefined || isText(value.still)) &&
	(value.stale === undefined || value.stale === true);

const isTopic = (value: unknown): value is ToldTopic =>
	isFields(value) && isText(value.topic) && isText(value.id);

const isRow = (value: unknown): value is ToldRow =>
	isFields(value) &&
	isText(value.id) &&
	isText(value.file) &&
	(value.mtimeMs === undefined || typeof value.mtimeMs === "number") &&
	(value.short === undefined || value.short === true) &&
	(value.cut === undefined || value.cut === true) &&
	ROW_KINDS.some((kind) => kind === value.kind);

const isDelivery = (
	value: unknown,
): value is FindingDetails["deliveries"][number] =>
	isFields(value) && isText(value.id) && isText(value.source);

/** An entry written before one entry could carry several texts names its one id here. */
const singleDelivery = (
	raw: Record<string, unknown>,
): { id: unknown; source: unknown }[] | undefined =>
	raw.deliveryId === undefined
		? undefined
		: [{ id: raw.deliveryId, source: raw.source ?? "turn-end" }];

/**
 * The one reader of an entry's `details`, which come back from a session file:
 * a damaged row is dropped alone, so it never takes the hook with it.
 */
function readDetails(raw: unknown): FindingDetails | undefined {
	if (!isFields(raw)) return undefined;
	const deliveries = raw.deliveries ?? singleDelivery(raw);
	if (deliveries === undefined) return undefined;
	let damaged = false;
	const rows = <T>(
		value: unknown,
		admits: (item: unknown) => item is T,
	): T[] => {
		if (value === undefined) return [];
		const kept = Array.isArray(value) ? value.filter(admits) : [];
		damaged ||= !Array.isArray(value) || kept.length !== value.length;
		return kept;
	};
	const details: FindingDetails = {
		deliveries: rows(deliveries, isDelivery),
		blockers: rows(raw.blockers, isTold),
		resolved: rows(raw.resolved, isText),
		sections: rows(raw.sections, isText),
		topics: rows(raw.topics, isTopic),
		rows: rows(raw.rows, isRow),
	};
	if (damaged)
		recordOwnJsonFault(
			"pilens:finding entry",
			"wrong-shape",
			new TypeError("a row of the entry's details is damaged"),
			"the damaged row is dropped; the entry's other rows are read",
		);
	return details;
}

/** The key of pi-lens's records in the `details` of another tool's result. */
const TOOL_RESULT_KEY = "pi-lens";

/** #6599: a text pi-lens adds to a tool result, and what it tells. */
export interface ToldText extends Pick<
	FindingDetails,
	"blockers" | "sections" | "topics" | "rows"
> {
	text: string;
	/** #6623: the text is only the clean line; not stored. */
	allClear?: boolean | undefined;
}

/**
 * A tool result's `details` with the record of what its pi-lens texts tell. pi
 * stores `details` with the result and never sends them to the model. Undefined
 * leaves them as they are: nothing was told, or they are no plain object, and
 * the turn end then tells it again.
 */
export function withToldTexts(
	details: unknown,
	told: readonly ToldText[],
): Record<string, unknown> | undefined {
	if (told.length === 0 || (details !== undefined && !isFields(details)))
		return undefined;
	const rows: FindingDetails[] = told.map(
		({ text, allClear: _allClear, ...rest }) => ({
			deliveries: [{ id: hashText(text), source: "tool-result" }],
			...rest,
		}),
	);
	return { ...details, [TOOL_RESULT_KEY]: rows };
}

/**
 * What a tool result still tells. Another extension can replace the content
 * after pi-lens returned it, so a record counts only while its text is there.
 */
function toolResultDetails(message: {
	content: unknown;
	details?: unknown;
}): FindingDetails[] {
	const raw = isFields(message.details)
		? message.details[TOOL_RESULT_KEY]
		: undefined;
	if (!Array.isArray(raw) || !Array.isArray(message.content)) return [];
	const texts = new Set(
		message.content.flatMap((block: unknown) =>
			isFields(block) && isText(block.text) ? [hashText(block.text)] : [],
		),
	);
	return raw.flatMap((row) => {
		const details = readDetails(row);
		return details?.deliveries.some(({ id }) => texts.has(id)) ? [details] : [];
	});
}

function detailsOf(
	entries: ReturnType<SessionReader["getBranch"]>,
): FindingDetails[] {
	return entries.flatMap((entry) => {
		if (entry.type === "message")
			return entry.message.role === "toolResult"
				? toolResultDetails(entry.message)
				: [];
		if (
			entry.type !== "custom_message" ||
			(entry.customType !== FINDING_CUSTOM_TYPE &&
				entry.customType !== LATE_FINDINGS_CUSTOM_TYPE)
		)
			return [];
		const details = readDetails(entry.details);
		return details ? [details] : [];
	});
}

const ANSWERED: ReadonlySet<unknown> = new Set(["stop", "length", "toolUse"]);

/**
 * Whether a message is the model's answer to a request: only an assistant
 * message has a stop reason, and a failed or an interrupted request another one.
 */
export const isModelAnswer = (message: unknown): boolean =>
	isFields(message) && ANSWERED.has(message.stopReason);

/** The findings one field of a `ToldBlocker` names. */
const named = (told: string): ToldFinding[] =>
	told.split(" ").flatMap((one) => {
		const [id, line] = one.split("@");
		return id ? [{ id, line }] : [];
	});

/** The told rows of one finding, as its file's last told write left them. */
interface ShownRows {
	mtimeMs: number | undefined;
	/** By place; `full`: the error's whole row is still there to read. */
	places: Map<
		string,
		{ kind: ToldRow["kind"]; full: boolean; cut?: true | undefined }
	>;
	/** Full rows of earlier writes that no short line has stood for yet. */
	earlier: number;
	/** The last write before `mtimeMs` that this finding was told at. */
	earlierMs: number | undefined;
}

const fullPlaces = (shown: ShownRows | undefined): string[] =>
	[...(shown?.places ?? [])].flatMap(([place, { full }]) =>
		full ? [place] : [],
	);

/** A row told after a write replaces what its finding told before the write. */
function addShownRow(all: Map<string, ShownRows>, row: ToldRow): void {
	const finding = rowFinding(row);
	const before = all.get(finding);
	const shown =
		before && before.mtimeMs === row.mtimeMs
			? before
			: {
					mtimeMs: row.mtimeMs,
					places: new Map(),
					earlier: fullPlaces(before).length,
					earlierMs: before?.mtimeMs,
				};
	all.set(finding, shown);
	const at = rowPlace(row);
	// One finding reported as an error and as a warning is the error.
	if (shown.places.get(at)?.kind === "error" && row.kind !== "error") return;
	// A short line is only as good as the full text it stands for: compacted
	// away, the error is told in full again.
	const full = row.short
		? shown.places.get(at)?.full === true || shown.earlier-- > 0
		: row.kind === "error" && row.cut !== true;
	shown.places.set(at, {
		kind: row.kind,
		full,
		...(row.cut === true ? { cut: true as const } : {}),
	});
}

/**
 * The short line names an error by its place and rule. With A told, then B of
 * the same rule after a write that A is not reported for, "as before" would
 * read as B: A's full text no longer counts (#6599).
 */
function endReplacedErrors(
	all: Map<string, ShownRows>,
	told: readonly ToldRow[],
): void {
	for (const row of told) {
		if (row.kind !== "error" || row.short) continue;
		const rule = rowRule(rowFinding(row));
		for (const [finding, shown] of all)
			if (
				rowRule(finding) === rule &&
				shown.mtimeMs !== row.mtimeMs &&
				// #6623: a row told only by place and rule has no full text for
				// the short line to misname; keep its mark so the told-before
				// ordering still puts it after the rows nobody has told.
				fullPlaces(shown).length > 0
			)
				all.delete(finding);
	}
}

/** What one late message told, counted: the errors apart from the rest. */
function countFindings(rows: readonly ToldRow[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const row of rows) {
		const key = `${rowFinding(row)}${row.kind === "error" ? " error" : ""}`;
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return counts;
}

/** Reads the session on the first question, once: a view lasts one hook. */
export function readTranscript(session: SessionReader): TranscriptView {
	let branch: Set<string> | undefined;
	let started: Map<string, number> | undefined;
	let context:
		| {
				ids: Set<string>;
				blockers: Map<string, { stale: boolean; findings: ToldFinding[] }>;
				sections: Set<string>;
				topics: Map<string, string>;
				rows: Map<string, ShownRows>;
		  }
		| undefined;
	const replayed = () => {
		if (context) return context;
		const ids = new Set<string>();
		const blockers = new Map<
			string,
			{ stale: boolean; findings: ToldFinding[] }
		>();
		const sections = new Set<string>();
		const topics = new Map<string, string>();
		const rows = new Map<string, ShownRows>();
		for (const details of detailsOf(session.buildContextEntries())) {
			for (const { id } of details.deliveries) ids.add(id);
			for (const id of details.sections ?? []) sections.add(id);
			for (const row of details.rows ?? []) addShownRow(rows, row);
			endReplacedErrors(rows, details.rows ?? []);
			for (const { topic, id } of details.topics ?? []) topics.set(topic, id);
			for (const file of details.resolved ?? []) blockers.delete(file);
			// A later text about a file states what is open there: a finding it
			// names in neither form is over, so its return is news.
			for (const told of details.blockers ?? []) {
				const { file, id, still = "", stale = false } = told;
				const before = (blockers.get(file)?.findings ?? []).map(
					(one) => one.id,
				);
				const kept = named(still).filter(({ id: one }) => {
					const at = before.indexOf(one);
					if (at >= 0) before.splice(at, 1);
					return at >= 0;
				});
				blockers.set(file, { stale, findings: [...named(id), ...kept] });
			}
		}
		context = { ids, blockers, sections, topics, rows };
		return context;
	};
	return {
		committed: (id) => {
			branch ??= new Set(
				detailsOf(session.getBranch()).flatMap(({ deliveries }) =>
					deliveries.map(({ id }) => id),
				),
			);
			return branch.has(id);
		},
		visible: (id) => replayed().ids.has(id),
		shownFindings: (file, stale = false) => {
			const shown = replayed().blockers.get(file);
			return shown?.stale === stale ? shown.findings : [];
		},
		showsRow: (row) => {
			const shown = replayed().rows.get(rowFinding(row));
			const told = shown?.places.get(rowPlace(row));
			return (
				shown?.mtimeMs !== undefined &&
				row.mtimeMs !== undefined &&
				// Both are the file's own time: equal stamps are the same write,
				// and an older stamp is another write (a restore).
				row.mtimeMs === shown.mtimeMs &&
				// A short line tells an error only while its full text is there; a
				// clipped first row was told, but is not its full text, and a cut
				// place covers an error only when it was told as an error.
				(row.kind === "error"
					? told?.full === true || (told?.cut === true && told.kind === "error")
					: told !== undefined)
			);
		},
		toldBefore: (row) => {
			const shown = replayed().rows.get(rowFinding(row));
			const place = shown?.places.get(rowPlace(row));
			return (
				shown?.mtimeMs !== undefined &&
				row.mtimeMs !== undefined &&
				shown.mtimeMs !== row.mtimeMs &&
				place !== undefined
			);
		},
		shownInFull: (row, goneAt) => {
			const shown = replayed().rows.get(rowFinding(row));
			if (!shown) return [];
			const since = shown.mtimeMs === row.mtimeMs;
			const toldMs = since ? shown.earlierMs : shown.mtimeMs;
			if (goneAt !== undefined && (toldMs ?? goneAt) < goneAt) return [];
			// A place told only by its place and rule has no full text to stand
			// for it; another place's full row is not its own.
			const own = shown.places.get(rowPlace(row));
			if (own?.cut === true && own.full !== true) return [];
			return since
				? Array.from({ length: Math.max(0, shown.earlier) }, () => "")
				: fullPlaces(shown);
		},
		startedRequest: (rows) => {
			if (!started) {
				started = new Map();
				for (const entry of session.getBranch()) {
					if (entry.type === "message" && entry.message.role === "user")
						started.clear();
					if (
						entry.type === "custom_message" &&
						entry.customType === LATE_FINDINGS_CUSTOM_TYPE
					)
						for (const [key, count] of countFindings(
							readDetails(entry.details)?.rows ?? [],
						))
							started.set(key, Math.max(count, started.get(key) ?? 0));
				}
			}
			return [...countFindings(rows)].every(
				([key, count]) => count <= (started?.get(key) ?? 0),
			);
		},
		showsSection: (id) => replayed().sections.has(id),
		showsLast: ({ topic, id }) => replayed().topics.get(topic) === id,
	};
}

/**
 * The entry for the texts one hook delivers. `show` is `contextInjection.show` or the
 * session's `/lens-context-show-toggle`, read now: pi stores `display` with the
 * entry, so the switch reaches new entries only. It never changes the text.
 */
export function findingMessage(
	finding: FindingDetails & { content: string },
	show: boolean,
): FindingMessage {
	const { content, ...details } = finding;
	return {
		customType: FINDING_CUSTOM_TYPE,
		content,
		display: show,
		details,
	};
}

/** The late answers' entry, which starts a request and is always shown. */
export const lateFindingsMessage = (
	content: string,
	blockers: ToldBlocker[],
	rows: ToldRow[] = [],
): FindingMessage => ({
	customType: LATE_FINDINGS_CUSTOM_TYPE,
	content,
	display: true,
	details: {
		deliveries: [{ id: hashText(content), source: "late-findings" }],
		blockers,
		...(rows.length === 0 ? {} : { rows }),
	},
});

const SOURCE_TITLES: Record<string, string> = {
	"session-guidance": "session guidance",
	"test-findings": "test findings",
	"agent-nudge": "a note",
};

const KIND_NAMES: Record<ToldRow["kind"], [string, string]> = {
	error: ["error", "errors"],
	typo: ["possible typo", "possible typos"],
	warn: ["warning", "warnings"],
	style: ["style note", "style notes"],
};

const inFiles = (files: readonly string[]): string => {
	const names = [...new Set(files)];
	return names.length === 1 ? `${names[0]}` : `${names.length} files`;
};

/** "1 error and 2 warnings". */
const countRows = (rows: readonly Pick<ToldRow, "kind">[]): string =>
	ROW_KINDS.flatMap((kind) => {
		const count = rows.filter((row) => row.kind === kind).length;
		return count ? [`${count} ${KIND_NAMES[kind][count === 1 ? 0 : 1]}`] : [];
	}).join(" and ");

/** A rule's text up to its first full stop before a new sentence. */
const firstSentence = (message: string): string =>
	oneLine(message).split(/(?<=[.!?]) (?=[A-Z])/u)[0] ?? "";

/** The message without the rule tag some tools begin it with. */
const withoutRule = (message: string, rule: string): string =>
	message.startsWith(`[${rule}] `)
		? message.slice(rule.length + "[] ".length)
		: message;

/**
 * #6623: one late finding as its message prints it: place, rule and the first
 * sentence, so a long rule text does not push the row past the message cap.
 */
export const lateRowLine = (file: string, finding: Diagnostic): string => {
	const rule = finding.rule ?? finding.id;
	return `  ${file}:${finding.line ?? 1}:${finding.column ?? 1} [${rule}] ${firstSentence(withoutRule(finding.message, rule))}${inFileBeforeNote(finding)}`;
};

/** What to say of the rows of one late answer or one edit ({@link splitLateRows}). */
export interface SplitRows {
	/** Told in full. */
	listed: Diagnostic[];
	/** Old and unplaced errors whose full text the next request replays. */
	repeated: Diagnostic[];
	/** The one line that stands for `repeated`, empty when there are none. */
	repeatedLine: string;
	/** Warnings pi-lens cannot place, and the line that counts them. */
	unknown: Diagnostic[];
	unknownLine: string;
	/** How many rows delta hides. */
	old: number;
	/** How many rows were told since the file was last written. */
	alreadyTold: number;
	/** The record of each listed and each repeated row. */
	rowOf: ReadonlyMap<Diagnostic, ToldRow>;
	/**
	 * #6623: listed rows the transcript told at an earlier write, whole or cut.
	 * They are listed after the rows no text has told yet.
	 */
	toldBefore: ReadonlySet<Diagnostic>;
}

/**
 * #6623, #6625: what the edit, turn end and idle say of a file's rows. A row
 * told since the file's last write is told by it. After a write every error is
 * told again: in full, or on the short line while the transcript shows its full
 * text; a new one is always told in full. A warning is listed only when it is
 * new, or when no message told it while it was new ({@link unreadIds}).
 */
export function splitLateRows(
	found: readonly Diagnostic[],
	about: {
		/** The file as the text names it, and its path. */
		file: string;
		filePath: string;
		/** The display name of a row's own file when it is another file. */
		fileOf?: ((filePath: string) => string) | undefined;
		/** Absent (MCP): nothing counts as told. */
		transcript?:
			| Pick<TranscriptView, "showsRow" | "shownInFull" | "toldBefore">
			| undefined;
		/** The rows the message holds already (the ast-grep twin). */
		composed?: ReadonlyMap<string, ToldRow> | undefined;
	},
): SplitRows {
	const { file, transcript } = about;
	const fileFor = (filePath: string): string =>
		pathsEqual(filePath, about.filePath)
			? file
			: (about.fileOf?.(filePath) ?? filePath);
	const rowOf = new Map<Diagnostic, ToldRow>();
	const seen = new Map<string, ToldRow>();
	const full = new Map<string, string[]>();
	/** Read once per file, and only when a warning asks. */
	const unread = new Map<string, ReadonlySet<string>>();
	const unreadOf = (filePath: string): ReadonlySet<string> => {
		let ids = unread.get(filePath);
		if (!ids) {
			ids = unreadIds(filePath);
			unread.set(filePath, ids);
		}
		return ids;
	};
	const marked: { finding: Diagnostic; row: ToldRow; left: string[] }[] = [];
	const unknown: Diagnostic[] = [];
	let old = 0;
	let alreadyTold = 0;
	for (const finding of found) {
		const rowPath = finding.filePath ?? about.filePath;
		const row = toldRow(finding, fileFor(rowPath), rowPath);
		if (
			covers(seen.get(row.id), row) ||
			covers(about.composed?.get(row.id), row) ||
			transcript?.showsRow(row)
		) {
			alreadyTold += 1;
			continue;
		}
		seen.set(row.id, row);
		const isError = isReportedError(finding);
		if (
			!isError &&
			finding.lateDelta !== undefined &&
			!unreadOf(rowPath).has(row.id)
		) {
			if (isOld(finding)) old += 1;
			else unknown.push(finding);
			continue;
		}
		rowOf.set(finding, row);
		if (!isError || finding.lateDelta === undefined) continue;
		const id = rowFinding(row);
		// A cut place has no full text of its own; it must not inherit another
		// place's full text from the shared pool.
		const available =
			transcript?.shownInFull(row, errorGoneAt(rowPath, id)) ?? [];
		if (available.length === 0) continue;
		const left: string[] = full.get(id) ?? [...available];
		full.set(id, left);
		marked.push({ finding, row, left });
	}
	// Equal errors: those that stand where their full row says come first, then
	// as many moved ones as the transcript shows. One more is told in full.
	const repeated = new Set<Diagnostic>();
	const repeat = (one: (typeof marked)[number], at: number): void => {
		if (at < 0 || repeated.has(one.finding)) return;
		one.left.splice(at, 1);
		repeated.add(one.finding);
		rowOf.set(one.finding, { ...one.row, short: true });
	};
	for (const one of marked) repeat(one, one.left.indexOf(rowPlace(one.row)));
	for (const one of marked) repeat(one, one.left.length - 1);
	const same = [...repeated];
	const [first] = same;
	const single = same.length === 1;
	const asks = asksOldErrorFixes() && same.some(isOld);
	const more = unknown.length;
	const named = (first && rowOf.get(first)?.file) || file;
	const listed = [...rowOf.keys()].filter((one) => !repeated.has(one));
	const toldBefore = new Set<Diagnostic>();
	for (const one of listed) {
		const row = rowOf.get(one);
		if (row && transcript?.toldBefore(row)) toldBefore.add(one);
	}
	// #6623: an error told at any earlier write, whole or cut, goes after the
	// rows no text has told yet, so a row longer than a message cannot lead
	// every message and starve the rows behind it.
	const order = (one: Diagnostic): number =>
		(toldBefore.has(one) ? 1 : 0) * ROW_KINDS.length +
		ROW_KINDS.indexOf(rowKind(one));
	listed.sort((a, b) => order(a) - order(b));
	return {
		listed,
		repeated: same,
		repeatedLine: first
			? `The same ${same.length} error${single ? "" : "s"} as before ${single ? "is" : "are"} still in ${named}${formatBlockerPlaces(same, first.filePath)}${asks ? `; fix ${single ? "it" : "them"} too` : ""}.`
			: "",
		unknown,
		// The printed rows are the listed and the repeated ones (`rowOf`).
		unknownLine: unknownNewnessLine(more, rowOf.size > 0),
		old,
		alreadyTold,
		rowOf,
		toldBefore,
	};
}

/**
 * What a text says of `count` notes nobody can call new; "" for none.
 * `listsOthers`: the text already names findings above the line, so the count
 * is "more" than them. Without them there is nothing to be more than (#6636).
 */
export function unknownNewnessLine(
	count: number,
	listsOthers: boolean,
): string {
	return count
		? `pi-lens cannot tell whether ${count}${listsOthers ? " more" : ""} note${count === 1 ? " is" : "s are"} new; not listed.`
		: "";
}

/** What became of the warnings `split` lists: `printed`, or cut. */
export function settleWarnings(
	filePath: string,
	split: SplitRows,
	printed: (finding: Diagnostic) => boolean,
): void {
	const groups = new Map<string, { read: string[]; cut: string[] }>();
	const group = (path: string) => {
		let found = groups.get(path);
		if (!found) {
			found = { read: [], cut: [] };
			groups.set(path, found);
		}
		return found;
	};
	// Keep the pending file's own record settled even when it listed no warning.
	group(filePath);
	for (const one of split.listed) {
		const row = split.rowOf.get(one);
		if (!row || row.kind === "error") continue;
		const at = group(one.filePath ?? filePath);
		(printed(one) ? at.read : at.cut).push(row.id);
	}
	for (const [path, { read, cut }] of groups) noteCutWarnings(path, read, cut);
}

/** The rows `split` says something of, in the order they are printed. */
export const saidRows = (split: SplitRows): Diagnostic[] => [
	...split.listed,
	...split.repeated,
	...split.unknown,
];

/** One row of a late-findings part, with its place in the part's text. */
export interface LateFindingsRow {
	finding: Diagnostic;
	/** End of the place and rule: enough for the first row of a message. */
	headEnd: number;
	/** Start of the row line, before the newline that introduces it. */
	start: number;
	/** End of the whole row text (the count line for a counted row). */
	end: number;
	/** A listed finding; false for a counted line. */
	listed: boolean;
}

/** #6623: a part of a message with late findings. */
export interface LateFindingsPart {
	text: string;
	/** In the order printed. */
	rows: LateFindingsRow[];
}

/**
 * #6623: the late findings of one file under the tool that found them, in the
 * words the user reads too.
 */
export function lateFindingsPart(args: {
	file: string;
	split: SplitRows;
	/** The server that answered; absent: each finding names its tool. */
	tool?: string | undefined;
	suppressed: number;
	/** Found before the last edit and not reported since. */
	carried?: boolean | undefined;
	/** How many rows the size cap leaves in the message; absent: all. */
	shown?: number | undefined;
}): LateFindingsPart {
	const { split } = args;
	const toolOf = (finding: Diagnostic): string =>
		args.tool ??
		(finding.tool === "lsp"
			? (finding.rule?.split(":")[0] ?? "the language server")
			: finding.tool);
	// #6623: splitLateRows orders untold rows before cut ones, errors first.
	// Keep contiguous tool groups so a later tool row cannot move ahead of a
	// told row from another tool; a heading repeats when its tool returns.
	const groups: Array<{ tool: string; findings: Diagnostic[] }> = [];
	for (const finding of split.listed) {
		const tool = toolOf(finding);
		const last = groups.at(-1);
		if (last?.tool === tool) last.findings.push(finding);
		else groups.push({ tool, findings: [finding] });
	}
	const note =
		args.suppressed > 0
			? `; ${args.suppressed} hidden because you marked ${args.suppressed === 1 ? "it" : "them"}`
			: "";
	const rows: LateFindingsPart["rows"] = [];
	let text = "";
	const count = (line: string, findings: readonly Diagnostic[]) => {
		if (!line) return;
		const start = text.length;
		text += line;
		for (const finding of findings)
			rows.push({
				finding,
				headEnd: text.length,
				start,
				end: text.length,
				listed: false,
			});
	};
	const counted = [...split.repeated, ...split.unknown];
	const countedFile =
		(counted[0] && split.rowOf.get(counted[0])?.file) || args.file;
	// The short line names the file itself.
	if (groups.length === 0 && counted.length > 0)
		text = `${[...new Set(counted.map(toolOf))].join(", ")}${split.repeatedLine ? "" : ` on ${countedFile}`}${note}:\n  `;
	// Before the rows: forty warnings do not push an error past the cap.
	count(split.repeatedLine, split.repeated);
	for (const { tool, findings } of groups) {
		const counts = countRows(findings.map((one) => ({ kind: rowKind(one) })));
		const before = args.carried
			? ` before your last edit and has not reported since; ${findings.length === 1 ? "it" : "they"} may be fixed`
			: "";
		const here = (args.shown ?? Infinity) - rows.length;
		const more =
			here > 0 && here < findings.length
				? ` (${here} of ${findings.length} here, the rest comes next)`
				: "";
		text += `${text && "\n\n"}${tool} found ${counts}${before}${note}${more}:`;
		for (const finding of findings) {
			const line = lateRowLine(
				split.rowOf.get(finding)?.file ?? args.file,
				finding,
			);
			const head = line.indexOf("] ", line.indexOf(" [")) + 2;
			const start = text.length;
			text += "\n";
			rows.push({
				finding,
				headEnd: text.length + head,
				start,
				end: text.length + line.length,
				listed: true,
			});
			text += line;
		}
	}
	count(
		split.unknownLine && (rows.length > 0 ? "\n  " : "") + split.unknownLine,
		split.unknown,
	);
	return { text, rows };
}

function headline(raw: unknown, file?: string): string {
	const {
		deliveries = [],
		blockers = [],
		resolved = [],
		rows = [],
	} = readDetails(raw) ?? {};
	const findings = () => {
		if (blockers.length > 0) {
			const counts = ["error", "outdated error"].flatMap((name, outdated) => {
				const errors = blockers
					.filter(({ stale }) => (stale ? 1 : 0) === outdated)
					.reduce((sum, told) => sum + told.errors, 0);
				return errors ? [`${errors} ${name}${errors === 1 ? "" : "s"}`] : [];
			});
			return `${counts.join(" and ")} in ${inFiles(blockers.map(({ file }) => file))}`;
		}
		if (rows.length > 0) {
			return `${countRows(rows)} in ${inFiles(rows.map(({ file }) => file))}`;
		}
		if (resolved.length > 0) return `resolved blockers in ${inFiles(resolved)}`;
		return file ? `advisory notes in ${file}` : "advisory notes";
	};
	const titles = deliveries.map(
		({ source }) => SOURCE_TITLES[source] ?? findings(),
	);
	return [...new Set(titles.length > 0 ? titles : [findings()])].join(", ");
}

const hasRows = (value: unknown): boolean =>
	Array.isArray(value) && value.length > 0;

/** Collapsed: what the agent was told, in one line. Expanded: the exact text. */
const drawTold = (
	content: string | undefined,
	what: string,
	{ expanded, keyHint }: Partial<Parameters<MessageRenderer>[1]>,
	theme: Parameters<MessageRenderer>[2],
) => {
	const title = theme.fg("accent", `pi-lens told the agent: ${what}`);
	// Wrapped, never cut: the expanded text is all of what the agent got.
	if (expanded && content !== undefined)
		return new Text(`${title}\n${content}`, 0, 0);
	// An older host passes no key hints.
	const hint = keyHint?.("app.tools.expand", "to expand");
	if (expanded || !hint) return fittedLines([title]);
	const line = `${title} (${hint})`;
	// On a narrow terminal the hint takes its own line, so it is not cut off.
	return {
		render: (width: number) =>
			fitLines(
				visibleWidth(line) <= width ? [line] : [title, `(${hint})`],
				width,
			),
		invalidate: () => {},
	};
};

/** A finding entry, as pi draws it. */
export const renderFindingMessage: MessageRenderer<FindingDetails> = (
	message,
	options,
	theme,
) => {
	return drawTold(
		typeof message.content === "string" ? message.content : undefined,
		headline(message.details),
		options,
		theme,
	);
};

/** #6623: the data of a `TOLD_LINE_ENTRY_TYPE` entry. */
export interface ToldLine {
	/** As the result's own texts name it; "" when the call names none. */
	file: string;
	/** Exactly the text pi-lens added. */
	text: string;
	blockers: ToldBlocker[];
	/** #6625: the errors it tells that do not block. */
	rows?: ToldRow[] | undefined;
	/** The result was turned into an error, and no count says why. */
	blocked: boolean;
}

/**
 * #6623: what one edit or write result tells the agent that the host's own
 * result did not: every text block pi-lens added, less the clean line.
 * Undefined: nothing to draw.
 */
function toldLine(of: {
	/** The result's text blocks as the host sent them. */
	before: ReadonlySet<unknown>;
	content: readonly { text?: string }[];
	told: readonly ToldText[];
	file: string;
	blocked: boolean;
}): ToldLine | undefined {
	const clear = new Set(
		of.told.filter((one) => one.allClear).map((one) => one.text),
	);
	const added = of.content.flatMap(({ text }) =>
		text && !of.before.has(text) && !clear.has(text) ? [text] : [],
	);
	if (added.length === 0) return undefined;
	// A block that names no open finding (a fixed file) counts no error.
	const blockers = of.told
		.flatMap((one) => one.blockers ?? [])
		.filter(({ id, still }) => id || still);
	return {
		file: blockers[0]?.file ?? of.file,
		text: added.join("\n\n"),
		blockers,
		rows: of.told.flatMap((one) => one.rows ?? []),
		blocked: of.blocked,
	};
}

/** Appends the line for a result; its failure costs only the line. */
export function appendToldLine(
	pi: Pick<ExtensionAPI, "appendEntry">,
	of: Parameters<typeof toldLine>[0],
): void {
	try {
		const line = toldLine(of);
		if (line) pi.appendEntry(TOLD_LINE_ENTRY_TYPE, line);
	} catch (err) {
		recordDegradationOnce({
			kind: "told-line-append-failed",
			subject: "tool_result",
			reason: `appending the shown line threw ${errorClassName(err)}`,
		});
	}
}

/** Draws a `ToldLine` as a finding entry is drawn; a damaged one draws nothing. */
export const renderToldLine: EntryRenderer<ToldLine> = (
	entry,
	options,
	theme,
) => {
	const data: unknown = entry.data;
	if (!isFields(data) || !isText(data.text) || !isText(data.file))
		return undefined;
	return drawTold(
		data.text,
		data.blocked === true && !hasRows(data.blockers)
			? `a blocker${data.file && ` in ${data.file}`}`
			: headline(
					{
						deliveries: [],
						blockers: data.blockers ?? [],
						rows: data.rows ?? [],
					},
					data.file,
				),
		options,
		theme,
	);
};
