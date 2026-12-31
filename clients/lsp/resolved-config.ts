/**
 * The resolved LSP settings model (#2372, #2416): the `lsp` namespace of the
 * merged pi-lens config, validated where the runtime validates it. Pure: it
 * reads no file, reports nothing and starts no process.
 */
import {
	type Provenance,
	provenanceFor,
	tierPrecedence,
} from "../config-core/provenance.js";
import {
	lspSectionOf,
	type PiLensConfigResolution,
} from "../config-resolve.js";
import {
	isKnownRunnerId,
	runnerIdentityPopulated,
} from "../dispatch/known-runner-ids.js";
import { type LanguageConfig, languageConfigOf } from "../language-config.js";
import { getServerById } from "./server.js";

export interface CustomServerConfig {
	/** Defaults to the server id. */
	name: string;
	/**
	 * `false` turns the server off, from any tier: `resolveLspConfig` puts its id
	 * in {@link ResolvedLspConfig.disabledServers}. `true` starts nothing.
	 */
	enabled?: boolean;
	extensions: string[];
	/**
	 * The launcher: a bare command (default args `["--stdio"]`) or the
	 * canonical argv array the docs show (#5127) — head is the program, the
	 * rest precedes `args`, and no default `--stdio` is appended.
	 */
	command: string | readonly string[];
	args?: string[];
	rootMarkers?: string[];
	env?: Record<string, string>;
	initializationOptions?: Record<string, unknown>;
	/**
	 * Dispatch runner ids this server subsumes (#3968): while this server is
	 * a file's selected primary LSP, the runners it names defer to the warm
	 * lane (`lspPrimaryCoversFile`,
	 * `clients/dispatch/runners/utils/runner-helpers.ts` — the builtin facts
	 * table `clients/lsp/server-covers.ts` is the builtin rows' spelling of
	 * the same fact). Values are runner ids projected from the dispatch
	 * registry's own registrations — a member the registry does not know is
	 * dropped at load with a visible `PILENS_CFG_0005` record and the server
	 * still registers, its LSP lane being independent of the claim. The
	 * ARRAY shape (`array` of `string`) is enforced by the published schema
	 * (`clients/config-schema.ts`), so a value reaching here is `string[]`;
	 * an empty array carries no claim. Across tiers the nearest tier that
	 * sets the field supplies the whole array (the core's default `replace`
	 * strategy) — the field belongs to the server entry's definition, never
	 * a union of two tiers' claims.
	 */
	covers?: string[];
}

/**
 * Per-server initializationOptions overrides for built-in servers.
 * Keys are built-in server IDs (e.g. "rust", "nix", "bash", "python", "go").
 */
export interface ServerInitOverride {
	command?: string | string[];
	env?: Record<string, string>;
	/**
	 * Deep-merged onto the server's built-in initializationOptions defaults.
	 * User values win on key conflicts at every nesting level.
	 */
	initializationOptions?: Record<string, unknown>;
}

export interface ResolvedLspConfig {
	/** Custom servers only: an `lsp.servers` entry whose id is not built in. */
	servers?: Record<string, CustomServerConfig>;
	/**
	 * Launcher overrides for built-in servers, from both spellings:
	 * `lsp.serverOverrides.<id>` and `lsp.servers.<built-in id>`.
	 * Keys are built-in server IDs (e.g. "rust", "nix", "bash", "python").
	 * Each entry's `initializationOptions` is deep-merged onto the server's
	 * built-in defaults so you only need to specify the keys you want to change.
	 */
	serverOverrides?: Record<string, ServerInitOverride>;
	/**
	 * The keys the files wrote under `lsp.servers.<built-in id>`, per id. A value
	 * folded into `serverOverrides` has its provenance at the `servers` pointer,
	 * so the trust gate asks about these keys there.
	 */
	builtinServerFields?: Record<string, readonly string[]>;
	/**
	 * Denied server ids: `lsp.disabledServers`, then every server with
	 * `enabled: false`. A listed id that names neither a built-in server nor a
	 * server declared under `lsp.servers` is dropped at load, with a
	 * `PILENS_CFG_0005` notice (#5141).
	 */
	disabledServers?: string[];
	/** Files to open at session start to seed lazy LSP indexing (e.g., clangd). */
	warmFiles?: string[];
	/** Non-enumerable source map attached by loadLSPConfig. */
	readonly __provenance?: ReadonlyMap<string, Provenance>;
	/**
	 * Non-enumerable `languages` projection (#195) attached by `resolveLspConfig`,
	 * from the SAME value as the rest of this config. Not validated against the
	 * registry yet: `compileLspRegistry` keeps only a usable `lsp.server`.
	 */
	readonly __languages?: LanguageConfig;
}

