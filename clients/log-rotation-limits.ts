/**
 * The log rotation threshold, in its own leaf (#5702).
 *
 * This module deliberately imports only `env-utils.ts`, the owner of the one
 * numeric text rule (#6166), itself a leaf over `bounded-cache.ts` that the
 * loggers already import: every `*-logger.ts` module reads
 * this value at module load, and those modules are imported from everywhere —
 * including by `clients/log-cleanup.ts`'s own graph (its retention sweep
 * reaches `file-utils.ts`, `mcp/ipc.ts` and `session-state-store.ts`, whose
 * graphs reach the loggers back). Keeping the threshold here breaks the
 * `loggers -> log-cleanup -> owners -> loggers` cycle at its thinnest edge,
 * the same shape `clients/bounded-cache.ts` and the other declared leaves
 * exist for (#2504): a heavyweight importer reaches a small shared primitive
 * without dragging the primitive's owner's graph along.
 */

import { nonNegativeIntEnv } from "./env-utils.js";

export const UNLIMITED = Number.POSITIVE_INFINITY;

export interface LimitReading {
	/** The effective limit; `UNLIMITED` when the variable says so. */
	value: number;
	/** Set when the variable held something unusable and the default applied. */
	invalid?: string;
}

/**
 * Read a numeric limit from the environment. Unset or blank is the default; `0`
 * (however many zeros), `off` or `unlimited` is no limit; a positive integer is
 * itself. The number follows the one text rule every numeric `PI_LENS_*` knob
 * shares (`nonNegativeIntEnv`: a whole number, an optional `ms`), and a refusal
 * lands in its `env-knob-invalid` tally as well. Anything else,
 * including an integer too long to be finite and `7d`, falls back to
 * the default and says so in `invalid`, so the caller can report it instead of
 * silently running with a number the user did not write.
 */
export function readLimitFromEnv(
	name: string,
	defaultValue: number,
): LimitReading {
	const raw = process.env[name];
	// A blank reads as unset, as it does for every numeric knob (#6166).
	if (raw === undefined || raw.trim() === "") return { value: defaultValue };
	const word = raw.trim().toLowerCase();
	if (word === "off" || word === "unlimited") return { value: UNLIMITED };
	// A 400-digit integer is refused by the rule: unusable, not "no limit".
	const parsed = nonNegativeIntEnv(name, undefined);
	// `000` is zero too: every spelling of zero means no limit.
	if (parsed !== undefined) return { value: parsed === 0 ? UNLIMITED : parsed };
	return { value: defaultValue, invalid: `${name}=${raw.trim()}` };
}

/** Every environment variable that bounds a log's age or size, with its default. */
export const LOG_LIMIT_ENVS = {
	retentionDays: { name: "PI_LENS_LOG_RETENTION_DAYS", default: 7 },
	maxSizeMB: { name: "PI_LENS_MAX_LOG_SIZE_MB", default: 10 },
	readGuardMaxBytes: { name: "PI_LENS_READ_GUARD_MAX_BYTES", default: 1048576 },
	actionableWarningsMaxBytes: {
		name: "PI_LENS_AW_LOG_MAX_BYTES",
		default: 1048576,
	},
	astGrepMaxBytes: {
		name: "PI_LENS_AST_GREP_LOG_MAX_BYTES",
		default: 1048576,
	},
	dispositionMaxBytes: {
		name: "PI_LENS_DISPOSITION_LOG_MAX_BYTES",
		default: 1048576,
	},
	deadCodeMaxBytes: {
		name: "PI_LENS_DEAD_CODE_LOG_MAX_BYTES",
		default: 1048576,
	},
} as const;

/** The effective value of one log limit; `UNLIMITED` when the variable says so. */
export function getLogLimit(key: keyof typeof LOG_LIMIT_ENVS): number {
	const { name, default: defaultValue } = LOG_LIMIT_ENVS[key];
	return readLimitFromEnv(name, defaultValue).value;
}

/** Each log-limit variable that holds an unusable value, as `NAME=value`. */
export function unusableLogLimitEnv(): string[] {
	return Object.values(LOG_LIMIT_ENVS).flatMap(
		({ name, default: defaultValue }) => {
			const { invalid } = readLimitFromEnv(name, defaultValue);
			return invalid === undefined ? [] : [invalid];
		},
	);
}

/** Rotation threshold for every active `~/.pi-lens/*.log`, in MB. */
export function getMaxLogSizeMB(): number {
	return getLogLimit("maxSizeMB");
}
