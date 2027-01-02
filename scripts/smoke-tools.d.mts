// Types for the (plain-JS) tool-smoke harness, so TS consumers — e.g. the
// smoke-fixture-coverage drift guard — can import its fixture arrays.
export interface SmokeFixture {
	lang: string;
	dir: string;
	file: string;
	cwd?: string;
	targets?: string[];
	tools?: string[];
	/** The runner whose answer stands in when this row's fallback never ran. */
	coveredBy?: string;
	/** Optional host-only binary name when `tools` is empty (`shuck`, `lake`). */
	optionalHostBinary?: string;
	expectDiagnostic?: boolean;
	expectDiagnosticCount?: number;
	expectRule?: string;
	expectedCwd?: string;
	expectedReason?: string;
	/**
	 * In the tier-1 parser lane (#1937): the tool installs as a pip/npm package
	 * or a single GitHub-release binary, with no language toolchain step.
	 */
	tier1?: boolean;
}
/** The clean-gate population split (#3217): every fixture the gate could drive,
 *  those that opted in, and those that carry an explicit exemption reason. */
export function lspGatePopulation(fixtures?: LspFixture[]): {
	eligible: LspFixture[];
	gated: LspFixture[];
	exempt: LspFixture[];
};
/** The nightly's `gated N / handshake-only M / unavailable K` census line. */
export function formatGateCensus(
	population: {
		eligible: LspFixture[];
		gated: LspFixture[];
		exempt: LspFixture[];
	},
	rows: Array<{ state: string }>,
	langs?: string[],
): string;

export interface OutsideDependencyKit {
	files: Record<string, string>;
	main: string;
	changed: { file: string; text: string };
	reportsChange: (text: string) => boolean;
}

