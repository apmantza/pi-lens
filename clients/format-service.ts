/**
 * Format Service for pi-lens
 *
 * Concurrent formatter execution using Effect-TS.
 * Auto-formats files on write with a single selected formatter per file.
 *
 * Key features:
 * - Chooses one formatter per file using config-gated or smart-default policy
 * - Runs formatting with timeout protection
 * - FileTime integration for safety
 * - Explicit config wins; otherwise smart defaults apply
 */

import { logExtension } from "./extension-log.js";
import * as path from "node:path";
import { refuseOutOfRootWrites } from "./write-source-file.js";
import { realpathOrResolve } from "./path-utils.js";
import { recordFormatter } from "./widget-state.js";
import { FileTime } from "./file-time.js";
import type {
	FormatterInfo,
	FormatterOutcomeKind,
	FormatterResult,
} from "./formatters.js";
import { loadFormatters } from "./formatters-lazy.js";
import { bounded } from "./deadline-utils.js";
import type { LedgerHookKey } from "./hook-budgets.js";
import type { FileMutationHold } from "./file-mutation-queue.js";

// --- Configuration ---

/** Reserved for future batching; formatting currently runs one selected formatter per file. */
const DEFAULT_FORMATTER_CONCURRENCY = 1;

// --- Types ---

export interface FormatOptions {
	/** Skip auto-format even if enabled (manual mode) */
	skip?: boolean;
	/** Specific formatters to use (overrides detection) */
	formatters?: string[];
	/** Abort and aggregate wall budget for hook-owned formatting. */
	signal?: AbortSignal;
	budgetMs?: number;
	hook?: LedgerHookKey;
	/**
	 * #3558: pi's mutation queue for the file, entered by each formatter once
	 * its command is resolved (see `formatters.formatFile`).
	 */
	writeHold?: FileMutationHold;
	/**
	 * #5998: taken by each formatter right before it writes, and settled when its
	 * child has ended, whatever bound gave up on it.
	 */
	ownWrite?: (filePath: string) => () => void;
	/**
	 * The session root the file is classified against (#4689). A file whose
	 * identity is not in a writable root (`session`, `linked-worktree`) is
	 * refused and nothing is written, whichever spelling named it.
	 */
	sessionRoot: string;
}

export interface FormatSummary {
	filePath: string;
	formatters: Array<{
		name: string;
		success: boolean;
		changed: boolean;
		error?: string;
		/** Typed outcome kind (#2413) — separates `unavailable` from `failed`. */
		outcome: FormatterOutcomeKind;
	}>;
	anyChanged: boolean;
	allSucceeded: boolean;
	/** Formatters whose lookup gave no answer, so nothing ran (#4909). */
	notAsked?: readonly string[];
	/**
	 * #3506: settles once every formatter a bound gave up on has settled. The
	 * bound returns while the in-place child runs on and writes later, so a
	 * caller holding the file's mutation queue keeps it until then. #3858:
	 * present only when a bound gave up on one, so its presence is how a caller
	 * knows a late write is coming (it syncs that write to the LSP).
	 */
	abandoned?: Promise<void>;
}

// --- Format Service ---

export class FormatService {
	private fileTime: FileTime;
	private enabled: boolean;

	constructor(sessionID: string, enabled: boolean = true) {
		// Its own table: a `FileTime` is keyed by session id, and the read
		// guard's is the session's. Sharing it let every stamp here vouch for
		// bytes the agent never saw (#3525).
		this.fileTime = new FileTime(`${sessionID}:format`);
		this.enabled = enabled;
	}

