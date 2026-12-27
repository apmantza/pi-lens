/**
 * Session-scoped cooldown for commands whose spawn TIMED OUT (#1995).
 *
 * Live evidence: one wedged `markdownlint-cli2.cmd` on Windows charged its
 * failure budget three times for a single edit — availability verification
 * (30s, SIGTERM), autofix `--fix` (30s), and the lint runner (15s) each paid
 * separately, because a positive probe/cache verdict said nothing about the
 * command's ability to COMPLETE. Total post-edit cost: 52-60 seconds.
 *
 * This seam is the shared negative evidence:
 * - `noteSpawnTimeout` records that a spawn timed out, in which phase, and
 *   what wrapper kind it had; every record emits one bounded latency row so
 *   the session stays auditable. Its one production caller is
 *   `safeSpawnAsync` (#5413), for a spawn that carries a cooldown identity:
 *   the runner scope the dispatcher enters around `runner.run` (keyed by
 *   runner id) or the autofix lane's explicit option (keyed by command).
 * - `isInSpawnTimeoutCooldown` is consulted before a runner runs (dispatcher,
 *   by runner id), before an availability probe and before an autofix spawn
 *   (by command), so ONE wedged executable consumes at most ONE bounded
 *   failure budget per lane per session (invariant 1) and a timeout/skipped
 *   result is never re-reported as clean (invariant 4).
 *
 * One exception (#6520): a runner whose child timed out gets one background
 * retry per session, reserved here (`reserveSpawnTimeoutRetry`). Only that
 * reservation's lint run passes the dispatcher's cooldown check; its
 * availability probe passes the record the first run armed and no other.
 *
 * Durability contract: SESSION. A hot loop of edits must not retry (a wedged
 * `.cmd` shim does not heal between edits), but a new session may — the
 * executable or its environment may have changed. Reset is registered in the
 * session-state registry (`spawn-timeout-cooldown:latches`) and wired into
 * `handleSessionStart`.
 */

import path from "node:path";
import { logLatency } from "./latency-logger.js";
import { normalizeLoggedPath } from "./path-utils.js";
import { getProcessSingleton } from "./process-singletons.js";
import {
	type SpawnCooldownIdentity,
	spawnCooldownScope,
} from "./spawn-abort-scope.js";

interface SpawnTimeoutRecord {
	tool: string;
	command: string;
	phase: string;
	atMs: number;
	/** The run whose spawn armed it (#6520). */
	by?: SpawnCooldownIdentity;
}

/**
 * The map lives in one process-wide cell (`getProcessSingleton`): multiple
 * module instances of THIS file must share one cooldown population, because a
 * consumer holding instance A must observe what a consumer holding instance B
 * recorded. Re-evaluation happens whenever vi.resetModules() runs in tests or
 * a bundled copy loads beside a compiled one - module identity is simply not
 * a reliable key for session-scoped state. The seam's family version also
 * keeps a cell another build shaped differently from being read as this one.
 */
interface SpawnTimeoutGlobalState {
	timedOutByCommand: Map<string, SpawnTimeoutRecord>;
	/** #6520: one entry per (session, runner), kept once spent. */
	retries: Map<string, SpawnTimeoutRetry<unknown>>;
}
function state(): SpawnTimeoutGlobalState {
	return getProcessSingleton<SpawnTimeoutGlobalState>(
		"spawn-timeout-cooldown",
		2,
		() => ({ timedOutByCommand: new Map(), retries: new Map() }),
	);
}
function cooldowns(): Map<string, SpawnTimeoutRecord> {
	return state().timedOutByCommand;
}

/** Wrapper kind for the telemetry record: how the command will be launched. */
function wrapperKindOf(command: string): string {
	const ext = path.extname(command);
	return ext ? ext.slice(1) : "bare";
}

export interface NoteSpawnTimeoutInput {
	/** The tool as a reader would name it ("markdownlint"). */
	tool: string;
	/** The RESOLVED command (absolute where the caller knows it). */
	command: string;
	/**
	 * What the cooldown is keyed by, when it is not `command` (#5413): a
	 * runner id. A runner often spawns a launcher (`node`, `java`, `mix`), and
	 * keying a launcher would cool every tool it launches.
	 */
	subject?: string;
	/** Which lane paid the budget: "availability" | "autofix" | "lint" | ... */
	phase: string;
	/** The timeout budget that was consumed, when known. */
	durationMs?: number;
	/** The run whose spawn timed out, when a scope carried one (#6520). */
	by?: SpawnCooldownIdentity;
	/**
	 * #2010: how the process tree died after the budget expired, from the
	 * spawn result's own measurement - distinct evidence from the budget
	 * number, never folded into it.
	 */
	teardown?: {
		ms: number;
		outcome: "exited" | "killed-by-signal" | "escalate-kill";
	};
}

/**
 * Cooldown key: the command's basename minus extension, lowercased.
 *
 * Deliberately NOT the full resolved path: the three lanes resolve the same
 * physical binary through different helpers (PATH-resolved absolute,
 * `<cwd>/node_modules/.bin/...`, bare name), and cross-lane sharing is the
 * entire point (#1995 - otherwise each lane pays its own first budget).
 */