export interface LspFixture {
	lang: string;
	dir: string;
	file: string;
	serverHint: string;
	expectedCwd?: string;
	expectedReason?: string;
	expectedTool?: string;
	tools?: string[];
	/** Optional host-only binary name when `tools` is empty (`shuck`, `lake`). */
	optionalHostBinary?: string;
	/**
	 * The registry server id this fixture's file routes to, when it is not the
	 * fixture's own `lang` (`typst` → `tinymist`, `jedi` → `python-jedi`). Set
	 * for scripts that key a row by SERVER id rather than by fixture lang; the
	 * harness itself never reads it (it resolves the live servers from the file).
	 */
	serverId?: string;
	/** Auxiliary (diagnostic-only) servers attached alongside the primary. */
	auxiliaryServerIds?: string[];
	auxiliarySourceMatch?: string;
	/** A tail edit moves the finding's line instead of appending below it. */
	dirtyTailShiftsFinding?: boolean;
	gitInit?: boolean;
	/** #6117: the budgeted confirmedClean phase runs in a fresh nested git project, so it measures a fresh client. */
	confirmedCleanProjectBoundary?: boolean;
	clean?: boolean;
	/** #5949: one cell per phase of the LSP phase grid. */
	phases?: Record<string, unknown>;
	/** The source text the gated fixture must contain (its seeded error). */
	lspGateMarker?: string;
	/** #3405: a server that publishes only after its project is active. A gated
	 *  fixture whose cold call finds nothing is polled to this deadline. */
	lspGateReadiness?: {
		deadlineMs: number;
		intervalMs: number;
		/** Why a confirmed-clean answer is asked again (#6475). */
		retriesConfirmedClean?: string;
	};
	/** The one fixture the nightly `lens_diagnostics mode=full` row drives
	 *  (#2780). */
	lensFull?: boolean;
	/** #5949: the phase grid's per-row inputs: the clean text the fix phases
	 *  write, and the created-module kit (#4320/#4346, `runCreatedModuleWitness`). */
	kit?: {
		cleanText: string;
		createdModule?: CreatedModuleWitness;
		deletedModule?: DeletedModuleKit;
		/** #6665: a row whose recreated-module pair is not its deleted one. */
		recreatedModule?: DeletedModuleKit;
		/** #6671: a project with a dependency folder beside it. */
		outsideDependency?: OutsideDependencyKit;
		watchedControlText?: string;
		conformanceCleanText?: string;
		rangedChanges?: boolean;
	};
	/** #4521/#4532: the config-file and root-marker phases the clean gate runs
	 *  on this fixture once its server is up (`runBornAfterStartConfigWitness`). */
	bornAfterStartConfig?: BornAfterStartConfigWitness;
	/** #4532 gap 3: the lockfile-less venv install phase the clean gate runs on
	 *  this fixture once its server is up (`runVenvInstallWitness`). */
	venvInstall?: VenvInstallWitness;
	/** #6547: the stored-answer phase the clean gate runs on this fixture. */
	storedReplay?: StoredReplayWitness;
	lombokJar?: boolean;
	expectNoMessageMatch?: string;
	expectCleanConfirmation?: string;
	/** The finding the fixture seeds, read by every layer (#6475). */
	finding?: import("./lib/lsp-production-budgets.mjs").SeededFinding;
	/** The handshake layer passes only on `finding`; otherwise on a handshake. */
	handshakeJudgesFinding?: boolean;
	/** The server reports no diagnostics, with the evidence. Its rows say so. */
	noDiagnostics?: string;
	disableServers?: string[];
	expectServerId?: string;
	/** Optional custom-server config written into the copied fixture workspace. */
	/** The install whose path replaces `customServer.command`. */
	customServerTool?: string;
	customServer?: {
		id: string;
		name: string;
		extensions: string[];
		command: string;
		args?: string[];
		env?: Record<string, string>;
		rootMarkers?: string[];
	};
	/** Optional pre-touch setup step, run in the COPIED temp workspace (#530) — a
	 * string command (split on whitespace) or an argv array. Bounded by
	 * FIXTURE_SETUP_TIMEOUT_MS; failure reports a distinct `setup-failed`
	 * status, never a false pass. */
	setup?:
		| string
		| string[]
		| {
				command: string[];
				proof: string;
				nestedProof?: string;
				server?: string;
		  };
	/** Optional expected `launchVariant` from the live capability snapshot
	 * (`getCapabilitySnapshots`), e.g. "native-ts7" (#526/#530). A mismatch —
	 * including a silent fallback to classic — is a FAILURE even when
	 * diagnostics arrived. */
	expectLaunchVariant?: string;
	/** #6117: the row's first clean check (the confirmedClean phase) carries a
	 * time budget: `multiple` x the row's recorded baseline in
	 * scripts/lib/smoke-first-clean-baselines.json. A missing or unusable
	 * baseline entry fails the row "no baseline", never green. */
	firstCleanBudget?: { multiple: number };
	/** #6117: an explicit-command override for a built-in server, written into
	 * the copied fixture workspace's `.pi-lens/lsp.json` (`lsp.serverOverrides`).
	 * A synchronous or asynchronous callback can use the run's resolved paths.
	 * Command resolution failures reject bootstrap and belong to the row. */
	serverOverrides?:
		| Record<
				string,
				{ command?: string | string[]; env?: Record<string, string> }
		  >
		| ((args: {
				resolvedTools?: Map<string, string>;
		  }) =>
				| Record<
						string,
						{ command?: string | string[]; env?: Record<string, string> }
				  >
				| undefined
				| Promise<
						| Record<
								string,
								{ command?: string | string[]; env?: Record<string, string> }
						  >
						| undefined
				  >);
}
/** #6117: one budgeted row's first-clean-check verdict. */
export function evaluateFirstCleanBudget(input: {
	lang: string;
	multiple: number;
	elapsedMs: number;
	baselines: Record<string, { baselineMs?: number; note?: string } | undefined>;
}): {
	verdict: "within-budget" | "over-budget" | "no-baseline";
	detail: string;
};
/** #6117: the committed per-row baseline table; unreadable reads as empty. */
export function readFirstCleanBaselines(
	file?: string,
): Record<string, { baselineMs?: number; note?: string }>;
/** #5949/#6117: run one row's grid phases; `firstCleanBaselines` feeds the
 * budgeted row's confirmedClean comparison. */
