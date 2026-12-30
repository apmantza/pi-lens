/**
 * #6676 r4: the delivery result a client notify answers with when a save is
 * owed. It lives apart from `client.ts` because service tests mock that module
 * with only `createLSPClient`; consumers of the result still read one owner.
 */

export type SaveDeliveryOutcome =
	| "none"
	| "sent"
	| "satisfied"
	| "held"
	| "refused";

export interface NotifyDelivery {
	content: boolean;
	save: SaveDeliveryOutcome;
}

function isNotifyDelivery(
	result: boolean | void | NotifyDelivery,
): result is NotifyDelivery {
	return typeof result === "object" && result !== null;
}

/** Content landed, preserving `!== false` for boolean/void doubles. */
export function notifyContentDelivered(
	result: boolean | void | NotifyDelivery,
): boolean {
	return isNotifyDelivery(result) ? result.content : result !== false;
}

/** The save outcome of a notify, with boolean doubles as before. */
export function notifySaveOutcome(
	result: boolean | void | NotifyDelivery,
): SaveDeliveryOutcome {
	if (isNotifyDelivery(result)) return result.save;
	return result === false ? "refused" : "sent";
}
