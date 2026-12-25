/**
 * #5905: the pi host's one path from "pi-lens has something to tell the agent"
 * to an entry of the session's transcript (`transcript-delivery.ts`).
 *
 * Four sources wait here: session guidance, the turn-end message or the
 * blocker reminder, test findings and agent nudges. Each names its waiting
 * text with an id that a restart keeps. A turn end and a new prompt draft every
 * waiting text as ONE entry; the next hook that finds an id on pi's branch
 * settles that source. A test finding and a nudge have no reminder that brings
 * them back, so those settle only when the model answered a request that held
 * them: `/tree` can leave an entry that no request ever carried. An entry pi did
 * not take leaves its texts waiting, and the next draft repeats them under the
 * same ids. The MCP host has no
 * transcript: it takes each text as a reply (`runtime-context.ts`).
 */
import {
	freezeTouchedNudge,
	notePlacedNudges,
	settleAgentNudge,
	waitingAgentNudges,
} from "./agent-nudge.js";
import type { CacheManager } from "./cache-manager.js";
import { recordDeliveredText } from "./cache-observability.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { hashText } from "./finding-identity.js";
import { logLatency } from "./latency-logger.js";
import { openBlockerReminder, recordSections } from "./open-blockers.js";
import {
	renderTurnEndFindings,
	settleSessionGuidance,
	settleTurnEndFindings,
	waitingSessionGuidance,
	waitingTurnEnd,
} from "./runtime-context.js";
import type { RuntimeCoordinator } from "./runtime-coordinator.js";
import type { SessionScope } from "./session-scope.js";
import {
	publishedTestBatch,
	waitingTestRunnerFindings,
} from "./test-runner-delivery.js";
import {
	type DeliverySource,
	type EntryDelivery,
	type FindingMessage,
	findingMessage,
	type ToldBlocker,
	type ToldRow,
	type ToldTopic,
	type TranscriptView,
} from "./transcript-delivery.js";
import { deliveryId } from "./turn-end-deliveries.js";

/** The session one hook runs for, and its transcript as that hook finds it. */
export interface EntryReader {
	cwd: string;
	sessionId: string;
	/** The session's own scope, which owns its nudges. */
	scope: SessionScope | undefined;
	transcript: TranscriptView;
}

interface Text {
	content: string;
	blockers?: ToldBlocker[] | undefined;
	resolved?: string[] | undefined;
	sections?: string[] | undefined;
	topics?: ToldTopic[] | undefined;
	rows?: ToldRow[] | undefined;
}

/**
 * #6599: a test batch the transcript still shows, in short: every line except
 * the reason and the place under a failure, so a run that did not finish still
 * says so.
 */
const repeatedBatch = (batch: string): string =>
	[
		"Same test result as reported earlier:",
		...batch.split("\n").filter((line) => !/^( {4}| {2}→)/.test(line)),
	].join("\n");

/** A batch is the same as before only if the last one with its short form was. */
const batchTopic = (batch: string): ToldTopic => ({
	topic: `tests ${hashText(repeatedBatch(batch))}`,
	id: hashText(batch),
});

/** One text a source has for this session. Only `settle` changes its record. */
interface Waiting extends EntryDelivery {
	/** The transcript holds the text: it is not drafted again. */
	told: boolean;
	/** Settle it only when the model answered a request that held it. */
	needsAnswer?: true;
	/** The text now, or undefined when it no longer applies. */
	render(): Text | undefined;
	settle(): void;
}

type Part = EntryDelivery & Text;

const READING_ORDER: readonly DeliverySource[] = [
	"session-guidance",
	"turn-end",
	"reminder",
	"test-findings",
	"agent-nudge",
];

/** Runs the reminder's sweeps inside the hook's budget; undefined past it. */
export type Bounded = <T>(
	work: (signal: AbortSignal | undefined) => Promise<T>,
) => Promise<T | undefined>;