	/**
	 * Format a file with the single selected formatter for that file.
	 */
	async formatFile(
		filePath: string,
		options: FormatOptions,
	): Promise<FormatSummary> {
		// The file a formatter writes is the identity, not the link that named it
		// (#4689): `AGENTS.md -> CLAUDE.md` formats CLAUDE.md.
		const absolutePath = realpathOrResolve(filePath);
		const cwd = path.dirname(absolutePath);

		// Skip if disabled
		if (options.skip || !this.enabled) {
			return {
				filePath: absolutePath,
				formatters: [],
				anyChanged: false,
				allSucceeded: true,
			};
		}

		// A link inside the session can lead outside it; the class is decided on
		// the identity, so the target of such a link is never rewritten here.
		const refused = refuseOutOfRootWrites(
			[absolutePath],
			options.sessionRoot,
			"format",
		);
		if (refused.length > 0) {
			return {
				filePath: absolutePath,
				formatters: [],
				anyChanged: false,
				allSucceeded: true,
			};
		}

		// Check if file was modified externally (safety check)
		if (this.fileTime.hasChanged(absolutePath)) {
			logExtension({
				subsystem: "format",
				level: "warn",
				message: `File ${absolutePath} modified externally, skipping format`,
				metadata: { filePath: absolutePath },
			});
			return {
				filePath: absolutePath,
				formatters: [],
				anyChanged: false,
				allSucceeded: false,
			};
		}

		// Get formatters for this file
		const formatters = options.formatters
			? await this.getFormattersByName(options.formatters)
			: await (await loadFormatters()).getFormattersForFile(absolutePath, cwd);

		if (formatters.length === 0) {
			const { notAsked } = formatters as { notAsked?: readonly string[] };
			return {
				...(notAsked && { notAsked }),
				filePath: absolutePath,
				formatters: [],
				anyChanged: false,
				allSucceeded: true,
			};
		}

		// Run formatters with limited concurrency
		const abandoned: Promise<unknown>[] = [];
		const results = await this.runFormattersWithConcurrency(
			absolutePath,
			formatters,
			DEFAULT_FORMATTER_CONCURRENCY,
			options.signal,
			options.budgetMs,
			options.hook,
			abandoned,
			options.writeHold,
			options.ownWrite,
		);

		// Record new file state after formatting
		this.fileTime.read(absolutePath);

		for (const [index, result] of results.entries()) {
			// The widget keys syntactically (#1020), so its writers pass the path
			// identity; this method resolved it at its entry (`absolutePath`), the
			// key the pipeline's own record for the same file uses (#4689 item 3).
			recordFormatter(
				absolutePath,
				formatters[index]?.name ?? "unknown",
				result.changed,
				result.success,
				result.outcome,
			);
		}

		// Build summary
		const anyChanged = results.some((r) => r.changed);
		const allSucceeded = results.every((r) => r.success);

		return {
			filePath: absolutePath,
			formatters: results.map((r, i) => ({
				name: formatters[i].name,
				success: r.success,
				changed: r.changed,
				...(r.error === undefined ? {} : { error: r.error }),
				outcome: r.outcome,
			})),
			anyChanged,
			allSucceeded,
			...(abandoned.length === 0
				? {}
				: { abandoned: Promise.allSettled(abandoned).then(() => {}) }),
		};
	}