export function runGridPhases(
	fx: LspFixture,
	appearsPassed: boolean,
	ctx: unknown,
	firstCleanBaselines?: Record<string, { baselineMs?: number; note?: string }>,
): Promise<
	Array<{
		lang: string;
		runner: string;
		state: string;
		detail: string;
		diags: number;
	}>
>;
export interface FormatFixture {
	lang: string;
	dir: string;
	file: string;
	formatter: string;
	tools?: string[];
	/** Optional host-only binary name when `tools` is empty (`shuck`, `lake`). */
	optionalHostBinary?: string;
	/**
	 * "reformat" (default) — the formatter must rewrite the mis-formatted file.
	 * "preserve" — #1144's style-preserving refusal: the formatter is selected
	 * but must leave an unconfigured, style-less file byte-identical.
	 * "decline" (#6475) — no evidence the project chose the tool: leave the file
	 * alone and say why.
	 */
	expect?: "reformat" | "preserve" | "decline";
	/** The directory the formatter must be spawned in (#2777). */
	expectedCwd?: string;
}
export interface FormatResult {
	success: boolean;
	changed: boolean;
	error?: string;
	outcome: "formatted" | "unchanged" | "skipped" | "unavailable" | "failed";
}
/** Run the production Format smoke layer, optionally with injected seams. */
export function runFormatSmoke(options: {
	langs: string[];
	install: boolean;
	verbose: boolean;
	deps?: unknown;
}): Promise<number>;
export interface FormatRowVerdict {
	status: "pass" | "skip" | "fail";
	detail: string;
}
/** Classify one formatter result without running tools or touching files. */
export function classifyFormatRow(
	target: FormatResult,
	fx: FormatFixture,
): FormatRowVerdict;
export interface AutofixFixture {
	lang: string;
	dir: string;
	file: string;
	tool: string;
	tools?: string[];
	/** The bytes the fix must leave (#6475). */
	expected?: string;
	/** The PATH command behind `tool`, when the tool id resolves to none. */
	command?: string;
	/** Config files that exclude `file`: the fixer must then say nothing (#6839). */
	excluded?: Record<string, string>;
	/** The fixture opts into package-wide autofix. */
	packageWide?: boolean;
	/** Optional host-only binary name when `tools` is empty (`shuck`, `lake`). */
	optionalHostBinary?: string;
}
/** One LSP diagnostic, as far as the harness's verdicts are concerned. */
export interface SmokeDiagnostic {
	message?: string;
	source?: string;
	severity?: number;
}
/** Classify one real lsp_diagnostics primary-finding gate result. */
export function classifyLspGateResult(
	result: unknown,
	fixture: Pick<LspFixture, "serverHint" | "finding">,
	unavailable?: boolean,
): { state: "pass" | "skip" | "fail"; detail: string; diags: number };
/** Classify the official Docker BuildKit-rule witness (#3939). */
export function classifyOfficialDockerGateResult(
	result: unknown,
	fixture: Pick<LspFixture, "finding">,
	buildxAvailable: boolean,
): { state: "pass" | "skip" | "fail"; detail: string; diags: number };
/** How a fixture's server reports an import the witness creates (#4346). */
export interface CreatedModuleWitness {
	ext: string;
	importerText: (name: string) => string;
	moduleText: string | ((name: string) => string);
	/** The workspace folder for the pair, when not the row file's own. */
	dir?: string;
	reportsMissing: (text: string, name: string) => boolean;
}
/** #6541: a module the agent deletes and the file that uses it. */
export interface DeletedModuleKit {
	module: { file: string; text: string };
	importer: { file: string; text: string };
	/** The row's own file while the module exists, where one must declare it. */
	declaredBy?: string;
	reportsMissing: (text: string) => boolean;
}
/** What configures the server, created after it started (#4521, #4532). */
export interface BornAfterStartConfigWitness extends CreatedModuleWitness {
	/** Directory under the importer's root that holds the module. */
	moduleDir: string;
	/** The server's config file name and its text (puts `moduleDir` on the search path). */
	configFile: string;
	configText: string;
	/** A marker the workspace itself holds, so a subdirectory shares its client. */
	ancestorMarker: string;
	/** A file whose presence makes a subdirectory a project root of its own. */
	rootMarker: string;
}
/** A package installed into a project `.venv` that keeps no lockfile (#4532 gap 3). */
export interface VenvInstallWitness {
	ext: string;
	importerText: (name: string) => string;
	/** The installed package's own module text. */
	packageText: string;
	reportsMissing: (text: string, name: string) => boolean;
	/** The server's config file that points it at the venv, written before the
	 *  first call (a config born after start is the separate gap 12 case). */
	configFile: string;
	configText: string;
	/** `site-packages` path segments under the importer's root. */
	sitePackages: string[];
	/** A file whose presence makes the witness directory a project root. */
	rootMarker: string;
}
/** A module read through a re-export, and the error once it is broken (#6547). */
export interface StoredReplayWitness {
	ext: string;
	importerText: (name: string) => string;
	barrelText: (name: string) => string;
	moduleText: string;
	brokenText: string;
	reportsBroken: (text: string) => boolean;
}
/** The live client roots relative to the workspace's real path (#5974). */
export function clientRootsDetail(
	workspace: string,
	entries: ReadonlyArray<{ root: string }>,
): string[];
/** Call `probe` until it returns true or `deadlineMs` passes (the phases' poll). */
export function pollUntil(
	probe: () => Promise<boolean>,
	options: { deadlineMs: number; intervalMs: number },
): Promise<{ ok: boolean; polls: number; elapsedMs: number }>;
/** The born-after-start phase's deadline and poll interval (#4521). */
export const BORN_AFTER_START_DEADLINE_MS: number;
export const BORN_AFTER_START_POLL_MS: number;
/** Create a module through pi-lens's write path and from outside it once the
 *  server reports the importer's missing import; one row per case, failing
 *  while the importer still reports it at the deadline (#4320/#4346/#4521). */
