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
	lspSectionOfDocument,
	type PiLensConfigResolution,
} from "../config-resolve.js";
import { lspEntryFields } from "../config-schema.js";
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
	/** Parts of a server entry that do nothing, or lost to another spelling. */
	readonly ignored: IgnoredEntrySetting[];
}

/** One setting of a server entry the user wrote and pi-lens does not use. */
export interface IgnoredEntrySetting {
	readonly code: "PILENS_CFG_0004" | "PILENS_CFG_0005";
	/** Pointer of the ignored setting; names fields and ids, never a value. */
	readonly key: string;
	/** The file that wrote it, when it is not the pointer's provenance. */
	readonly file?: string;
	readonly tier?: Provenance["tier"];
	readonly reason: string;
}

export function newLspConfigProblems(): LspConfigProblems {
	return { refusals: [], unvalidated: [], unknownDisabled: [], ignored: [] };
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
 */
function knownDisabledServerIds(
	members: readonly string[],
	declared: Record<string, unknown> | undefined,
	problems: LspConfigProblems | undefined,
): string[] {
	const kept: string[] = [];
	members.forEach((member, index) => {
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

/** One spelling of a launcher: its fields and the pointer they are under. */
interface Spelling {
	readonly fields: Record<string, unknown>;
	readonly pointer: string;
}

/** The leaves of an object written nearer than `floor`. */
function nearerThan(
	resolution: LspResolution,
	{ fields, pointer }: Spelling,
	floor: number,
): Record<string, unknown> {
	const kept: [string, unknown][] = [];
	for (const [key, value] of Object.entries(fields)) {
		const at = `${pointer}/${key}`;
		const object = asRecord(value);
		if (object) {
			const inner = nearerThan(
				resolution,
				{ fields: object, pointer: at },
				floor,
			);
			if (Object.keys(inner).length > 0) kept.push([key, inner]);
		} else if (nearness(resolution, at) > floor) {
			kept.push([key, value]);
		}
	}
	return Object.fromEntries(kept);
}

/**
 * Two spellings of one launcher, merged key by key as `merge()` merges two
 * tiers: objects recursively, else the nearer source. Within one file
 * `serverOverrides` wins.
 */
function mergeSpellings(
	resolution: LspResolution,
	server: Spelling,
	override: Spelling,
): Record<string, unknown> {
	const merged = { ...server.fields, ...override.fields };
	for (const [key, mine] of Object.entries(server.fields)) {
		const at = `${server.pointer}/${key}`;
		const overrideAt = `${override.pointer}/${key}`;
		const left = asRecord(mine);
		const right = asRecord(override.fields[key]);
		if (left && right) {
			merged[key] = mergeSpellings(
				resolution,
				{ fields: left, pointer: at },
				{ fields: right, pointer: overrideAt },
			);
		} else if (Object.hasOwn(override.fields, key)) {
			// One side is not an object. It replaces what farther files wrote,
			// also the leaves under the nearer object.
			const mineWins =
				nearness(resolution, at) > nearness(resolution, overrideAt);
			const value = mineWins ? mine : override.fields[key];
			const object = asRecord(value);
			merged[key] = object
				? nearerThan(
						resolution,
						{ fields: object, pointer: mineWins ? at : overrideAt },
						nearness(resolution, mineWins ? overrideAt : at),
					)
				: value;
		}
	}
	return merged;
}

/**
 * The launcher fields of an `lsp.servers` entry, in the override's form: `args`
 * joins this entry's own `command`, and alone it has none to join.
 */
function launcherFields(
	entry: Record<string, unknown>,
): Record<string, unknown> {
	const { command, args, env, initializationOptions } = entry;
	const launcher =
		command !== undefined && Array.isArray(args)
			? [command, args].flat()
			: command;
	return Object.fromEntries(
		Object.entries({ command: launcher, env, initializationOptions }).filter(
			([, value]) => value !== undefined,
		),
	);
}

/** The fields of a built-in's `lsp.servers` entry that act on it. */
const BUILTIN_ENTRY_FIELDS: ReadonlySet<string> = new Set([
	"enabled",
	"command",
	"args",
	"env",
	"initializationOptions",
]);

/** The fields of a server entry, in either spelling, that do nothing (#2372). */
function reportUnusedSettings(
	section: Record<string, unknown>,
	problems: LspConfigProblems,
): void {
	const note = (key: string, reason: string) =>
		problems.ignored.push({ code: "PILENS_CFG_0004", key, reason });
	const fields = new Set(lspEntryFields("servers"));
	for (const [id, raw] of Object.entries(asRecord(section.servers) ?? {})) {
		const entry = asRecord(raw);
		if (!entry) continue;
		const builtin = getServerById(id) !== undefined;
		const name = `lsp.servers.${id}`;
		const keys = Object.keys(entry);
		for (const key of keys) {
			const at = `${SERVERS_POINTER}/${id}/${key}`;
			if (!fields.has(key))
				note(at, `${name}.${key} is not a recognized setting; ignored`);
			else if (builtin && !BUILTIN_ENTRY_FIELDS.has(key))
				note(at, `${name}.${key} has no effect on a built-in server`);
			else if (builtin && key === "args" && entry.command === undefined)
				note(at, `${name}.args has no effect without ${name}.command`);
		}
		// An entry the schema refused is empty here and has its own record.
		if (!builtin && keys.length > 0 && !Array.isArray(entry.extensions))
			note(
				`${SERVERS_POINTER}/${id}`,
				`${name} is not a built-in server and lists no extensions; no server is started`,
			);
	}
	const overrideFields = new Set(lspEntryFields("serverOverrides"));
	for (const [id, raw] of Object.entries(
		asRecord(section.serverOverrides) ?? {},
	)) {
		const at = `${OVERRIDES_POINTER}/${id}`;
		const name = `lsp.serverOverrides.${id}`;
		if (getServerById(id) === undefined) {
			note(at, `${name} names no built-in server; ignored`);
			continue;
		}
		for (const key of Object.keys(asRecord(raw) ?? {})) {
			if (overrideFields.has(key)) continue;
			note(
				`${at}/${key}`,
				key === "enabled"
					? `${name}.enabled is not supported; use lsp.servers.${id}.enabled`
					: `${name}.${key} is not a recognized setting; ignored`,
			);
		}
	}
}

/** One file's value for one leaf of one server, in one spelling. */
interface Written {
	readonly value: string;
	readonly file: string;
	readonly tier: Provenance["tier"];
	readonly legacy: boolean;
	readonly spelling: "servers" | "serverOverrides";
	readonly id: string;
	readonly field: string;
	readonly rank: number;
}

function leaves(value: unknown, path: string[]): [string, string][] {
	const object = asRecord(value);
	return object
		? Object.entries(object).flatMap(([key, child]) =>
				leaves(child, [...path, key]),
			)
		: [[JSON.stringify(path), JSON.stringify(value)]];
}

/**
 * A setting that lost to the other spelling, or to or from a legacy file
 * (#2372). Precedence is the merge's: the nearer file, and inside one file
 * `serverOverrides`. Project over global in one spelling is ordinary layering
 * and is not reported.
 */
function reportCollisions(
	resolution: LspResolution,
	problems: LspConfigProblems,
): void {
	const written = new Map<string, Written[]>();
	const { documents } = resolution;
	documents.forEach((document, place) => {
		const section = lspSectionOfDocument(document);
		for (const spelling of ["servers", "serverOverrides"] as const) {
			for (const [id, raw] of Object.entries(
				asRecord(section[spelling]) ?? {},
			)) {
				const entry = asRecord(raw);
				const builtin = getServerById(id) !== undefined;
				if (!entry || (!builtin && spelling === "serverOverrides")) continue;
				const fields =
					builtin && spelling === "servers" ? launcherFields(entry) : entry;
				for (const [path, value] of leaves(fields, [])) {
					const at = `${id}\0${path}`;
					const list = written.get(at) ?? [];
					list.push({
						value,
						file: document.file,
						tier: document.tier,
						legacy: document.location.legacy,
						spelling,
						id,
						field: (JSON.parse(path) as string[])[0],
						rank:
							(tierPrecedence(document.tier) * (documents.length + 1) + place) *
								2 +
							(spelling === "serverOverrides" ? 1 : 0),
					});
					written.set(at, list);
				}
			}
		}
	});
	const seen = new Set<string>();
	for (const list of written.values()) {
		const winner = list.reduce((a, b) => (b.rank > a.rank ? b : a));
		for (const loser of list) {
			if (loser === winner || loser.value === winner.value) continue;
			const spelled = loser.spelling !== winner.spelling;
			if (!spelled && !loser.legacy && !winner.legacy) continue;
			const name = `lsp.${loser.spelling}.${loser.id}.${loser.field}`;
			const key = `/lsp/${loser.spelling}/${loser.id}/${loser.field}`;
			if (seen.has(`${loser.file}\0${key}`)) continue;
			seen.add(`${loser.file}\0${key}`);
			problems.ignored.push({
				code: "PILENS_CFG_0005",
				key,
				file: loser.file,
				tier: loser.tier,
				reason: `${name} is overridden by lsp.${winner.spelling}.${winner.id}.${winner.field} in ${winner.file}`,
			});
		}
	}
}

/**
 * Which file and tier turned server `id` off: its `lsp.disabledServers` member
 * or its `enabled: false`, whichever comes from the farther source (the first
 * authority to say no, as `config-core/deny.ts` answers it).
 */
export function serverDenialSource(
	resolution: LspResolution,
	id: string,
): Provenance | undefined {
	const section = lspSectionOf(resolution.value);
	const listed = Array.isArray(section.disabledServers)
		? section.disabledServers.indexOf(id)
		: -1;
	const listAt = `/lsp/disabledServers/${listed}`;
	const flagAt = `${SERVERS_POINTER}/${id}/enabled`;
	const list = listed < 0 ? undefined : provenanceFor(resolution, listAt);
	const entry = asRecord(asRecord(section.servers)?.[id]);
	const flag =
		entry?.enabled === false ? provenanceFor(resolution, flagAt) : undefined;
	if (!list || !flag) return list ?? flag;
	return nearness(resolution, flagAt) < nearness(resolution, listAt)
		? flag
		: list;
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
	const denied: string[] = Array.isArray(section.disabledServers)
		? knownDisabledServerIds(
				section.disabledServers as string[],
				servers,
				problems,
			)
		: [];
	for (const [id, raw] of Object.entries(servers ?? {})) {
		const entry = asRecord(raw);
		if (entry?.enabled === false && !denied.includes(id)) denied.push(id);
		if (!entry || getServerById(id) === undefined) {
			custom[id] = raw;
			continue;
		}
		builtinFields[id] = Object.keys(entry);
		overrides[id] = mergeSpellings(
			resolution,
			{ fields: launcherFields(entry), pointer: `${SERVERS_POINTER}/${id}` },
			{
				fields: asRecord(overrides[id]) ?? {},
				pointer: `${OVERRIDES_POINTER}/${id}`,
			},
		);
	}
	if (problems) {
		reportUnusedSettings(section, problems);
		reportCollisions(resolution, problems);
	}
	if (servers) config.servers = coversValidatedServers(custom, problems);
	if (Object.keys(builtinFields).length > 0) {
		config.builtinServerFields = builtinFields;
	}
	if (writtenOverrides || config.builtinServerFields) {
		config.serverOverrides = overrides as Record<string, ServerInitOverride>;
	}
	if (Array.isArray(section.disabledServers) || denied.length > 0) {
		config.disabledServers = denied;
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