export interface TranscriptEntries {
	/**
	 * Settles the waiting texts the transcript holds. `answered`: the model just
	 * answered a request built from `reader.transcript`.
	 */
	settle(reader: EntryReader, answered?: boolean): void;
	/** One entry for all that waits, if anything does. */
	draft(reader: EntryReader): FindingMessage | undefined;
	/**
	 * The entry for a new prompt: all that waits, and the due reminder unless a
	 * turn-end message is among it. Settles first: a host that died after a
	 * commit left the text waiting.
	 */
	draftForPrompt(
		reader: EntryReader,
		bounded: Bounded,
	): Promise<FindingMessage | undefined>;
}

export function createTranscriptEntries(host: {
	runtime: RuntimeCoordinator;
	cacheManager: CacheManager;
	/** This activation's key in `test-runner-delivery.ts`. */
	testRunnerOwnerId: string;
	/** Whether new entries are drawn in the user's terminal, asked per entry. */
	isShown: () => boolean;
	dbg?: (message: string) => void;
}): TranscriptEntries {
	const { runtime, cacheManager } = host;
	/** The ids last drafted per session, for the one row a refusal leaves. */
	const drafted = new Map<string, string[]>();

	/** What waits for this session. */
	const waiting = (reader: EntryReader): Waiting[] => {
		const { cwd, sessionId, scope, transcript } = reader;
		const found: Waiting[] = [];

		const guidance = waitingSessionGuidance(
			cacheManager,
			cwd,
			{ sessionId, coordinatorId: runtime.telemetrySessionId },
			"pi",
		);
		if (guidance !== undefined) {
			// Named by its text: a restart writes the same guidance again, and the
			// entry that holds it is still there. Compacted away, it is told anew.
			const id = hashText(`session-guidance\0${guidance}`);
			found.push({
				id,
				source: "session-guidance",
				told: transcript.visible(id),
				render: () => ({ content: guidance }),
				settle: () => settleSessionGuidance(cacheManager, cwd),
			});
		}

		const turnEnd = waitingTurnEnd(cacheManager, cwd, sessionId);
		if (turnEnd)
			found.push({
				id: turnEnd.id,
				source: "turn-end",
				told: transcript.committed(turnEnd.id),
				render: () => {
					const content = renderTurnEndFindings(
						cacheManager,
						cwd,
						runtime,
						turnEnd,
						sessionId,
					);
					const { blockerDeliveries, resolvedFiles, rows } = turnEnd.message;
					return content === undefined
						? undefined
						: {
								content,
								blockers: blockerDeliveries?.flatMap(
									({ shown, file, id, errors, still, stale }) =>
										file !== undefined &&
										id !== undefined &&
										(shown === "full" || still !== undefined)
											? [{ file, id, errors: errors ?? 1, still, stale }]
											: [],
								),
								resolved: resolvedFiles,
								rows,
							};
				},
				settle: () =>
					settleTurnEndFindings(
						cacheManager,
						cwd,
						runtime,
						turnEnd,
						sessionId,
						sessionId,
					),
			});

		const tests = waitingTestRunnerFindings({
			cwd,
			sessionId,
			ownerId: host.testRunnerOwnerId,
			cacheManager,
			runtime,
		});
		if (tests)
			found.push({
				id: tests.id,
				source: "test-findings",
				told: transcript.visible(tests.id),
				needsAnswer: true,
				render: () => {
					const content = tests.render();
					const batch = publishedTestBatch(cacheManager, cwd)?.content;
					if (content === undefined || batch === undefined)
						return content === undefined ? undefined : { content };
					const told = batchTopic(batch);
					return transcript.showsLast(told)
						? { content: content.replace(batch, () => repeatedBatch(batch)) }
						: { content, topics: [told] };
				},
				settle: tests.settle,
			});

		for (const { id, content } of scope ? waitingAgentNudges(scope) : [])
			found.push({
				id,
				source: "agent-nudge",
				told: transcript.visible(id),
				needsAnswer: true,
				render: () => ({ content }),
				settle: () => scope && settleAgentNudge(scope, id),
			});
		return found;
	};

	const settle = (reader: EntryReader, answered = false): void => {
		const { sessionId, scope, transcript } = reader;
		const ids = drafted.get(sessionId) ?? [];
		drafted.delete(sessionId);
		if (scope) notePlacedNudges(scope, transcript.visible);
		for (const text of waiting(reader))
			if (text.told && (answered || !text.needsAnswer)) text.settle();
		if (ids.some((id) => !transcript.committed(id)))
			recordDegradationOnce({
				kind: "transcript-delivery-refused",
				subject: sessionId,
				reason:
					"pi did not take the entry that pi-lens returned (another extension replaced the list, or pi could not validate it); its text is offered again at the next turn end or prompt",
			});
	};

	const take = (reader: EntryReader): Part[] => {
		if (reader.scope) freezeTouchedNudge(reader.scope, host.dbg);
		return waiting(reader).flatMap(({ id, source, told, render }) => {
			const text = told ? undefined : render();
			return text ? [{ id, source, ...text }] : [];
		});
	};

	/**
	 * With `--lens-guard` the commit gate's record repeats a failed batch, and
	 * the turn-end message carries the record. That text then delivers the batch
	 * too, eligible or not, so the agent reads it once.
	 */
	const foldTestBatch = (reader: EntryReader, parts: Part[]): Part[] => {
		const turnEnd = parts.find(({ source }) => source === "turn-end");
		const batch = turnEnd && publishedTestBatch(cacheManager, reader.cwd);
		if (!batch || !turnEnd.content.includes(batch.content)) return parts;
		return [
			...parts.filter(({ id }) => id !== batch.id),
			{
				id: batch.id,
				source: "test-findings",
				content: "",
				topics: [batchTopic(batch.content)],
			},
		];
	};

	const compose = (
		reader: EntryReader,
		taken: Part[],
	): FindingMessage | undefined => {
		const parts = foldTestBatch(reader, taken).sort(
			(a, b) =>
				READING_ORDER.indexOf(a.source) - READING_ORDER.indexOf(b.source),
		);
		if (parts.length === 0) return undefined;
		const content = parts.flatMap((part) => part.content || []).join("\n\n");
		drafted.set(
			reader.sessionId,
			parts.map(({ id }) => id),
		);
		for (const part of parts) {
			recordDeliveredText(reader.sessionId, part.source, part.content);
			logLatency({
				type: "phase",
				toolName: "transcript_delivery",
				phase: "transcript_delivery",
				filePath: reader.cwd,
				durationMs: 0,
				metadata: {
					kind: part.source,
					deliveryId: part.id,
					chars: part.content.length,
					blockers: part.blockers?.length ?? 0,
				},
			});
		}
		const shown = recordSections(runtime, cacheManager, reader)
			.filter(({ text }) => content.includes(text))
			.map(({ id }) => id);
		return findingMessage(
			{
				content,
				deliveries: parts.map(({ id, source }) => ({ id, source })),
				blockers: parts.flatMap((part) => part.blockers ?? []),
				resolved: parts.flatMap((part) => part.resolved ?? []),
				sections: [
					...new Set([
						...parts.flatMap((part) => part.sections ?? []),
						...shown,
					]),
				],
				topics: parts.flatMap((part) => part.topics ?? []),
				rows: parts.flatMap((part) => part.rows ?? []),
			},
			host.isShown(),
		);
	};

	return {
		settle,
		draft: (reader) => compose(reader, take(reader)),
		async draftForPrompt(reader, inBudget) {
			settle(reader);
			const parts = take(reader);
			if (parts.some(({ source }) => source === "turn-end"))
				return compose(reader, parts);
			const { cwd, sessionId } = reader;
			// Past the hook's budget nobody reads the answer; the blockers stay due.
			const reminder = await inBudget((signal) =>
				openBlockerReminder({
					...reader,
					runtime,
					cacheManager,
					cwd,
					sessionId,
					alreadyTold: parts.map(({ content }) => content).join("\n\n"),
					signal,
				}),
			);
			if (!reminder) return compose(reader, parts);
			parts.push({
				id: deliveryId(sessionId, Date.now()),
				source: "reminder",
				...reminder,
			});
			return compose(reader, parts);
		},
	};
}