export function runCreatedModuleWitness(
	fixture: LspFixture | undefined,
	options: {
		workspace: string;
		execute: (...args: never[]) => Promise<unknown>;
		/** Writes the module as the agent's write tool does (#6475). */
		edit: (file: string, content: string) => Promise<unknown>;
		/** Where the importer and module are written; the default is `workspace`. */
		dir?: string;
		/** Poll deadline and interval; the defaults are the BORN_AFTER_START_* constants. */
		deadlineMs?: number;
		intervalMs?: number;
	},
): Promise<SmokeRow[]>;
/** Create the server's config file, and a root marker, once the server
 *  reports the importer's missing import; one row per case (#4521, #4532).
 *  `look` is the out-of-band look pi runs at every `tool_call`; `clientRoots`
 *  is read into each row's detail so a pass also names the live client roots
 *  (#4532 gap 14). */
export function runBornAfterStartConfigWitness(
	fixture: LspFixture | undefined,
	options: {
		workspace: string;
		execute: (...args: never[]) => Promise<unknown>;
		look: (root: string) => Promise<unknown>;
		clientRoots?: () => string[];
		deadlineMs?: number;
		intervalMs?: number;
	},
): Promise<SmokeRow[]>;
/** Install a package into the fixture's lockfile-less `.venv` once the server
 *  reports the importer's missing import; one row, failing while the importer
 *  still reports it at the deadline (#4532 gap 3). */
export function runVenvInstallWitness(
	fixture: LspFixture | undefined,
	options: {
		workspace: string;
		execute: (...args: never[]) => Promise<unknown>;
		/** Poll deadline and interval; the defaults are the BORN_AFTER_START_* constants. */
		deadlineMs?: number;
		intervalMs?: number;
	},
): Promise<SmokeRow[]>;
/** Break a module behind a re-export from outside once its importer's clean
 *  answer is stored; one row per change, failing on a clean answer (#6547). */
