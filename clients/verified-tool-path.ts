/**
 * The session's PATH commands the installer already resolved and verified.
 * The dispatch runners' availability checker takes that verdict for the same
 * command instead of probing the binary a second time serially (#6670).
 *
 * A verdict holds only for the inputs it was earned under: the PATH walk memo
 * key (project trust generation, command, PATH hash), the exact file the
 * spawn resolves, and that file's content stamp. A changed input, a replaced
 * file, a different launch context, or a fresh session clears the reuse so the
 * checker probes once, as it did before #6670.
 *
 * This module is also the one owner for a "stamped verdict" (a resolved file
 * plus the size/mtime stamp it was earned under), shared by the PATH verdict
 * here and the managed verdict in runner-helpers.
 */
import { statSync } from "node:fs";
import { BoundedLruCache } from "./bounded-cache.js";
import { findCommandOnPath } from "./command-path.js";
import {
	createGenerationSource,
	type GenerationHandle,
} from "./generation-guard.js";
import { getProjectTrustGeneration } from "./project-trust.js";
import {
	mergeWindowsEnvironment,
	resolveSearchPathCommand,
	resolveWindowsCommandForEnvironment,
	trustScopedEnvironment,
} from "./safe-spawn.js";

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

/** A resolved file and the stamp a verdict was earned under. */
export interface StampedVerdict {
	readonly resolvedPath: string;
	readonly stamp: string;
}

/** The size/mtime stamp format both verdict stores use. */
export function fileStampFromStat(stat: {
	readonly size: number;
	readonly mtimeMs: number;
}): string {
	return `${stat.size}:${stat.mtimeMs}`;
}

/** Read a file's current stamp; undefined when it is missing or unreadable. */
export function readFileStamp(filePath: string): string | undefined {
	try {
		return fileStampFromStat(statSync(filePath));
	} catch {
		// none: a missing or unreadable file is not a reusable verdict
		return undefined;
	}
}

/** True while `verdict.resolvedPath` still carries the stamp it was earned under. */
export function stampedVerdictHolds(verdict: StampedVerdict): boolean {
	return readFileStamp(verdict.resolvedPath) === verdict.stamp;
}

interface VerifiedPathVerdict extends StampedVerdict {
	command: string;
	key: string;
	isWindows: boolean;
}

const verifiedPathCommands = new BoundedLruCache<string, VerifiedPathVerdict>(
	256,
);

/**
 * The session boundary for the PATH verdict store. Captured before an async
 * check and consulted before publishing, so a probe that straddles a session
 * reset never hands the fresh session an old verdict.
 */
const verifiedPathGeneration = createGenerationSource("verified-tool-path");

function effectiveEnv(
	env: NodeJS.ProcessEnv,
	isWindows: boolean,
): NodeJS.ProcessEnv {
	if (env === process.env) return env;
	return isWindows
		? mergeWindowsEnvironment(process.env, env)
		: { ...process.env, ...env };
}

/**
 * The file the runner's own spawn resolves for `command` in this launch
 * context. Uses safe-spawn's resolvers, never a second suffix list: on
 * Windows `resolveWindowsCommandForEnvironment` follows the effective
 * PATHEXT order, on POSIX `resolveSearchPathCommand` follows the kernel's
 * PATH rule.
 */
function resolveSpawnFile(
	command: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	isWindows: boolean,
): string | undefined {
	const scoped = trustScopedEnvironment(env, cwd);
	return isWindows
		? resolveWindowsCommandForEnvironment(command, cwd, scoped)?.resolvedPath
		: resolveSearchPathCommand(command, scoped.PATH, cwd);
}

/** Evidence read BEFORE a verification check, to be re-checked before publishing. */
export interface VerifiedPathCapture {
	readonly command: string;
	readonly isWindows: boolean;
	readonly key: string;
	readonly resolvedPath: string;
	readonly stamp: string;
	readonly generation: GenerationHandle;
}

