/**
 * A test child that stays alive until its parent ends it, and ends itself after
 * `HANG_MS` when the parent never does: a killed or crashed run used to leave
 * `setInterval` children behind for good (#6475). No test waits this long.
 */
export const HANG_MS = 120_000;

/** The same as `hang()`, for a script handed to `node -e` or written to a file. */
export const HANG_SOURCE = `setTimeout(() => process.exit(0), ${HANG_MS});`;

export function hang() {
	setTimeout(() => process.exit(0), HANG_MS);
}