export function runStoredReplayWitness(
	fixture: LspFixture,
	options: {
		workspace: string;
		execute: (...args: never[]) => Promise<unknown>;
		deadlineMs?: number;
		intervalMs?: number;
	},
): Promise<SmokeRow[]>;
/** Run the production LSP clean-gate layer, optionally with test seams. */
export function runLspGate(options?: {
	langs?: string[];
	install?: boolean;
	verbose?: boolean;
	deps?: unknown;
}): Promise<number>;
/** #6506: drive two edits, a fix and an ignored file through real opengrep. */
export function runOpengrepEditWitness(options?: {
	install?: boolean;
	deps?: unknown;
}): Promise<number>;
/** #5949: the phase grid's issue snapshot against live state (refresh | check). */
export function runGridIssues(
	mode: string,
	options?: {
		fixtures?: unknown[];
		fetchState?: (issue: number) => string | Promise<string>;
		snapshot?: { issues: Record<string, string> };
		write?: (states: Map<number, "OPEN" | "CLOSED">) => void;
	},
): Promise<number>;
/** Run the nightly live cascade layer (#1712), optionally with test seams. */
export function runLspCascade(options?: {
	langs?: string[];
	install?: boolean;
	verbose?: boolean;
	cascadeStep?: number | null;
	timesOut?: string | null;
	minPass?: number | null;
	deps?: unknown;
}): Promise<number>;
/** The fixtures the nightly `lens_diagnostics mode=full` row drives (#2780). */
export function lensFullPopulation(fixtures?: LspFixture[]): LspFixture[];
/** Classify one real `lens_diagnostics mode=full` LSP-primary-finding result. */
export function classifyLensFullResult(
	result: unknown,
	fixture: Pick<LspFixture, "serverHint" | "finding">,
): { state: "pass" | "fail"; detail: string; diags: number };
/** #6163: fixtures the production-budget layer drives (kit or auxiliary). */
export function productionBudgetPopulation(
	fixtures?: LspFixture[],
): LspFixture[];
/** Production budgets read from the built wait policy + dispatch ceiling. */
export function loadProductionBudgets(): Promise<{
	ceilingMs: number;
	budgetForIdentity: (serverId: string, launchVariant?: string) => number;
	budgetsFor: (fx: LspFixture) => {
		primaryMs: number;
		auxiliaries: Array<{ id: string; budgetMs: number }>;
	};
}>;
/** Run the production-budget layer (#6163), optionally with test seams. */
export function runLspBudgets(options?: {
	langs?: string[];
	install?: boolean;
	verbose?: boolean;
	deps?: unknown;
}): Promise<number>;
/** The late-delivery layer's fixtures: the budget layer's and the dependents. */
export function lateDeliveryPopulation(): (ReturnType<
	typeof productionBudgetPopulation
>[number] & { dirtyText?: string; dependent?: string })[];
/** Run the late-delivery layer (#6475), optionally with test seams. */
export function runLspLateDelivery(options?: {
	langs?: string[];
	install?: boolean;
	verbose?: boolean;
	minPass?: number | null;
	parallel?: number;
	timesOut?: string | null;
	deps?: unknown;
}): Promise<number>;
/** Run the nightly `lens_diagnostics mode=full` row, optionally with test seams. */
export function runLensFull(options?: {
	langs?: string[];
	install?: boolean;
	verbose?: boolean;
	deps?: unknown;
}): Promise<number>;
/** One reported row from a smoke lane, as far as the pass floor is concerned. */
export interface SmokeRow {
	lang?: string;
	runner?: string;
	state:
		| "pass"
		| "fail"
		| "skip"
		| "inline"
		| "known-defect"
		| "setup-failed"
		| "no-diagnostics"
		| "late";
	/** A timed row's whole wait and its budget (#6475). */
	tookMs?: number;
	budgetMs?: number;
	phase?: string;
	/** The harness asked for this row and nothing produced it (#6498). */
	noRow?: boolean;
	detail?: string;
	diags?: number;
}
export function judgeLatency(input: {
	tookMs: number | undefined;
	budgetMs: number | undefined;
}): { state: "pass" | "late" | "fail"; detail?: string };

