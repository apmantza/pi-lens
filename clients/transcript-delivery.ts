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
import { hashText } from "./finding-identity.js";
import { recordOwnJsonFault } from "./json-cache-read.js";
import { fittedLines } from "./tui-fit.js";
import { isFields, isText } from "./turn-end-deliveries.js";

export const FINDING_CUSTOM_TYPE = "pilens:finding";
/** The answers that landed as a run settled; the user has always seen these. */
const LATE_FINDINGS_CUSTOM_TYPE = "late-auxiliary-findings";

/** One inline blocker an entry shows in full. `id` names its verdict. */
export interface ToldBlocker {
	/** Relative to the session's cwd, as the text names it. */
	file: string;
	id: string;
	errors: number;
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
	deliveries: EntryDelivery[];
	blockers?: ToldBlocker[] | undefined;
	/** Files whose blocker the text calls resolved. */
	resolved?: string[] | undefined;
	/** `sectionId` of each paragraph of the commit gate's record in the text. */
	sections?: string[] | undefined;
}

export interface FindingMessage {
	customType: string;
	content: string;
	display: boolean;
	details: FindingDetails;
}

/** A blocker's identity is its text without the marked rows: another text is news. */
export const blockerId = (body: string): string => hashText(body);

/** Names one paragraph of the commit gate's record (`recordedBlockerText`). */
export const sectionId = (paragraph: string): string => hashText(paragraph);

/** What the reader of one session's transcript can ask. */
export interface TranscriptView {
	/** pi took the entry: the active branch holds it, compacted away or not. */
	committed(deliveryId: string): boolean;
	/** The next request replays the entry: on the branch, and not compacted. */
	visible(deliveryId: string): boolean;
	/** The next request replays this blocker, and no later text resolves it. */
	showsBlocker(file: string, id: string): boolean;
	/** The next request replays this paragraph of the commit gate's record. */
	showsSection(id: string): boolean;
}

type SessionReader = Pick<
	ExtensionContext["sessionManager"],
	"getBranch" | "buildContextEntries"
>;

const isTold = (value: unknown): value is ToldBlocker =>
	isFields(value) &&
	isText(value.file) &&
	isText(value.id) &&
	typeof value.errors === "number";

const isDelivery = (value: unknown): value is EntryDelivery =>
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

function detailsOf(
	entries: ReturnType<SessionReader["getBranch"]>,
): FindingDetails[] {
	return entries.flatMap((entry) => {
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
				blockers: Map<string, string>;
				sections: Set<string>;
		  }
		| undefined;
	const replayed = () => {
		if (context) return context;
		const ids = new Set<string>();
		const blockers = new Map<string, string>();
		const sections = new Set<string>();
		for (const details of detailsOf(session.buildContextEntries())) {
			for (const { id } of details.deliveries) ids.add(id);
			for (const id of details.sections ?? []) sections.add(id);
			for (const file of details.resolved ?? []) blockers.delete(file);
			for (const told of details.blockers ?? [])
				blockers.set(told.file, told.id);
		}
		context = { ids, blockers, sections };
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
		showsBlocker: (file, id) => replayed().blockers.get(file) === id,
		showsSection: (id) => replayed().sections.has(id),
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
