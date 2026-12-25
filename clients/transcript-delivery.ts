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
	ExtensionContext,
	MessageRenderer,
} from "@earendil-works/pi-coding-agent";
import { Text } from "./deps/pi-tui.js";
import { toRunnerDisplayPath } from "./dispatch/runner-context.js";
import type { Diagnostic } from "./dispatch/types.js";
import {
	MAX_SHOWN_FINDINGS,
	type RenderedFor,
} from "./dispatch/utils/format-utils.js";
import { hashText } from "./finding-identity.js";
import {
	inlineBlockerLines,
	isCrossFileBlocker,
} from "./inline-blocker-fields.js";
import { recordOwnJsonFault } from "./json-cache-read.js";
import { fittedLines } from "./tui-fit.js";
import { isFields, isText } from "./turn-end-deliveries.js";

export const FINDING_CUSTOM_TYPE = "pilens:finding";
/** The answers that landed as a run settled; the user has always seen these. */
const LATE_FINDINGS_CUSTOM_TYPE = "late-auxiliary-findings";

/** The blockers of one file that a text shows in full. */
export interface ToldBlocker {
	/** Relative to the session's cwd, as the text names it. */
	file: string;
	/** `findingIds` of the findings shown, joined by a space. */
	id: string;
	errors: number;
	/** #6599: the file's other open findings, which the text names in one line. */
	still?: string | undefined;
	/** The lines the text names for them all: a finding that moved is told again, in one line. */
	lines?: string | undefined;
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
}

export interface FindingMessage {
	customType: string;
	content: string;
	display: boolean;
	details: FindingDetails;
}

/**
 * #6599: one id per finding: its tool, rule and exact message, the other file
 * it names, and its number among equal ones. The line is not part of it: an edit
 * above moves a finding without making it news, and its short line has the new
 * place. So the tool result and the turn end name a finding alike, however
 * each words the block around it.
 */
export function findingIds(
	rows: readonly Pick<Diagnostic, "tool" | "rule" | "message" | "filePath">[],
	owner: RenderedFor,
): string[] {
	const seen = new Map<string, number>();
	return rows.map((row) => {
		const other = isCrossFileBlocker(row, owner.editedFile, owner.root);
		const key = JSON.stringify([
			row.tool,
			row.rule,
			row.message,
			other ? row.filePath : "",
		]);
		const nth = (seen.get(key) ?? 0) + 1;
		seen.set(key, nth);
		return hashText(`${key}#${nth}`);
	});
}

/** The ids of the rows a block shows, and the count of the rows it cuts. */
export const shownIds = (ids: readonly string[]): string =>
	[
		...ids.slice(0, MAX_SHOWN_FINDINGS),
		...(ids.length > MAX_SHOWN_FINDINGS
			? [`+${ids.length - MAX_SHOWN_FINDINGS}`]
			: []),
	].join(" ");

/** The lines of a file's findings, in one order whoever lists them. */
export const blockerLines = (
	rows: readonly Diagnostic[],
	filePath: string,
): string =>
	inlineBlockerLines(rows, filePath)
		.sort((a, b) => a - b)
		.join(" ");