/** Rows declared absent per runner profile, each with its reason (#6735). */
export const DECLARED_ABSENT_PROFILES: Readonly<
	Record<string, Readonly<Record<string, string>>>
>;

/** Render a smoke lane report and return its failure count. */
export function report(
	rows: SmokeRow[],
	title: string,
	options?: {
		failOnSkipOnly?: boolean;
		failOnSkip?: boolean;
		allowedAbsent?: Readonly<Record<string, string>>;
		summaryFile?: string;
		/** Rows the run was asked for; a missing one is a failure (#6475). */
		expected?: Array<{ lang: string; runner?: string }>;
	},
): number;
/**
 * The message for a run that passed fewer than `minPass` rows, or null when the
 * floor holds. Exported so the floor is testable without a live tool install.
 */
export function passFloorBreach(
	rows: readonly SmokeRow[],
	minPass: number | null | undefined,
): string | null;
/** Fixtures flagged `tier1` — the scheduled parser lane's selection. */
export function tier1Fixtures(): SmokeFixture[];
/** Resolve a smoke row's dispatch cwd inside its copied workspace. */
export function fixtureDispatchCwd(
	fixture: SmokeFixture,
	workspace: string,
): string;
/** Classify one real runner outcome for the tool-layer report. */
export function classify(
	outcome: unknown,
	runners?: ReadonlyArray<{
		runnerId?: string;
		result?: { status?: string; failureKind?: string; diagnostics?: unknown[] };
	}>,
	/** The runner whose answer stands in for this row, when it declares one. */
	coveredBy?: string,
): {
	state: "pass" | "fail" | "skip" | "covered-by-primary";
	detail: string;
	diags: number;
};
/** Remove dead or old scratch workspaces from previous smoke runs. */
export function sweepLeftovers(): number;
/** One TOOLS registry entry, as far as this classification cares. */
export interface SmokeToolDefinition {
	installStrategy?: string;
}
/** The installer's own record of what its last install attempt for a tool did. */
export interface SmokeInstallAttempt {
	outcome: "succeeded" | "failed" | "declined" | "skipped";
	reason?: string;
}
export interface ClassifyInstallOutcomeDeps {
	getInstallAttempt: (toolId: string) => SmokeInstallAttempt | undefined;
	toolsById: ReadonlyMap<string, SmokeToolDefinition>;
	toolchainPresence: Record<string, boolean>;
	/** The pip command ladder to probe, in priority order (installer's own). */
	pipCandidates: readonly string[];
}
/**
 * Everything `classifyInstallOutcome` needs EXCEPT `getInstallAttempt`
 * (#2670): `resolveUnavailabilityRow` takes the attempt-snapshot `Map` as its
 * own positional parameter and derives `getInstallAttempt` from it
 * internally, so a caller has no `getInstallAttempt` key to (mis)assemble.
 */
export type ClassifyOutcomeRestDeps = Omit<
	ClassifyInstallOutcomeDeps,
	"getInstallAttempt"
>;
export interface InstallOutcomeRow {
	row: "fail" | "skip";
	detail: string;
	networkUnreachable: boolean;
}
/**
 * Classify why `toolId` never resolved via `ensureTool`, using the
 * installer's own attempt record (`getInstallAttempt`) — never the
 * `getInstallFailureReason` refusal map alone, which cannot answer whether an
 * install even ran (#2638/#2661). `{row: "fail"}` only for a genuine
 * installer defect: an attempt that actually ran and failed
 * (`outcome === "failed"`), not a transient network condition, on a strategy
 * whose toolchain this runner has (npm always; pip/gem when confirmed
 * present). Every other case is `{row: "skip"}`.
 */
export function classifyInstallOutcome(
	toolId: string,
	deps: ClassifyInstallOutcomeDeps,
): InstallOutcomeRow;
/**
 * Is this pip candidate command actually usable — `pip`/`pip3` via `--version`,
 * a python-family command via `-m pip --version` (#2661 round 2 R2-F2: a bare
 * `python3 --version` succeeds even with no `pip` module installed).
 */
