/** #5905: the pi-lens findings of a tier-2 session, by entry and by request. */
import { CacheManager } from "../../clients/cache-manager.js";
import { AUTOMATION_FRAMING } from "../../clients/runtime-context.js";
import {
	beginTurnDeferrals,
	commitTestRunRecord,
} from "../../clients/test-run-record.js";
import {
	type DeliverySource,
	FINDING_CUSTOM_TYPE,
} from "../../clients/transcript-delivery.js";
import { textBlocks } from "./pi-session-commit-gate.js";
import type { PiProviderRequest, PiSession } from "./pi-session.js";

interface FindingEntry {
	content: string;
	display: boolean;
	details: { deliveries: { id: string; source: DeliverySource }[] };
}

/** Every pi-lens entry on the session's branch, in order. */
export function lensEntries(handle: PiSession): FindingEntry[] {
	return handle.session.sessionManager
		.getBranch()
		.filter(
			(entry) =>
				entry.type === "custom_message" &&
				entry.customType === FINDING_CUSTOM_TYPE,
		) as unknown as FindingEntry[];
}

/** The entries that hold a text of `source`. */
export const entriesWith = (
	handle: PiSession,
	source: DeliverySource,
): FindingEntry[] =>
	lensEntries(handle).filter(({ details }) =>
		details.deliveries.some((delivery) => delivery.source === source),
	);

/** The entries that hold more than the session's guidance. */
export const findingEntries = (handle: PiSession): FindingEntry[] =>
	lensEntries(handle).filter(({ details }) =>
		details.deliveries.some(({ source }) => source !== "session-guidance"),
	);

/** Where each pi-lens message sits in one request, and its text. */
export function toldIn(
	request: PiProviderRequest,
): Array<{ at: number; text: string }> {
	return request.flatMap((message, at) =>
		textBlocks(message)
			.filter((text) => text.includes(AUTOMATION_FRAMING))
			.map((text) => ({ at, text })),
	);
}

let generation = 0;

/**
 * A failed test batch of the session, published and made eligible through the
 * record's own writer, as the turn end's run and the idle boundary do.
 */
export function stageTestBatch(
	handle: PiSession,
	cwd: string,
	content: string,
): void {
	const cache = new CacheManager(false);
	const sessionId = handle.session.sessionManager.getSessionId();
	generation += 1;
	commitTestRunRecord(cache, cwd, {
		kind: "publish",
		turn: beginTurnDeferrals({
			cwd,
			sessionId,
			prior: undefined,
			dbg: () => undefined,
		}),
		cut: [],
		fields: { content, testRunGeneration: generation },
	});
	commitTestRunRecord(cache, cwd, {
		kind: "mark-eligible",
		sessionId,
		generation,
		eligibleAt: Date.now(),
	});
}
