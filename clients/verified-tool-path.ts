/**
 * The session's PATH commands the installer already resolved: verified by
 * `verifyToolBinary`, or kept as a PATH candidate on a transient stall (the
 * installer's existing policy). The dispatch runners' availability checker
 * takes that verdict for the same command instead of probing the binary a
 * second time serially (#6670). Session-scoped: cleared with the installer's
 * resolved-path cache.
 */
import { BoundedLruCache } from "./bounded-cache.js";

const verifiedPathCommands = new BoundedLruCache<string, string>(256);

/** Record that `toolId` resolved to the verified PATH `command`. */
export function noteVerifiedToolPath(toolId: string, command: string): void {
	verifiedPathCommands.set(toolId, command);
}

/** Drop a tool's verified PATH verdict (a fresh resolution replaces it). */
export function forgetVerifiedToolPath(toolId: string): void {
	verifiedPathCommands.delete(toolId);
}

/** The PATH command the installer verified for `toolId`, if one was proved. */
export function getVerifiedToolPath(toolId: string): string | undefined {
	return verifiedPathCommands.get(toolId);
}

/** Clear every session verdict (session reset). */
export function resetVerifiedToolPaths(): void {
	verifiedPathCommands.clear();
}