export function pipCandidateUsable(command: string): boolean;
/**
 * The row a fixture's `ensureTool` step should report: the first GENUINE
 * install failure among `toolIds` (`classifyInstallOutcome`), or a "skip"
 * carrying `fallbackSkipDetail` when every unavailable tool in the list is
 * legitimately declined/skipped/toolchain-absent/transient.
 *
 * `attemptSnapshots` is the actual snapshot `Map` `ensureFixtureTools`
 * returned — not folded into `restDeps`, so a caller has no
 * `getInstallAttempt` key of its own to accidentally point at the live
 * module-global instead (#2670, the #2661 r3 verify's residual).
 */
export function resolveUnavailabilityRow(
	toolIds: readonly string[],
	unavailableTools: ReadonlySet<string>,
	attemptSnapshots: ReadonlyMap<string, SmokeInstallAttempt | undefined>,
	restDeps: ClassifyOutcomeRestDeps,
	fallbackSkipDetail: string,
): InstallOutcomeRow;
/**
 * Ensures every tool in `toolIds`, returning which never resolved and a
 * SNAPSHOT of each one's `getInstallAttempt` record taken the instant it was
 * found unavailable — never a live reference read later (#2661 round 2
 * R2-F3). `onEnsured`, when given, fires after each `ensureTool` call.
 */
export function ensureFixtureTools(
	toolIds: readonly string[],
	ensureTool: ((toolId: string) => Promise<string | undefined>) | undefined,
	getInstallAttempt:
		| ((toolId: string) => SmokeInstallAttempt | undefined)
		| undefined,
	onEnsured?: (toolId: string, resolved: string | undefined) => void,
): Promise<{
	unavailableTools: Set<string>;
	attemptSnapshots: Map<string, SmokeInstallAttempt | undefined>;
}>;
export function runInstallRegistrySmoke(options?: {
	verbose?: boolean;
	installerRoot?: string;
	deps?: {
		TOOLS: Array<{ id: string; installStrategy: string }>;
		ensureTool: (toolId: string) => Promise<string | undefined>;
		getInstallAttempt: (toolId: string) => SmokeInstallAttempt | undefined;
		pipCommandCandidates?: () => string[];
	};
}): Promise<{
	lane: string;
	toolCount: number;
	installed: number;
	ok: boolean;
	results: Array<{
		toolId: string;
		installStrategy: string;
		state: string;
		detail: string;
		networkUnreachable: boolean;
	}>;
}>;
export const FIXTURES: SmokeFixture[];
export const LSP_FIXTURES: LspFixture[];
export function isFakeLspFixture(fx: {
	customServer?: { args?: unknown[] };
}): boolean;
/** The real-server fixture population (#6247 S2): `LSP_FIXTURES` minus the
 *  fake LSP test double. Real-server publishers read this selector. */
export function realServerFixtures(): LspFixture[];
/** The `waitMs` the gate/handshake layers pass — a CEILING over each server's
 *  `aggregateWaitMs`, never a floor (#3402). */
export const LANDING_CEILING_MS: number;
export const SERVER_TOTAL_CEILING_MS: number;
export const LSP_DIAGNOSTICS_WAIT_MS: number;
export const FORMAT_FIXTURES: FormatFixture[];
export const TEST_RUNNER_FIXTURES: Array<{ lang: string }>;
export const AUTOFIX_FIXTURES: AutofixFixture[];