/**
 * One custom server's `covers` claim refused in whole or part at load.
 *
 * A refusal is per SERVER ENTRY (not per member): the record names the
 * claim's pointer and carries the counts, so a misspelled runner id is
 * visible (`PILENS_CFG_0005`) while the server itself still registers.
 */
export interface CoversClaimRefusal {
	/** The server id whose covers claim was refused in whole or part. */
	readonly serverId: string;
	/** How many members the resolved claim carried. */
	readonly declaredCount: number;
	/** How many members survived (runner ids the registry knows). */
	readonly keptCount: number;
}

/** A covers claim accepted WITHOUT validation — no runner registry yet. */
export interface CoversClaimUnvalidated {
	readonly serverId: string;
}

/**
 * The covers-validation side channel of {@link resolveLspConfig}.
 *
 * The projection must stay the ONE place a resolved value becomes an
 * `ResolvedLspConfig` (#2427), and the records it generates need the resolution's
 * provenance (which file, which tier), which the projection itself does not
 * carry. So the projection VALIDATES (drops what must not reach the gates)
 * and reports INTO this collector; `loadLSPConfig` — the one funnel, which
 * has the resolution — turns the entries into records (`coversClaimRecords`)
 * and the bounded ledger row (`recordCoversUnvalidated`). A caller that
 * passes no collector gets the same validated projection silently.
 */
export interface LspConfigProblems {
	readonly refusals: CoversClaimRefusal[];
	readonly unvalidated: CoversClaimUnvalidated[];
	/**
	 * `lsp.disabledServers` members that name no server, in resolved order
	 * (#5141). `index` is the member's position in the resolved array, where
	 * its provenance pointer lives.
	 */
	readonly unknownDisabled: { readonly id: string; readonly index: number }[];
}