	/**
	 * Run the selected formatter with timeout protection.
	 */
	private async runFormattersWithConcurrency(
		filePath: string,
		formatters: FormatterInfo[],
		_concurrency = DEFAULT_FORMATTER_CONCURRENCY,
		signal?: AbortSignal,
		budgetMs = 30_000,
		hook: LedgerHookKey = "tool_result_edit",
		abandoned: Promise<unknown>[] = [],
		writeHold?: FileMutationHold,
		ownWrite?: FormatOptions["ownWrite"],
	): Promise<FormatterResult[]> {
		const results: FormatterResult[] = [];
		const startedAt = Date.now();

		for (const formatter of formatters) {
			const remainingMs = budgetMs - (Date.now() - startedAt);
			if (remainingMs <= 0) {
				results.push({
					success: false,
					changed: false,
					outcome: "failed",
					error: `Formatter aggregate budget exhausted before ${formatter.name}`,
				});
				continue;
			}
			// The shared bound owns both the aggregate timer and abort listener.
			// This keeps one total formatter budget per file instead of re-arming a
			// 30s timer for every formatter.
			try {
				let settleOwnWrite: (() => void) | undefined;
				const run: Promise<FormatterResult> = loadFormatters()
					.then(({ formatFile }) =>
						formatFile(filePath, formatter, async () => {
							await writeHold?.enter(run);
							settleOwnWrite = ownWrite?.(filePath);
						}),
					)
					.finally(() => settleOwnWrite?.());
				const result = await bounded(run, {
					ms: remainingMs,
					signal,
					hook,
					label: "formatter-aggregate",
				});
				if (result) results.push(result);
				else if (signal?.aborted) {
					// Caller cancellation is intentional. Do not turn Escape into a
					// formatter failure or requeue record.
					abandoned.push(run);
					break;
				} else {
					abandoned.push(run);
					results.push({
						success: false,
						changed: false,
						outcome: "failed",
						error: `Formatter ${formatter.name} exceeded aggregate budget`,
					});
					break;
				}
			} catch (error) {
				// A timeout or thrown error here is a real failure (#2413): the
				// formatter ran and did not complete, distinct from an unavailable
				// executable (which formatFile classifies before spawning).
				results.push({
					success: false,
					changed: false,
					outcome: "failed",
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}

		return results;
	}

	/**
	 * Get formatters by name (for explicit formatter selection)
	 */
	private async getFormattersByName(names: string[]): Promise<FormatterInfo[]> {
		const { listAllFormatters, ...formatters } = await loadFormatters();
		const allNames = listAllFormatters();

		return names
			.filter((name) => allNames.includes(name))
			.map((name) => {
				// Convert hyphenated name to camelCase then append Formatter
				// e.g. "php-cs-fixer" → "phpCsFixerFormatter", "clang-format" → "clangFormatFormatter"
				const camel = name.replace(/-([a-z])/g, (_, c: string) =>
					c.toUpperCase(),
				);
				const key = `${camel}Formatter` as keyof typeof formatters;
				return formatters[key] as FormatterInfo;
			})
			.filter(Boolean);
	}

	/**
	 * Assert file hasn't changed before editing
	 * Throws FileTimeError if file modified externally
	 */
	assertUnchanged(filePath: string): void {
		this.fileTime.assert(realpathOrResolve(filePath));
	}

	/**
	 * Check if file has changed externally
	 */
	hasChanged(filePath: string): boolean {
		return this.fileTime.hasChanged(realpathOrResolve(filePath));
	}

	/**
	 * Record file read (after agent reads file)
	 */
	recordRead(filePath: string): void {
		this.fileTime.read(realpathOrResolve(filePath));
	}

	/**
	 * Clear detection cache
	 */
	clearCache(): void {
		void loadFormatters().then(({ clearFormatterRuntimeState }) =>
			clearFormatterRuntimeState(),
		);
	}
}

// --- Singleton Instance ---

let globalFormatService: FormatService | null = null;
let currentSessionID: string | null = null;

export function getFormatService(
	sessionID?: string,
	enabled: boolean = true,
): FormatService {
	// Create new instance if:
	// 1. No service exists yet
	// 2. Session ID changed (different session)
	const shouldCreateNew =
		!globalFormatService || (sessionID && sessionID !== currentSessionID);

	if (shouldCreateNew) {
		globalFormatService = new FormatService(sessionID ?? "default", enabled);
		currentSessionID = sessionID ?? "default";
	}
	return globalFormatService!;
}

export function resetFormatService(): void {
	void loadFormatters().then(({ clearFormatterRuntimeState }) =>
		clearFormatterRuntimeState(),
	);
	globalFormatService = null;
	currentSessionID = null;
}

/**
 * Reset format service and clear all file tracking state.
 * Use this in tests to ensure complete isolation.
 */
export function clearFormatServiceAndFileState(): void {
	resetFormatService();
}

/** The one sentence for a format skipped because a lookup gave no answer. */
export function formatNotAskedText(
	file: string,
	formatters: readonly string[],
): string {
	return `Auto-format did not run on ${file}: the lookup of ${formatters.join(", ")} did not answer in time.`;
}

/** No `formatter`: the step itself failed, before or beside a formatter. */
export interface FormatFailure {
	formatter?: string;
	reason: string;
}

export interface FormatPhaseResult {
	/** The lookup gave no answer: the file is not formatted yet (#4909). */
	formatNotAsked?: readonly string[];
	formatChanged: boolean;
	formattersUsed: string[];
	formatFailures: FormatFailure[];
	/**
	 * Formatters whose executable was proven absent this run (#2413). Kept apart
	 * from `formatFailures` so the deferred drain never requeues durable
	 * unavailability as a transient `format-failed`, and so the user is never
	 * shown unavailable infrastructure as a code error.
	 */
	formatUnavailable: Array<{ formatter: string; reason: string }>;
	fileContent: string | undefined;
	/** #3574: the bytes `fileContent` was decoded from. */
	fileBytes: Buffer | undefined;
	/** #3481: `performance.now()` taken before `fileContent` was read. */
	fileReadStamp: number;
	/**
	 * #3529: settles once every formatter the service's bound gave up on has
	 * settled, so a caller can sync what that child wrote after `fileContent`.
	 */
	abandoned?: Promise<void>;
	/** #3503: `Date.now()` taken before `fileContent` was read. */
	fileReadAtMs: number;
}
