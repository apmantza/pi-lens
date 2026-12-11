// Type declarations for clean-signal.mjs (untyped .mjs imported from .ts tests).

// #594: fixed path shared by probe-clean-signal.mjs (writer) and
// notify-clean-signal-drift.mjs (reader).
export const DRIFT_SUMMARY_PATH: string;

/** #4512: the stale-cells tracking-issue body and verdict the probe stages. */
export const STALE_CELLS_BODY_PATH: string;
export const STALE_CELLS_STATE_PATH: string;
export const STALE_CELLS_ISSUE_TITLE: string;

export interface StaleCell {
	lang: string;
	server: string;
	cleanBehavior: string;
	firstPublish: string;
	/** #5960: optional so an older raised cell (no silence columns) still renders. */
	withdrawal?: string;
	openClean?: string;
	since: string;
	misses: number;
}

export function buildStaleCellsBody(
	cells: readonly StaleCell[],
	opts?: { runUrl?: string | null },
): string;

export function staleCellsVerdict(
	cells: readonly StaleCell[],
	opts?: { runUrl?: string | null },
): { state: "drift"; body: string } | { state: "clean" };

export function writeStaleCellsVerdict(
	cells: readonly StaleCell[],
	opts: {
		fullRun: boolean;
		env?: Record<string, string | undefined>;
		bodyPath?: string;
		statePath?: string;
	},
): "drift" | "clean" | "skipped" | "unwritten";

export interface CleanSignalObservations {
	dirtyPublishes?: number;
	dirtyVersioned?: number;
	cleanTransitionPublishes?: number;
	cleanTransitionVersioned?: number;
	/** #5960: dirty publishes carrying at least one diagnostic. */
	dirtyNonEmpty?: number;
	/** #5960: publishes for the fixed file; `undefined` when the phase was not reached or not trustworthy. */
	withdrawPublishes?: number;
	/** #5960: of `withdrawPublishes`, the empty sets. */
	withdrawEmpty?: number;
	/** #5960: publishes for a never-opened clean sibling; `undefined` as for `withdrawPublishes`. */
	openCleanPublishes?: number;
}

export function classifyCleanBehavior(obs: CleanSignalObservations): {
	behavior:
		| "publishes-versioned"
		| "publishes-unversioned"
		| "silent"
		| "unknown";
	tier: 2 | 3 | 0;
	tierLabel: "2" | "2*" | "3" | "";
	reason: string;
	/** #5960: `unknown` unless the phase ran on a client the dirty phase proved live. */
	withdrawal: "yes" | "no" | "unknown";
	openClean: "publishes" | "silent" | "unknown";
};

export function resolveProbeServerId(
	fx: { lang?: string; auxiliaryServerIds?: readonly string[] },
	servers: ReadonlyArray<{ id: string; role?: string }>,
): string | undefined;

export function createPublishTraceDrainer(options: {
	readLog: (offset: number) => {
		size: number;
		read: (offset: number) => { chunk: string; bytesRead: number } | null;
	};
	echoTrace?: boolean;
	/** #4615: the client's own document-key normalizer, applied to both sides. */
	documentPathKey?: (documentPath: string) => string;
}): {
	(
		sink: Array<{ server?: string; path?: string; document?: string }>,
		serverId: string,
		/** One document, or a list: each kept row then names the listed path it matched (`document`). */
		fixturePath: string | string[],
		/** #5960 r7: whether the log was read to its current end. */
	): boolean;
	reset(offset: number): void;
};

/** #5960 r7, r8: how a drained publish bears on the document's current text. */
export function classifyPublish(publish: {
	pubVersion?: string;
	docVersion?: string;
}): "counts" | "stale" | "unreadable";

export interface DriftInput {
	lang: string;
	behavior: string;
	/** #3444: the first-publish class of the same trace, when measured. */
	firstPublish?: string;
	/** #3444: a `clean: true` fixture, whose empty dirty phase is by design. */
	cleanFixture?: boolean;
	/** #5348: the measured server is an auxiliary; `silentOnClean` is never read for one. */
	auxiliary?: boolean;
}

export interface DriftResult {
	lang: string;
	kind:
		| "silent-not-marked"
		| "marked-not-silent"
		| "consistent"
		| "not-comparable";
	detail: string;
}

export function checkCleanSignalDrift(
	row: DriftInput,
	silentOnClean: boolean | undefined,
): DriftResult;

export function isDegenerateSilent(row: DriftInput): boolean;

export function aggregateDriftRows<R extends DriftInput>(
	rows: R[],
	keyOf?: (lang: string) => string,
): Array<R & { fixtures: string[] }>;

export function findCleanSignalDrift(
	rows: DriftInput[],
	lookupSilentOnClean: (lang: string) => boolean | undefined,
): DriftResult[];

// #3310: the first-publish axis — is a push server's FIRST publish the answer,
// or an empty placeholder sent while a one-time index builds?
export type FirstPublishClass =
	| "empty-first"
	| "direct"
	| "empty-only"
	| "unknown";

export function classifyFirstPublish(
	dirtyPublishes: Array<{ diags: number }> | undefined,
): { firstPublish: FirstPublishClass; reason: string };

export const COMPARABLE_FIRST_PUBLISH: Set<string>;

/** #3401: the `clean-behavior` values that are a measurement of anything. */
export const MEASURED_CLEAN_BEHAVIORS: Set<string>;

/** #3401: the matrix lang a probe fixture writes to (`x-clean` -> `x`). */
export function targetLangForFixture(lang: string, clean?: boolean): string;

/**
 * #4615: fixture rows -> one row per matrix lang, with each axis resolved to
 * its own authoritative fixture (clean-behavior: the `clean: true` fixture;
 * first-publish: a dirty sibling).
 */
export function resolveTargetLangRows<
	T extends DriftInput & {
		cleanFixture?: boolean;
		behavior: string;
		firstPublish?: string;
		targetLang?: string;
		withdrawal?: string;
		openClean?: string;
	},
>(
	measuredRows: readonly T[],
): Array<
	T & {
		lang: string;
		targetLang: string;
		firstPublishFrom?: string;
	}
>;

/** #4615: resolved rows -> the nightly log line naming each class's fixture. */
export function describeFirstPublishAuthors(
	targetLangRows: ReadonlyArray<{
		targetLang?: string;
		firstPublishFrom?: string;
	}>,
): string;

/** #5960: the report's withdrawal and open-clean tally lines, over push rows only. */
export function tallySilenceColumns(
	rows: ReadonlyArray<{
		mode?: string;
		withdrawal?: string;
		openClean?: string;
	}>,
): { withdrawal: string; openClean: string };

/** #3401: resolved probe rows -> `refreshCapabilityMatrix` observations. */
export function buildMatrixObservations(
	targetLangRows: ReadonlyArray<{
		targetLang: string;
		firstPublish?: string;
		behavior?: string;
		tierLabel?: string;
		tier?: number;
		withdrawal?: string;
		openClean?: string;
	}>,
): Array<{
	lang: string;
	firstPublish: string | null;
	cleanBehavior: string | null;
	tier: string;
	/** #5960: present only when measured (`yes`/`no`); `unknown` is never handed over. */
	withdrawal?: string;
	/** #5960: present only when measured (`publishes`/`silent`). */
	openClean?: string;
}>;

export const LANG_TO_STRATEGY_KEY: Record<string, string>;

export function strategyKeyForLang(lang: string): string;