export function newLspConfigProblems(): LspConfigProblems {
	return { refusals: [], unvalidated: [], unknownDisabled: [] };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/**
 * The custom servers of the resolved `lsp.servers` object, each entry's covers claim
 * validated against the dispatch registry's runner ids (#3968).
 *
 * Fail-closed on IDENTITY, never on registration: an unknown runner member
 * is dropped from the claim (wholly when nothing survives, so the field is
 * gone rather than an empty claim) and the server keeps every other field —
 * its LSP lane is independent of what it claims to subsume. When no runner
 * registry has populated the process yet (the first session's load races
 * the fire-and-forget dispatch warm-up), the claim is accepted UNVALIDATED
 * and the skip is reported into the collector — dropped there, it would be
 * silent nondeterminism; `known-runner-ids.ts` names why that arm fails
 * open rather than closed.
 */
function coversValidatedServers(
	servers: Record<string, unknown>,
	problems: LspConfigProblems | undefined,
): Record<string, CustomServerConfig> {
	const out: Record<string, CustomServerConfig> = {};
	for (const [id, raw] of Object.entries(servers)) {
		const written = raw as CustomServerConfig;
		const entry = { ...written, name: written.name || id };
		// An empty (or absent) array carries no claim — nothing to validate,
		// nothing to record; the configured no-claim entry rides through so
		// `effective_config` still shows the server as configured.
		if (!entry.covers?.length) {
			out[id] = entry;
			continue;
		}
		if (!runnerIdentityPopulated()) {
			problems?.unvalidated.push({ serverId: id });
			out[id] = entry;
			continue;
		}
		const kept: string[] = [];
		for (const member of entry.covers) {
			if (isKnownRunnerId(member)) kept.push(member);
		}
		if (kept.length === entry.covers.length) {
			out[id] = entry;
			continue;
		}
		problems?.refusals.push({
			serverId: id,
			declaredCount: entry.covers.length,
			keptCount: kept.length,
		});
		const { covers: _dropped, ...rest } = entry;
		out[id] = kept.length > 0 ? { ...rest, covers: kept } : rest;
	}
	return out;
}

/**
 * The deny list a loaded config carries: each member that names a built-in
 * server or a server declared under `lsp.servers` (#5141). A member that names
 * neither is dropped, because it matches no server and would otherwise read as
 * a server the operator turned off, and it goes into the collector for the
 * funnel to report. The resolver's deny union already folds duplicate members
 * (`resolveArrayDeny`), so each unknown id reaches here once.
 *
 * A non-string member is kept as it always was. The schema does not type the
 * items of `lsp.disabledServers` (`LSP_KEY_TYPES` is `array`), and such a member
 * matches no server either way.
 */
function knownDisabledServerIds(
	members: readonly unknown[],
	declared: Record<string, unknown> | undefined,
	problems: LspConfigProblems | undefined,
): unknown[] {
	const kept: unknown[] = [];
	members.forEach((member, index) => {
		if (typeof member !== "string") {
			kept.push(member);
			return;
		}
		if (
			getServerById(member) !== undefined ||
			(declared !== undefined && Object.hasOwn(declared, member))
		) {
			kept.push(member);
			return;
		}
		problems?.unknownDisabled.push({ id: member, index });
	});
	return kept;
}

/** The merged settings a reader needs: the value and where each leaf is from. */
type LspResolution = Pick<
	PiLensConfigResolution,
	"value" | "provenance" | "documents"
>;

const SERVERS_POINTER = "/lsp/servers";
const OVERRIDES_POINTER = "/lsp/serverOverrides";

/** How near the source of `pointer` is: its tier, then its file's place. */
function nearness(resolution: LspResolution, pointer: string): number {
	const { documents, provenance } = resolution;
	let nearest = -1;
	for (const [key, { tier, file }] of provenance) {
		if (key !== pointer && !key.startsWith(`${pointer}/`)) continue;
		const place = documents.findIndex((document) => document.file === file);
		nearest = Math.max(
			nearest,
			tierPrecedence(tier) * (documents.length + 1) + place + 1,
		);
	}
	return nearest;
}

/**
 * One launcher field in both spellings, merged as `merge()` would merge one
 * node: objects key by key, else the nearer source. Within one file
 * `serverOverrides` wins.
 */
function mergeSpellings(
	resolution: LspResolution,
	server: { value: unknown; pointer: string },
	override: { value: unknown; pointer: string },
): unknown {
	if (server.value === undefined) return override.value;
	if (override.value === undefined) return server.value;
	const left = asRecord(server.value);
	const right = asRecord(override.value);
	if (left && right) {
		return Object.fromEntries(
			Object.keys({ ...left, ...right }).map((key) => [
				key,
				mergeSpellings(
					resolution,
					{ value: left[key], pointer: `${server.pointer}/${key}` },
					{ value: right[key], pointer: `${override.pointer}/${key}` },
				),
			]),
		);
	}
	return nearness(resolution, server.pointer) >
		nearness(resolution, override.pointer)
		? server.value
		: override.value;
}

/**
 * The launcher an `lsp.servers` entry describes, in the override's one-field
 * form. `args` joins this entry's own `command`; alone it has none to join.
 */
function launcherOf({ command, args }: Record<string, unknown>): unknown {
	if (!Array.isArray(args)) return command;
	if (typeof command === "string") return [command, ...args];
	return Array.isArray(command) ? [...command, ...args] : command;
}

/** `lsp.servers.<built-in id>` folded onto that id's `serverOverrides` entry. */
function foldBuiltinEntry(
	resolution: LspResolution,
	id: string,
	entry: Record<string, unknown>,
	override: Record<string, unknown> | undefined,
): Record<string, unknown> {
	const folded = { ...override };
	for (const field of ["command", "env", "initializationOptions"]) {
		const value = mergeSpellings(
			resolution,
			{
				value: field === "command" ? launcherOf(entry) : entry[field],
				pointer: `${SERVERS_POINTER}/${id}/${field}`,
			},
			{
				value: override?.[field],
				pointer: `${OVERRIDES_POINTER}/${id}/${field}`,
			},
		);
		if (value !== undefined) folded[field] = value;
	}
	return folded;
}

/**
 * Which file and tier turned server `id` off: its `lsp.disabledServers` member
 * or its `enabled: false`, whichever comes from the farther tier (the first
 * authority to say no, as `config-core/deny.ts` answers it).
 */
export function serverDenialSource(
	resolution: Pick<LspResolution, "value" | "provenance">,
	id: string,
): Provenance | undefined {
	const section = lspSectionOf(resolution.value);
	const listed = Array.isArray(section.disabledServers)
		? section.disabledServers.indexOf(id)
		: -1;
	const list =
		listed < 0
			? undefined
			: provenanceFor(resolution, `/lsp/disabledServers/${listed}`);
	const entry = asRecord(asRecord(section.servers)?.[id]);
	const flag =
		entry?.enabled === false
			? provenanceFor(resolution, `${SERVERS_POINTER}/${id}/enabled`)
			: undefined;
	if (!list || !flag) return list ?? flag;
	return tierPrecedence(flag.tier) < tierPrecedence(list.tier) ? flag : list;
}

/**
 * THE one reader of the merged `lsp` settings (#2372): the loader, the
 * registry compiler's global fallback and `effectiveConfig` all call it, so a
 * derived config and a session-registered one cannot disagree about what a
 * document means.
 *
 * It takes the resolution `resolvePiLensConfig` produced and never merges,
 * discovers or re-reads a file, so provenance is the resolution's own. It
 * decides no trust: `compileLspRegistry` (`config.ts`) gates each field by that
 * provenance, so server entries keep every key the files wrote.
 */
export function resolveLspConfig(
	resolution: LspResolution,
	problems?: LspConfigProblems,
): ResolvedLspConfig {
	const { value, provenance } = resolution;
	const section = lspSectionOf(value);
	const config: ResolvedLspConfig = {};
	const servers = asRecord(section.servers);
	const custom: Record<string, unknown> = {};
	const builtinFields: Record<string, readonly string[]> = {};
	const writtenOverrides = asRecord(section.serverOverrides);
	const overrides = { ...writtenOverrides };
	const denied: unknown[] = Array.isArray(section.disabledServers)
		? knownDisabledServerIds(section.disabledServers, servers, problems)
		: [];
	for (const [id, raw] of Object.entries(servers ?? {})) {
		const entry = asRecord(raw);
		if (entry?.enabled === false && !denied.includes(id)) denied.push(id);
		if (!entry || getServerById(id) === undefined) {
			custom[id] = raw;
			continue;
		}
		builtinFields[id] = Object.keys(entry);
		overrides[id] = foldBuiltinEntry(
			resolution,
			id,
			entry,
			asRecord(overrides[id]),
		);
	}
	if (servers) config.servers = coversValidatedServers(custom, problems);
	if (Object.keys(builtinFields).length > 0) {
		config.builtinServerFields = builtinFields;
	}
	if (writtenOverrides || config.builtinServerFields) {
		config.serverOverrides = overrides as Record<string, ServerInitOverride>;
	}
	if (Array.isArray(section.disabledServers) || denied.length > 0) {
		config.disabledServers = denied as string[];
	}
	if (Array.isArray(section.warmFiles)) {
		config.warmFiles = section.warmFiles as string[];
	}
	Object.defineProperty(config, "__provenance", {
		value: provenance,
		enumerable: false,
	});
	// The `languages` namespace (#195) rides the same projection, so the
	// session registry and the `effective_config` query read it from one
	// definition. Its records are the loader's to report (`loadLSPConfig`),
	// not this pure projection's. The documents rank overlapping `files`
	// entries nearest first, as the lint and format reads do (#5838 r4 F1).
	const languages = languageConfigOf({
		value,
		provenance,
		records: [],
		documents: resolution.documents,
		inspectedConfigSources: [],
	}).config;
	if (languages) {
		Object.defineProperty(config, "__languages", {
			value: languages,
			enumerable: false,
		});
	}
	return config;
}
