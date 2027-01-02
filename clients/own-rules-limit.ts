/**
 * #6911: pi-lens's own rules (ast-grep, tree-sitter, fact rules) parse on the
 * main thread, so they skip a file over 1 MB. Language servers and linters are
 * not bound by it. This module is the one answer to "too large for our own
 * rules"; a skip is `file-too-large`, never a clean result.
 */
import { statSync } from "node:fs";
import { incrementDegradationCount } from "./degradation-ledger.js";
import { noteReleased, takeReleased } from "./dispatch/pre-edit-seed.js";
import type { FactStore } from "./dispatch/fact-store.js";
import { normalizeMapKey } from "./path-utils.js";

export const OWN_RULES_MAX_BYTES = 1024 * 1024;

/** The dispatch runners that are pi-lens's own rules. */
export const OWN_RULE_RUNNER_IDS: ReadonlySet<string> = new Set([
	"ast-grep-napi",
	"tree-sitter",
	"fact-rules",
]);

/**
 * Whether the bytes are over the limit: of `content` when the caller holds it
 * (the staged bytes, not the disk's), else of the file. A file that cannot be
 * read is not "too large"; its reader says what it is.
 */
export function tooLargeForOwnRules(
	filePath: string,
	content?: string | null,
): boolean {
	if (typeof content === "string") {
		// UTF-8 is 1 to 3 bytes per UTF-16 unit, so most sizes need no count.
		if (content.length > OWN_RULES_MAX_BYTES) return true;
		if (content.length * 3 <= OWN_RULES_MAX_BYTES) return false;
		return Buffer.byteLength(content) > OWN_RULES_MAX_BYTES;
	}
	try {
		return statSync(filePath).size > OWN_RULES_MAX_BYTES;
	} catch {
		return false;
	}
}

interface BlockerSource {
	runnerId?: string | undefined;
	serverId?: string | undefined;
}

/** Only pi-lens's own rules stand behind the row: no server, no other tool. */
export function heldByOwnRulesOnly(
	row: BlockerSource & { heldBy?: readonly BlockerSource[] },
): boolean {
	return [row, ...(row.heldBy ?? [])].every(
		({ runnerId, serverId }) =>
			serverId === undefined && OWN_RULE_RUNNER_IDS.has(runnerId ?? ""),
	);
}

/**
 * Over the limit no own rule can confirm or retire the blocker it recorded, and
 * the blocker would hold every commit. The write drops it before the carry; the
 * coverage notice says the file was not checked. A row another tool states
 * stays.
 */
export function releaseOverOwnRulesLimit<
	Row extends BlockerSource & { heldBy?: readonly BlockerSource[] },
>(
	recorded: readonly Row[],
	filePath: string,
	content: string | undefined,
	facts: FactStore,
): readonly Row[] {
	if (!tooLargeForOwnRules(filePath, content)) {
		const released = takeReleased<Row>(facts, filePath);
		return released.length === 0 ? recorded : [...recorded, ...released];
	}
	const kept = recorded.filter((row) => !heldByOwnRulesOnly(row));
	if (kept.length < recorded.length) {
		noteReleased(
			facts,
			filePath,
			recorded.filter((row) => heldByOwnRulesOnly(row)),
		);
		incrementDegradationCount({
			kind: "blocker-released-too-large",
			subject: normalizeMapKey(filePath),
			reason:
				"the file is over the own rules' size limit, so a blocker they recorded was released unconfirmed (#6911)",
		});
	}
	return kept;
}