/** Run a fixture's `setup` step in its copied workspace (#530); bounded. */
export function runFixtureSetup(
	setup: NonNullable<LspFixture["setup"]>,
	cwd: string,
	verbose: boolean,
): { ok: boolean; detail?: string };
/** Run a fixture's setup and throw its failure detail. */
export function requireFixtureSetup(
	setup: NonNullable<LspFixture["setup"]>,
	cwd: string,
): void;
/** Copy the cached lombok.jar into a fixture workspace, downloading it once. */
export function ensureSmokeLombokJar(
	workspace: string,
	verbose: boolean,
): Promise<string>;
/** One resolution-layer case (#1513): a stub planted in a project-local bin dir. */
export interface ResolutionCase {
	id: string;
	source: string;
	seam: "formatter" | "runner";
	tool: string;
	bin: string;
	/** The same binary spelled as the package manager writes it on Windows. */
	winBin: string;
	file?: string;
	/** A file at the root that makes it the formatter's project root. */
	marker?: string;
}
/** The production modules the resolution layer drives (dist in the nightly). */
export interface ResolutionDeps {
	formatters: Record<
		string,
		{ resolveCommand?(file: string, cwd: string): Promise<unknown> }
	>;
	createVenvFinder: (
		command: string,
		windowsExt?: string,
		versionArgs?: string[],
		allowProjectLocal?: boolean,
		projectBinDirs?: readonly string[],
		projectBinDirWindowsExt?: Readonly<Record<string, string>>,
	) => (cwd: string) => Promise<{ path: string; rung: string }>;
	/** The bin dirs and Windows extensions the production checker passes (#5944). */
	projectBinDirs?: readonly string[];
	projectBinDirWindowsExt?: Readonly<Record<string, string>>;
}
/** The project-local resolution rungs the nightly pins (venv, vendor/bin, node_modules/.bin). */
export const RESOLUTION_CASES: readonly ResolutionCase[];
/** The planted binary's project-relative spelling on this host (#5944). */
export function resolutionBin(c: ResolutionCase, platform?: string): string;
/** Write each case's stub executable (and its nested start dir) under `root`. */
export function plantResolutionFixture(
	root: string,
	cases?: readonly ResolutionCase[],
): void;
/** Evaluate one resolution case into one smoke row. */
export function evaluateResolutionCase(
	deps: ResolutionDeps,
	root: string,
	c: ResolutionCase,
): Promise<Required<SmokeRow>>;
/** Run the nightly resolution layer; returns its failure count. */
export function runResolutionSmoke(options?: {
	verbose?: boolean;
	deps?: ResolutionDeps;
}): Promise<number>;
/**
 * Throws unless the extension log holds the fixture's cwd resolution line for
 * `tool`; `extensionLog` defaults to the dist build's module (#5944).
 */
export function assertCwdResolutionLog(
	fixture: { expectedCwd?: string; expectedReason?: string },
	workspace: string,
	kind: string,
	tool: string,
	extensionLog?: {
		flushExtensionLog(): Promise<void>;
		getExtensionLogPath(): string;
	},
): Promise<void>;
export function runBudgetIssues(
	mode: string,
	options?: {
		baseline?: Record<
			string,
			{ verdict: string | string[]; issue: string; intermittent?: boolean }
		>;
		fetchState?: (issueNumber: number) => Promise<string>;
	},
): Promise<number>;
export function dispatchRow(
	dispatchLintDetailed: unknown,
	fixture: SmokeFixture,
	files: Record<string, string>,
	inspect: (result: never, workspace: string) => unknown,
	options?: { lsp?: boolean },
): Promise<unknown>;

/** Every path under `dir` with a digest of its bytes (a link: its target). */
export function snapshotTree(dir: string): Map<string, string>;

/** Every event of one linter, run on the caller's dispatch and tools. */
export function runLinterEvents(
	linter: string,
	deps: {
		dispatchLintDetailed: (
			file: string,
			cwd: string,
		) => Promise<{ runners: unknown[] }>;
		ledger: {
			resetDegradationLedger(): void;
			getDegradationSummary(): unknown[];
		};
		autofix?: unknown;
		ensureTool?: unknown;
		verbose?: boolean;
		rows: { lang: string; runner: string; state: string; detail: string }[];
		expected: { lang: string; runner: string }[];
		absent?: (
			linter: string,
			hidden: string[],
		) => Promise<{
			seen: unknown;
			trees: { before: [string, string][]; after: [string, string][] };
		}>;
		autofixed?: (...args: unknown[]) => Promise<{
			before: string;
			after: string;
			result: { attemptedTools: string[]; skipReason?: string };
			trees: {
				before: Map<string, string>;
				after: Map<string, string>;
			};
		}>;
	},
): Promise<void>;
