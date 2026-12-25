/**
 * #5905: the pi host's side of the turn findings. A turn end stages a message
 * (`turn-end-deliveries.ts`); this module drafts it as a transcript entry, and
 * settles it once pi's branch holds that entry (`transcript-delivery.ts`). An
 * entry pi did not take stays staged, and the next hook drafts it again under
 * the same id. The MCP host has no transcript: `consumeTurnEndFindings` serves
 * it.
 */
import type { CacheManager } from "./cache-manager.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { logLatency } from "./latency-logger.js";
import { openBlockerReminder } from "./open-blockers.js";
import {
	renderTurnEndFindings,
	settleTurnEndFindings,
	waitingTurnEnd,
} from "./runtime-context.js";
import type { RuntimeCoordinator } from "./runtime-coordinator.js";
import {
	type FindingMessage,
	findingMessage,
	type TranscriptView,
} from "./transcript-delivery.js";
import { deliveryId } from "./turn-end-deliveries.js";

/** The session one hook runs for, and its transcript as that hook finds it. */
export interface FindingReader {
	cwd: string;
	sessionId: string;
	transcript: TranscriptView;
}

export interface TurnFindingEntries {
	/** Settles the waiting message if the branch holds it. */
	settle(reader: FindingReader): void;
	/** The entry for the waiting message, if one waits. */
	draft(reader: FindingReader): FindingMessage | undefined;
	/**
	 * The entry for a new prompt: the waiting message, else the due reminder.
	 * Settles first: a host that died after a commit left the message waiting.
	 */
	draftForPrompt(
		reader: FindingReader,
		signal: AbortSignal | undefined,
	): Promise<FindingMessage | undefined>;
}

export function createTurnFindingEntries(host: {
	runtime: RuntimeCoordinator;
	cacheManager: CacheManager;
	/** Whether new entries are drawn in the user's terminal, asked per entry. */
	isShown: () => boolean;
}): TurnFindingEntries {
	const { runtime, cacheManager } = host;
	/** The last id drafted per session, for the one row a refusal leaves. */
	const drafted = new Map<string, string>();

	const entry = (
		reader: FindingReader,
		kind: "turn-end" | "reminder",
		finding: Parameters<typeof findingMessage>[0],
	): FindingMessage => {
		drafted.set(reader.sessionId, finding.deliveryId);
		logLatency({
			type: "phase",
			toolName: "transcript_delivery",
			phase: "transcript_delivery",
			filePath: reader.cwd,
			durationMs: 0,
			metadata: {
				kind,
				deliveryId: finding.deliveryId,
				chars: finding.content.length,
				blockers: finding.blockers?.length ?? 0,
			},
		});
		return findingMessage(finding, host.isShown());
	};

	const waitingFor = ({ cwd, sessionId }: FindingReader) =>
		waitingTurnEnd(cacheManager, cwd, sessionId);

	const draft = (reader: FindingReader): FindingMessage | undefined => {
		const { cwd, sessionId } = reader;
		const waiting = waitingFor(reader);
		if (!waiting) return undefined;
		const content = renderTurnEndFindings(
			cacheManager,
			cwd,
			runtime,
			waiting,
			sessionId,
		);
		if (content === undefined) return undefined;
		const { blockerDeliveries, resolvedFiles } = waiting.message;
		return entry(reader, "turn-end", {
			deliveryId: waiting.id,
			content,
			blockers: blockerDeliveries?.flatMap(({ shown, file, id, errors }) =>
				shown === "full" && file !== undefined && id !== undefined
					? [{ file, id, errors: errors ?? 1 }]
					: [],
			),
			resolved: resolvedFiles,
		});
	};

	const settle = (reader: FindingReader): void => {
		const { cwd, sessionId, transcript } = reader;
		const id = drafted.get(sessionId);
		drafted.delete(sessionId);
		const waiting = waitingFor(reader);
		if (waiting && transcript.committed(waiting.id))
			settleTurnEndFindings(
				cacheManager,
				cwd,
				runtime,
				waiting,
				sessionId,
				sessionId,
			);
		else if (id !== undefined && !transcript.committed(id))
			recordDegradationOnce({
				kind: "transcript-delivery-refused",
				subject: sessionId,
				reason:
					"pi did not take the finding entry that pi-lens returned (another extension replaced the list, or pi could not validate it); the finding is offered again at the next turn end or prompt",
			});
	};

	return {
		settle,
		draft,
		async draftForPrompt(reader, signal) {
			settle(reader);
			const waiting = draft(reader);
			if (waiting) return waiting;
			const { cwd, sessionId, transcript } = reader;
			const reminder = await openBlockerReminder({
				runtime,
				cwd,
				sessionId,
				transcript,
				signal,
			});
			// Past the hook's budget nobody reads the answer; the blockers stay due.
			if (!reminder || signal?.aborted) return undefined;
			return entry(reader, "reminder", {
				deliveryId: deliveryId(sessionId, Date.now()),
				...reminder,
			});
		},
	};
}