/**
 * Capture the exact spawn file, memo key and stamp BEFORE probing. On Windows
 * the installer's verification probes the file `findCommandOnPath` names; the
 * verdict is reusable only when the spawn's own resolver names that same file
 * (#6670).
 */
export function captureVerifiedToolPath(
	command: string,
	isWindows = process.platform === "win32",
	env: NodeJS.ProcessEnv = process.env,
	cwd: string = process.cwd(),
): VerifiedPathCapture | undefined {
	const key = pathWalkMemoKey(command);
	const spawnPath = resolveSpawnFile(
		command,
		cwd,
		effectiveEnv(env, isWindows),
		isWindows,
	);
	if (!spawnPath) return undefined;
	if (isWindows) {
		const verifiedPath = findCommandOnPath(command, true);
		if (verifiedPath !== spawnPath) return undefined;
	}
	const stamp = readFileStamp(spawnPath);
	if (stamp === undefined) return undefined;
	return {
		command,
		isWindows,
		key,
		resolvedPath: spawnPath,
		stamp,
		generation: verifiedPathGeneration.capture(),
	};
}

/**
 * Publish a captured verdict only when the session is still the one that
 * captured it and its path, key and stamp are unchanged after the check.
 */
export function publishVerifiedToolPath(
	toolId: string,
	capture: VerifiedPathCapture,
	env: NodeJS.ProcessEnv = process.env,
	cwd: string = process.cwd(),
): void {
	const merged = effectiveEnv(env, capture.isWindows);
	capture.generation.guardedWrite(`${toolId}:${capture.command}`, () => {
		const spawnPath = resolveSpawnFile(
			capture.command,
			cwd,
			merged,
			capture.isWindows,
		);
		if (
			pathWalkMemoKey(capture.command) !== capture.key ||
			spawnPath !== capture.resolvedPath ||
			readFileStamp(capture.resolvedPath) !== capture.stamp
		) {
			verifiedPathCommands.delete(toolId);
			return;
		}
		verifiedPathCommands.set(toolId, {
			command: capture.command,
			key: capture.key,
			isWindows: capture.isWindows,
			resolvedPath: capture.resolvedPath,
			stamp: capture.stamp,
		});
	});
}

/** Record that `toolId` resolved to the verified PATH `command`. */
export function noteVerifiedToolPath(
	toolId: string,
	command: string,
	isWindows = process.platform === "win32",
	env: NodeJS.ProcessEnv = process.env,
	cwd: string = process.cwd(),
): void {
	const capture = captureVerifiedToolPath(command, isWindows, env, cwd);
	if (!capture) {
		verifiedPathCommands.delete(toolId);
		return;
	}
	publishVerifiedToolPath(toolId, capture, env, cwd);
}

/** Drop a tool's verified PATH verdict (a fresh resolution replaces it). */
export function forgetVerifiedToolPath(toolId: string): void {
	verifiedPathCommands.delete(toolId);
}

/**
 * The PATH command the installer verified for `toolId`, if one was proved for
 * the exact launch context and file the runner will use.
 */
export function getVerifiedToolPath(
	toolId: string,
	cwd: string = process.cwd(),
	env?: NodeJS.ProcessEnv,
): string | undefined {
	const verdict = verifiedPathCommands.get(toolId);
	if (!verdict) return undefined;
	if (verdict.key !== pathWalkMemoKey(verdict.command)) return undefined;
	const spawnPath = resolveSpawnFile(
		verdict.command,
		cwd,
		effectiveEnv(env ?? process.env, verdict.isWindows),
		verdict.isWindows,
	);
	if (spawnPath !== verdict.resolvedPath) return undefined;
	if (!stampedVerdictHolds(verdict)) return undefined;
	return verdict.command;
}

/** Clear every session verdict (session reset). */
export function resetVerifiedToolPaths(): void {
	verifiedPathCommands.clear();
	verifiedPathGeneration.bump();
}
