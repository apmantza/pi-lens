/**
 * #5905: a finding pi-lens tells the agent is one entry of pi's own session
 * transcript, and the active branch answers "was it delivered?".
 *
 * pi-lens used to add its text to one provider request. No session entry held
 * it, so a resume, a restart or the next prompt lost it (#6552), and pi-lens
 * kept its own record of what it had told. Now pi replays the text, and this
 * module holds the two halves of the exchange: it builds the entry, and it
 * reads the branch back by `details.deliveryId`. pi does not report whether it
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
import { fittedLines } from "./tui-fit.js";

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

interface FindingDetails {
	deliveryId: string;
	source: "turn-findings" | "late-findings";
	blockers?: ToldBlocker[] | undefined;
	/** Files whose blocker the text calls resolved. */
	resolved?: string[] | undefined;
}

export interface FindingMessage {
	customType: string;
	content: string;
	display: boolean;
	details: FindingDetails;
}

/** A blocker's identity is its text without the marked rows: another text is news. */
export const blockerId = (body: string): string => hashText(body);

/** What the reader of one session's transcript can ask. */
export interface TranscriptView {
	/** pi took the entry: the active branch holds it, compacted away or not. */
	committed(deliveryId: string): boolean;
	/** The next request replays the entry: on the branch, and not compacted. */
	visible(deliveryId: string): boolean;
	/** The next request replays this blocker, and no later text resolves it. */
	showsBlocker(file: string, id: string): boolean;
}

type SessionReader = Pick<
	ExtensionContext["sessionManager"],
	"getBranch" | "buildContextEntries"
>;

/** `details` comes back from a session file, so its shape is checked. */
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
		const details = entry.details as FindingDetails | undefined;
		return typeof details?.deliveryId === "string" ? [details] : [];
	});
}

const listOf = <T>(value: T[] | undefined): T[] =>
	Array.isArray(value) ? value : [];

/** Reads the session on the first question, once: a view lasts one hook. */
export function readTranscript(session: SessionReader): TranscriptView {
	let branch: Set<string> | undefined;
	let context: { ids: Set<string>; blockers: Map<string, string> } | undefined;
	const replayed = () => {
		if (context) return context;
		const ids = new Set<string>();
		const blockers = new Map<string, string>();
		for (const details of detailsOf(session.buildContextEntries())) {
			ids.add(details.deliveryId);
			for (const file of listOf(details.resolved)) blockers.delete(file);
			for (const told of listOf(details.blockers))
				blockers.set(told.file, told.id);
		}
		context = { ids, blockers };
		return context;
	};
	return {
		committed: (id) => {
			branch ??= new Set(
				detailsOf(session.getBranch()).map((details) => details.deliveryId),
			);
			return branch.has(id);
		},
		visible: (id) => replayed().ids.has(id),
		showsBlocker: (file, id) => replayed().blockers.get(file) === id,
	};
}

/**
 * The entry for one delivery. `show` is `contextInjection.show` or the
 * session's `/lens-context-show-toggle`, read now: pi stores `display` with the
 * entry, so the switch reaches new entries only. It never changes the text.
 */
export function findingMessage(
	finding: Omit<FindingDetails, "source"> & { content: string },
	show: boolean,
): FindingMessage {
	const { content, ...details } = finding;
	return {
		customType: FINDING_CUSTOM_TYPE,
		content,
		display: show,
		details: { source: "turn-findings", ...details },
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
		deliveryId: hashText(content),
		source: "late-findings",
		blockers,
	},
});

function headline(details: FindingDetails | undefined): string {
	const blockers = listOf(details?.blockers);
	const [first] = blockers;
	if (!first) return "turn-end findings";
	const errors = blockers.reduce((sum, told) => sum + told.errors, 0);
	const where = blockers.length === 1 ? first.file : `${blockers.length} files`;
	return `${errors} ${errors === 1 ? "error" : "errors"} in ${where}`;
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
