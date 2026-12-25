/** A fixture from LSP_FIXTURES, as far as this module cares. */
export interface LspFixtureLike {
	lang: string;
	dir: string;
	file: string;
	gitInit?: boolean;
	disableServers?: readonly string[];
}

/** `cpSync` options for every fixture copy: a local build's `_build` stays out. */
export const FIXTURE_COPY: {
	recursive: true;
	filter: (source: string) => boolean;
};

/** Date every file under `dir` in the past, so a new server sees no change. */
export function ageFixtureCopy(dir: string): void;

export interface DisableServersContext {
	workspace: string;
	absFile: string;
	fx: LspFixtureLike;
}

export interface BootstrapFixtureWorkspaceOptions {
	/** The caller's own `initLSPConfig` (each script imports it from a slightly different `dist/` entry point). */
	initLSPConfig: (cwd: string) => Promise<void>;
	/** Repo root the fixture's `dir` is resolved against. */
	repoRoot: string;
	/** Prefix for the generated `os.tmpdir()` workspace name. Ignored when `workspace` is given. */
	tmpPrefix?: string;
	/** Use this directory as-is instead of creating a fresh one (probe-clean-signal.mjs's shape). */
	workspace?: string;
	/** Defaults to `fx.gitInit`. */
	gitInit?: boolean;
	/**
	 * Omitted → `fx.disableServers`. An array → an explicit override. A
	 * function → computed AFTER the workspace is copied and registered
	 * (bench-lsp.mjs's shape, which needs a real file path to compute it).
	 */
	disableServers?:
		| readonly string[]
		| ((ctx: DisableServersContext) => readonly string[]);
}

export interface BootstrapFixtureWorkspaceResult {
	workspace: string;
	absFile: string;
	cleanup: () => void;
	disabledServers: readonly string[];
}

export function bootstrapFixtureWorkspace(
	fx: LspFixtureLike,
	opts: BootstrapFixtureWorkspaceOptions,
): Promise<BootstrapFixtureWorkspaceResult>;

/**
 * #5348: the refusal text when `expected` (a fixture's `expectLaunchVariant`)
 * is set and no snapshot carries that `launchVariant`; `undefined` otherwise.
 */
export function launchVariantMismatch(
	expected: string | undefined,
	snapshots: ReadonlyArray<{ launchVariant?: string }>,
): string | undefined;

export interface WithScratchHomeOptions {
	/** Skip pinning even when PI_LENS_HOME is unset (no caller in this repo does today). */
	realHome?: boolean;
	tmpPrefix?: string;
}

export interface WithScratchHomeResult {
	/** The scratch dir now in effect (own or pre-existing), or undefined when `realHome` was passed. */
	dir: string | undefined;
	/** True only when this call actually created and pinned a fresh scratch dir. */
	pinned: boolean;
	/** Reverses this call's own env mutation (a no-op when `pinned` is false). */
	restore: () => void;
}

export function withScratchHome(
	opts?: WithScratchHomeOptions,
): WithScratchHomeResult;

export interface AdoptFixtureProjectTrustOptions {
	/** Repo root whose `dist/clients/project-trust.js` is imported. */
	repoRoot: string;
	/** Test seam: an `adoptProjectTrustFromContext` stand-in (smoke-tools.mjs `deps`). */
	adopt?: (ctx: { isProjectTrusted: () => boolean }) => unknown;
}

export function adoptFixtureProjectTrust(
	opts: AdoptFixtureProjectTrustOptions,
): Promise<void>;

/** `refused: project trust is <state>`, or undefined when trust is adopted. */
export function fixtureTrustRefusal(
	repoRoot: string,
): Promise<string | undefined>;

/** #6014: the mode a measurement may claim; `pull` only after an answered pull. */
export function measuredDiagnosticMode(
	support:
		| { mode: string; pullOutcome?: "answered" | "failed" }
		| null
		| undefined,
): string | undefined;

/** #6014 r2: one read of the measured mode, after the pull outcome settles. */
export function readMeasuredDiagnosticMode(
	readSupport: () => Promise<
		{ mode: string; pullOutcome?: "answered" | "failed" } | null | undefined
	>,
	opts?: {
		waitMs?: number;
		pollMs?: number;
		sleep?: (ms: number) => Promise<unknown>;
	},
): Promise<{
	mode: string | undefined;
	pullOutcome: "answered" | "failed" | undefined;
}>;

export function heldWorkspaces(): {
	hold(remove: (() => void) | undefined): void;
	release(service: { shutdown?: () => unknown } | undefined): Promise<void>;
};

export function unexpectedServerExits(
	logFile: string,
	sinceMs: number,
): Array<{
	serverId?: string;
	exitCode?: number | null;
	exitSignal?: string | null;
	root?: string;
}>;
