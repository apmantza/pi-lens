/** #5905: the pi-lens findings of a tier-2 session, by entry and by request. */
import { AUTOMATION_FRAMING } from "../../clients/runtime-context.js";
import { FINDING_CUSTOM_TYPE } from "../../clients/transcript-delivery.js";
import { textBlocks } from "./pi-session-commit-gate.js";
import type { PiProviderRequest, PiSession } from "./pi-session.js";

interface FindingEntry {
	content: string;
	display: boolean;
	details: { deliveryId: string };
}

/** The finding entries on the session's branch, in order. */
export function findingEntries(handle: PiSession): FindingEntry[] {
	return handle.session.sessionManager
		.getBranch()
		.filter(
			(entry) =>
				entry.type === "custom_message" &&
				entry.customType === FINDING_CUSTOM_TYPE,
		) as unknown as FindingEntry[];
}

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