function cooldownKey(command: string): string {
	return path
		.basename(command)
		.replace(/\.[^.]+$/, "")
		.toLowerCase();
}

export function noteSpawnTimeout(input: NoteSpawnTimeoutInput): void {
	const key = cooldownKey(input.subject ?? input.command);
	cooldowns().set(key, {
		tool: input.tool,
		command: input.command,
		phase: input.phase,
		atMs: Date.now(),
		...(input.by && { by: input.by }),
	});
	// #2229 review round 1, F3, reverted in round 3 (R2-F2): normalizing
	// `filePath` here is fine (it is `logLatency`'s emit-seam field, a
	// display value with no reader). `metadata.command` is NOT a display
	// value — `safe-spawn-timeout-teardown.test.ts` reads it back to match
	// the cooldown row against the RAW command, and `cooldownKey` above
	// deliberately keys on basename because the same binary arrives in
	// multiple spellings across call sites. Normalizing it changed a
	// correlation key's contents, which is a behavior change other code
	// reads, not just a display fix — narrower than what F3 asked for.
	// `filePath` and `metadata.command` can legitimately show two spellings
	// of the same command in one record; if that turns out to matter, the
	// fix belongs in a follow-up that stops `filePath` from carrying
	// commands at all, not in widening this field's normalization.
	logLatency({
		type: "phase",
		toolName: input.tool,
		phase: "spawn_timeout_cooldown",
		filePath: normalizeLoggedPath(input.command),
		durationMs: input.durationMs ?? 0,
		status: "cooldown_armed",
		metadata: {
			command: input.command,
			...(input.subject !== undefined && { subject: input.subject }),
			wrapperKind: wrapperKindOf(input.command),
			timeoutPhase: input.phase,
			...(input.durationMs !== undefined && {
				timeoutBudgetMs: input.durationMs,
			}),
			...(input.teardown && {
				teardownMs: input.teardown.ms,
				teardownOutcome: input.teardown.outcome,
			}),
		},
	});
}

/**
 * True while `command` is cooling down after a spawn timeout. Every
 * invocation path for this command should skip WITHOUT spawning and report
 * an honest "not checked" outcome (skipped / 0-fixes), never clean.
 *
 * A retry does not read the record its own first run armed (#6520); another
 * run's cooldown stops it.
 */
export function isInSpawnTimeoutCooldown(command: string): boolean {
	const armed = cooldowns().get(cooldownKey(command));
	if (!armed) return false;
	const retryOf = spawnCooldownScope.getStore()?.retryOf;
	return !retryOf || armed.by !== retryOf;
}

/** A runner's one background retry; `target` is what it will run on. */
export interface SpawnTimeoutRetry<T> {
	readonly sessionId: string;
	readonly runnerId: string;
	/** Released on settle; the spent entry stays and blocks another. */
	target: T | undefined;
}

function retryKey(sessionId: string, runnerId: string): string {
	return `${sessionId}\0${runnerId}`;
}

/** A retry is current until a session reset drops it. */
function isCurrentRetry(retry: SpawnTimeoutRetry<unknown>): boolean {
	return (
		state().retries.get(retryKey(retry.sessionId, retry.runnerId)) === retry
	);
}

/** Reserve the one retry; `undefined` when this session already spent it. */
export function reserveSpawnTimeoutRetry<T>(
	sessionId: string,
	runnerId: string,
	target: T,
): SpawnTimeoutRetry<T> | undefined {
	const key = retryKey(sessionId, runnerId);
	if (state().retries.has(key)) return undefined;
	const retry = { sessionId, runnerId, target };
	state().retries.set(key, retry);
	return retry;
}

/** A later dispatch the cooldown skipped is the retry's latest known file. */
export function retargetSpawnTimeoutRetry<T>(
	sessionId: string,
	runnerId: string,
	target: (previous: unknown) => T,
): void {
	const retry = state().retries.get(retryKey(sessionId, runnerId));
	if (retry?.target) retry.target = target(retry.target);
}

/** The target to retry, or `undefined` when a session reset cancelled it. */
export function startSpawnTimeoutRetry<T>(
	retry: SpawnTimeoutRetry<T>,
): T | undefined {
	return isCurrentRetry(retry) ? retry.target : undefined;
}

/** Spend the retry. Recovery clears the record its own first run armed, and no other. */
export function settleSpawnTimeoutRetry(
	retry: SpawnTimeoutRetry<unknown>,
	recovered: boolean,
	by?: SpawnCooldownIdentity,
): void {
	if (!isCurrentRetry(retry)) return;
	retry.target = undefined;
	if (!recovered) return;
	const key = cooldownKey(retry.runnerId);
	const armed = cooldowns().get(key);
	if (by !== undefined && armed?.by === by) cooldowns().delete(key);
}

/**
 * Session-start re-arm seam (registered in the session-state registry):
 * a new session may retry a command the previous session cooled down -
 * the executable or its environment may have changed.
 */
export function resetSpawnTimeoutCooldowns(): void {
	cooldowns().clear();
	state().retries.clear();
}
