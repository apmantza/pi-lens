/**
 * Supported pi host floor (#6362).
 *
 * The host release string comes from the host SDK's own `VERSION` export, read
 * through index.ts's existing lazy host-SDK lookup. This module owns the
 * supported floor and the one refusal message; no other module re-parses a
 * host release string for the floor.
 */
export const MIN_SUPPORTED_PI_VERSION = "1.5.0";

function parse(reported: unknown): [number, number, number] | null {
	if (typeof reported !== "string") return null;
	const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(reported.trim());
	if (!match) return null;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * Return one version-naming refusal when the host is below the floor, else
 * undefined. An unreadable host release string is not refused here: it would
 * make an unknown host silently degrade, which is the state this floor removes.
 */
export function hostVersionRefusal(reported: unknown): string | undefined {
	const found = parse(reported);
	const floor = parse(MIN_SUPPORTED_PI_VERSION);
	if (!found || !floor) return undefined;
	const below =
		found[0] < floor[0] ||
		(found[0] === floor[0] &&
			(found[1] < floor[1] || (found[1] === floor[1] && found[2] < floor[2])));
	if (!below) return undefined;
	return `pi-lens requires pi ${MIN_SUPPORTED_PI_VERSION} or newer; found pi ${String(reported)}. Upgrade pi to continue.`;
}
