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

export function createProbeFixture(deps: {
	lsp: {
		supportsLSP(file: string): boolean;
		touchFile(file: string, content: string, options: object): Promise<unknown>;
		getWorkspaceDiagnosticsSupport(file: string): Promise<{ mode?: string }>;
		/**
		 * #5960 r4: the client that serves a file, held by object identity from before
		 * the silence windows to after the control; another or none reads the empty
		 * windows `unknown`. An auxiliary row reads it off `getAuxiliaryClientsForFile`.
		 */
		getWarmClientForFile?(
			file: string,
		): Promise<{ client: object; info: { id: string } } | undefined>;
		getAuxiliaryClientsForFile?(
			file: string,
			enabledIds: ReadonlySet<string>,
			onOutcome?: undefined,
			maxWaitMs?: number,
		): Promise<Array<{ client: object; info: { id: string } }>>;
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
			sink: Array<{ server?: string; path?: string }>,
			serverId: string,
			fixturePath: string,
		): void;
		reset(offset: number): void;
	};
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
) => Promise<void>;

/** #5960: the time the two silence phases add to a server's cap, in ms. */
export const SILENCE_PHASES_MS: number;

/**
 * The trailing-comment prefix for a file's syntax (`#`, `//`, `--`, `;;`), used
 * by the clean-signal probe's diagnostic-neutral edit and by the save-verdict
 * probe's `savedWrite` arm. Both need bytes that differ while the finding set
 * does not, so it is one comment-syntax table, not a sibling per probe.
 */
export function commentFor(file: string): string;

/**
 * The per-server deadline over one fixture's probe (#5960 r4): the probe works
 * on a private copy of `row`, which takes it only when the probe finished inside
 * `ms`. A throw or the deadline writes `unknown` and the reason.
 */
export function probeWithinDeadline(
	probeFixture: (fx: never, dst: string, row: never) => Promise<void>,
	fx: object,
	dst: string,
	row: Record<string, unknown>,
	ms: number,
): Promise<void>;
