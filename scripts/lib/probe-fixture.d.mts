// Type declarations for probe-fixture.mjs (untyped .mjs imported from .ts tests).

export interface ProbeRow {
	lang: string;
	server?: string;
	serverId?: string;
	behavior: string;
	tier: number;
	tierLabel: string;
	mode: string;
	detail: string;
	firstPublish: string;
	cleanFixture: boolean;
	/** #5348: the measured server is an auxiliary, set by the probe. */
	auxiliary?: boolean;
	/** #5960: did fixing the file publish the empty set (`yes`), nothing (`no`), or could the probe not tell (`unknown`)? */
	withdrawal?: string;
	/** #5960: did a never-opened clean document publish (`publishes`), stay silent (`silent`), or could the probe not tell (`unknown`)? */
	openClean?: string;
}

/**
 * #5960 r5: what `probeWithinDeadline` hands a probe. `signal` aborts at the
 * deadline; `commit()` says the row's base readings are complete.
 */
export interface ProbeRun {
	signal: AbortSignal;
	commit(): void;
}

export function createProbeFixture(deps: {
	lsp: {
		supportsLSP(file: string): boolean;
		touchFile(file: string, content: string, options: object): Promise<unknown>;
		getWorkspaceDiagnosticsSupport(file: string): Promise<{ mode?: string }>;
		/**
		 * #5960 r4: the client that serves a file, held by object identity from before
		 * the silence windows to after the control; another or none reads the empty
		 * windows `unknown`.
		 */
		getWarmClientForFile?(
			file: string,
		): Promise<{ client: object; info: { id: string } } | undefined>;
		/** Read only for a fixture that sets `expectLaunchVariant` (#5348). */
		getCapabilitySnapshots?(
			file: string,
		): Promise<ReadonlyArray<{ launchVariant?: string }>>;
	};
	repoRoot: string;
	install: boolean;
	ensureTool?: (tool: string) => Promise<unknown>;
	initLSPConfig: unknown;
	getServersForFileWithConfig(
		file: string,
	): ReadonlyArray<{ id: string; role?: string }>;
	bootstrapFixtureWorkspace(
		fx: unknown,
		options: { initLSPConfig: unknown; repoRoot: string; workspace: string },
	): Promise<{ absFile: string }>;
	/** #4514: `refused: <reason>` when trust kept the server from launching. */
	trustRefusal?: () => Promise<string | undefined>;
	drainPublishTrace: {
		(
			sink: Array<{ server?: string; path?: string; document?: string }>,
			serverId: string,
			fixturePath: string | string[],
		): boolean | void;
		reset(offset: number): void;
	};
	/**
	 * #5960 r7: the logger's own flush, awaited before a silence window reads the
	 * sink, so a publish still queued in the logger is on disk first.
	 */
	flushPublishTrace(): Promise<void>;
	pubLogSize(): number;
	sleep(ms: number): Promise<void>;
	/** #5960 r3 F9: wall time in ms; a window lasts its full length from its start. */
	clock?(): number;
}): (
	fx: {
		lang: string;
		file: string;
		serverHint?: string;
		clean?: boolean;
		tools?: string[];
		auxiliaryServerIds?: readonly string[];
		/** #5348: the launch the fixture's `setup` produces; a row from another launch reads `unknown`. */
		expectLaunchVariant?: string;
		/** #5960: `cleanText` is the fixed text the withdrawal and open-clean phases write. */
		kit?: { cleanText?: string };
	},
	dst: string,
	row: ProbeRow,
	run?: ProbeRun,
) => Promise<void>;

/** #5960: the time the two silence phases add to a server's cap, in ms. */
export const SILENCE_PHASES_MS: number;

/**
 * #5960 r7 / #6083 r2: why a silence window's touch result cannot count as
 * silence, or `undefined` when it can. Exported for the unit pin in
 * `tests/scripts/clean-signal.test.ts`.
 */
export function unmeasuredTouch(
	touched: unknown,
	serverId: string,
): string | undefined;

/**
 * The trailing-comment prefix for a file's syntax (`#`, `//`, `--`, `;;`), used
 * by the clean-signal probe's diagnostic-neutral edit and by the save-verdict
 * probe's `savedWrite` arm. Both need bytes that differ while the finding set
 * does not, so it is one comment-syntax table, not a sibling per probe.
 */
export function commentFor(file: string): string;

/**
 * The per-server deadline over one fixture's probe (#5960 r4, r5): the probe
 * works on a private copy of `row`, which takes it only when the probe finished
 * inside `ms`. At the deadline the probe's signal aborts and it starts no more
 * touches, drains or writes. After `run.commit()` a deadline keeps the base
 * readings and writes `unknown` on the two silence columns; before it, on the
 * whole row.
 */
export function probeWithinDeadline<Fx, Row extends object>(
	probeFixture: (fx: Fx, dst: string, row: Row, run: ProbeRun) => Promise<void>,
	fx: Fx,
	dst: string,
	row: Row,
	ms: number,
): Promise<void>;