/** What a tool result tells of one file: its new findings, and those it names again. */
export function toldBlocker(
	cwd: string,
	filePath: string,
	{ shown, still }: { shown: Diagnostic[]; still: Diagnostic[] },
): ToldBlocker {
	// The held-back findings first: an equal new one is the next of its kind.
	const ids = findingIds([...still, ...shown], {
		editedFile: filePath,
		root: cwd,
	});
	return {
		file: toRunnerDisplayPath(cwd, filePath),
		id: shownIds(ids.slice(still.length)),
		errors: shown.length,
		still: ids.slice(0, still.length).join(" "),
		lines: blockerLines([...still, ...shown], filePath),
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
	/** The next request replays every finding `id` names, and no later text ends one. */
	showsBlocker(file: string, id: string): boolean;
	/** The last text about the file that the next request replays names these lines. */
	showsLines(file: string, lines: string | undefined): boolean;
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
	(value.lines === undefined || isText(value.lines));

const isTopic = (value: unknown): value is ToldTopic =>
	isFields(value) && isText(value.topic) && isText(value.id);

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
	"blockers" | "sections" | "topics"
> {
	text: string;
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
	const rows: FindingDetails[] = told.map(({ text, ...rest }) => ({
		deliveries: [{ id: hashText(text), source: "tool-result" }],
		...rest,
	}));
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

/** Reads the session on the first question, once: a view lasts one hook. */
export function readTranscript(session: SessionReader): TranscriptView {
	let branch: Set<string> | undefined;
	let context:
		| {
				ids: Set<string>;
				blockers: Map<string, Set<string>>;
				lines: Map<string, string | undefined>;
				sections: Set<string>;
				topics: Map<string, string>;
		  }
		| undefined;
	const replayed = () => {
		if (context) return context;
		const ids = new Set<string>();
		const blockers = new Map<string, Set<string>>();
		const lines = new Map<string, string | undefined>();
		const sections = new Set<string>();
		const topics = new Map<string, string>();
		for (const details of detailsOf(session.buildContextEntries())) {
			for (const { id } of details.deliveries) ids.add(id);
			for (const id of details.sections ?? []) sections.add(id);
			for (const { topic, id } of details.topics ?? []) topics.set(topic, id);
			for (const file of details.resolved ?? []) blockers.delete(file);
			// A later text about a file states what is open there: a finding it
			// names in neither form is over, so its return is news.
			for (const { file, id, still, lines: at } of details.blockers ?? []) {
				const before = blockers.get(file);
				const kept = still?.split(" ").filter((one) => before?.has(one)) ?? [];
				blockers.set(file, new Set([...id.split(" "), ...kept]));
				lines.set(file, at);
			}
		}
		context = { ids, blockers, lines, sections, topics };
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
		showsBlocker: (file, id) => {
			const shown = replayed().blockers.get(file);
			return (
				shown !== undefined && id.split(" ").every((one) => shown.has(one))
			);
		},
		showsLines: (file, lines) =>
			lines !== undefined && replayed().lines.get(file) === lines,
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
): FindingMessage => ({
	customType: LATE_FINDINGS_CUSTOM_TYPE,
	content,
	display: true,
	details: {
		deliveries: [{ id: hashText(content), source: "late-findings" }],
		blockers,
	},
});

const SOURCE_TITLES: Record<string, string> = {
	"session-guidance": "session guidance",
	"test-findings": "test findings",
	"agent-nudge": "a note",
};

function headline(raw: unknown): string {
	const { deliveries = [], blockers = [] } = readDetails(raw) ?? {};
	const [first] = blockers;
	const findings = () => {
		if (!first) return "turn-end findings";
		const errors = blockers.reduce((sum, told) => sum + told.errors, 0);
		const where =
			blockers.length === 1 ? first.file : `${blockers.length} files`;
		return `${errors} ${errors === 1 ? "error" : "errors"} in ${where}`;
	};
	const titles = deliveries.map(
		({ source }) => SOURCE_TITLES[source] ?? findings(),
	);
	return [...new Set(titles.length > 0 ? titles : [findings()])].join(", ");
}

/** Collapsed: what the agent was told, in one line. Expanded: the exact text. */
export const renderFindingMessage: MessageRenderer<FindingDetails> = (
	message,
	{ expanded },
	theme,
) => {
	const title = theme.fg(
		"accent",
		`pi-lens told the agent: ${headline(message.details)}`,
	);
	// Wrapped, never cut: the expanded text is all of what the agent got.
	return expanded && typeof message.content === "string"
		? new Text(`${title}\n${message.content}`, 0, 0)
		: fittedLines([title]);
};
