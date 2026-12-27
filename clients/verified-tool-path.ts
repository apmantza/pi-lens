/**
 * The session's PATH commands the installer already resolved and verified.
 * The dispatch runners' availability checker takes that verdict for the same
 * command instead of probing the binary a second time serially (#6670).
 *
 * A verdict holds only for the inputs it was earned under: the PATH walk memo
 * key (project trust generation, command, PATH hash) and the resolved file's
 * content stamp. A changed input, a replaced file, or a fresh session clears
 * the reuse so the checker probes once, as it did before #6670.
 */
import { statSync } from "node:fs";
import { BoundedLruCache } from "./bounded-cache.js";
import { findCommandOnPath } from "./command-path.js";
import { getProjectTrustGeneration } from "./project-trust.js";

function hashSync(value: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < value.length; i += 1) {
		hash ^= value.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16);
}

/**
 * The PATH-walk memo key shared with `isSpawnableCommand` (#4530, #6670):
 * project trust generation, the command, and the PATH hash.
 */
export function pathWalkMemoKey(command: string): string {
	return `${getProjectTrustGeneration()}:${command}:${hashSync(process.env.PATH || "")}`;
}

interface VerifiedPathVerdict {
	command: string;
	key: string;
	isWindows: boolean;
	resolvedPath: string;
	stamp: string;
}

function fileStamp(filePath: string): string | undefined {
	try {
		const stat = statSync(filePath);
		return `${stat.size}:${stat.mtimeMs}`;
	} catch {
		// none: a missing or unreadable file is not a reusable verdict
		return undefined;
	}
}

const verifiedPathCommands = new BoundedLruCache<string, VerifiedPathVerdict>(
	256,
);

/** Record that `toolId` resolved to the verified PATH `command`. */
export function noteVerifiedToolPath(
	toolId: string,
	command: string,
	isWindows = process.platform === "win32",
): void {
	const resolvedPath = findCommandOnPath(command, isWindows);
	const stamp = resolvedPath ? fileStamp(resolvedPath) : undefined;
	if (!resolvedPath || stamp === undefined) {
		verifiedPathCommands.delete(toolId);
		return;
	}
	verifiedPathCommands.set(toolId, {
		command,
		key: pathWalkMemoKey(command),
		isWindows,
		resolvedPath,
		stamp,
	});
}

/** Drop a tool's verified PATH verdict (a fresh resolution replaces it). */
export function forgetVerifiedToolPath(toolId: string): void {
	verifiedPathCommands.delete(toolId);
}

/** The PATH command the installer verified for `toolId`, if one was proved. */
export function getVerifiedToolPath(toolId: string): string | undefined {
	const verdict = verifiedPathCommands.get(toolId);
	if (!verdict) return undefined;
	if (verdict.key !== pathWalkMemoKey(verdict.command)) return undefined;
	if (
		findCommandOnPath(verdict.command, verdict.isWindows) !==
		verdict.resolvedPath
	)
		return undefined;
	if (fileStamp(verdict.resolvedPath) !== verdict.stamp) return undefined;
	return verdict.command;
}

/** Clear every session verdict (session reset). */
export function resetVerifiedToolPaths(): void {
	verifiedPathCommands.clear();
}
