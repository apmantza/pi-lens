/**
 * THE canonical pi-lens config schema (#2426).
 *
 * A plain JSON-Schema-shaped object, per `config-core/schema.ts`: the same
 * value the validator runs on is the value #2416 publishes as
 * `docs/schema/pi-lens-config-v1.json`, so there is no compiler between the two
 * for drift to hide in.
 *
 * Three deliberate shapes:
 *
 * 1. THE ROOT IS OPEN (`additionalProperties: true`). pi-lens's default is
 *    closed (`docs/public-api-stability.md`), and this is the one place that
 *    default is overridden on purpose. Both loaders already have their OWN,
 *    richer unknown-key diagnostics — the global loader names the typo, and the
 *    project loader distinguishes "typo" from "that is a global-only setting"
 *    (#533/#883). Letting `validate()` drop an unknown root key first would
 *    replace both messages with a generic `PILENS_CFG_0004`, which is strictly
 *    less information for the user. Closing the root belongs to the slice that
 *    moves those diagnostics into the schema, not to this one.
 *
 * 2. THE NAMESPACE LIST IS DERIVED, NEVER RESTATED. Every top-level section
 *    comes from `lens-flag-registry.ts`'s registries; adding a flag or a
 *    section needs no edit here. A hand-copied mirror of a registry is the
 *    defect AGENTS.md's single-source-of-truth rule names, and it is the exact
 *    thing #883 already removed from the two loaders' unknown-key scans.
 *
 * 3. ONLY `lsp` DECLARES A TYPE, and only one level deep. #2416 owns the
 *    `lsp.servers.<id>` shape; this slice RESERVES the namespace and moves the
 *    loader. Everything else stays schema-opaque, which `config-core` walks
 *    open — the node is still depth-bounded, prototype-key-checked and
 *    recorded, but no field's accepted values change in a slice whose
 *    acceptance criterion is that they do not.
 */

import {
	CONFIG_SCHEMA_ANCHOR_KEY,
	CONFIG_SCHEMA_ID,
	STABILITY_TIER_KEY,
	type StabilityTier,
} from "./config-diagnostic-codes.js";
import { LEGACY_ROOT_LSP_KEYS, LSP_NAMESPACE_KEY } from "./config-locations.js";
// From the owning module, not the barrel — same reason as `config-resolve.ts`:
// the barrel's width would drag `process-spec.js` -> `project-trust.js` into
// every config loader's import graph for one type alias.
import {
	type ConfigSchemaNode,
	DENY_KEY,
	type DenyPolicy,
	MERGE_STRATEGY_KEY,
	REFUSE_ENTRY_KEY,
} from "./config-core/schema.js";
import {
	flagConfigSectionKeys,
	GLOBAL_NON_FLAG_CONFIG_SECTIONS,
	LENS_FLAGS,
	PROJECT_FOREIGN_CONFIG_NAMESPACES,
	PROJECT_NON_FLAG_CONFIG_SECTIONS,
} from "./lens-flag-registry.js";
import { LENS_TOOL_NAMES } from "./tool-config.js";

/** The JSON Schema dialect the published artifact declares. */
const CONFIG_SCHEMA_DIALECT = "https://json-schema.org/draft/2020-12/schema";

/**
 * A node the schema says nothing else about. `config-core` treats a node with
 * no `type` as opaque and walks its children OPEN, so an undeclared section
 * keeps exactly the values it kept before this schema existed.
 */
function opaque(tier: StabilityTier): ConfigSchemaNode {
	return { [STABILITY_TIER_KEY]: tier };
}

/**
 * The `lsp` namespace: reserved here, shaped by #2416.
 *
 * `enabled` is the pre-existing `--no-lsp` toggle and keeps living here, which
 * is why `lsp` is a NAMESPACE rather than a new sibling of the toggle: a config
 * key that already means "is the LSP on" and a key that means "which servers"
 * belong under one heading, and splitting them would have been a second name
 * for the same subsystem.
 *
 * The four catalog keys are `experimental` on purpose. They are the canonical
 * home of the four legacy ROOT keys deprecated by this PR, and #2416 replaces
 * the bare-command server form with the trust-gated `ProcessSpec` — promising
 * stability on a shape that is already scheduled to change would be a promise
 * made only to be broken.
 */
/**
 * The JSON type each canonical `lsp.*` key carries. Spelled out rather than
 * inferred from the key's name: this is the ONE piece of validation the slice
 * adds, and it earns its place — pre-#2426 a `disabledServers` that was a
 * STRING reached `new Set(config.disabledServers)` and disabled one server per
 * CHARACTER.
 */
const LSP_KEY_TYPES: Readonly<Record<string, "object" | "array">> = {
	servers: "object",
	serverOverrides: "object",
	disabledServers: "array",
	warmFiles: "array",
};

export { LSP_KEY_TYPES };

/** The fields the schema names on an `lsp.servers` / `lsp.serverOverrides` entry. */
export function lspEntryFields(
	section: "servers" | "serverOverrides",
): readonly string[] {
	const node =
		section === "servers" ? lspServerEntryNode() : lspServerOverrideNode();
	return Object.keys(node.properties as Record<string, unknown>);
}

/**
 * The canonical `lsp.*` keys that carry a DENIAL rather than an ordinary value
 * (#2427).
 *
 * `config-core/deny.ts` has shipped monotonic deny precedence since #2440 and
 * `merge()` has consulted it since — but it only fires for a node the SCHEMA
 * annotates, and no production node did. The consequence was live and
 * measurable: with `~/.pi-lens/config.json` saying
 * `lsp.disabledServers: ["typos"]` and a repository's `.pi-lens.json` saying
 * `lsp.disabledServers: []`, the resolution returned `[]` attributed to the
 * `project` tier and `loadLSPConfig` handed `initLSPConfig` an empty disable
 * set — repository content silently re-enabling a server the operator turned
 * off, which is the exact scenario `deny.ts`'s module doc says it exists to
 * prevent and #2415 AC 3 forbids. One annotation is the whole fix: the union
 * of every tier's members, attributed to the tier that first denied.
 *
 * `enabled` is deliberately NOT annotated here. `boolean-false` pins an
 * operator denial against every higher tier including `cli`, and `env`/`cli`
 * are still unpopulated (`docs/configuration.md`), so annotating it now would
 * decide what `--lsp` means against a global `lsp.enabled: false` in a slice
 * that cannot test the tiers involved. That belongs to the slice that
 * populates them.
 */
const LSP_KEY_DENY: Readonly<Record<string, DenyPolicy>> = {
	disabledServers: "array-union",
};

/** The `x-deny` annotation for a key, or nothing when it carries no denial. */
function denyAnnotation(key: string): { [DENY_KEY]?: DenyPolicy } {
	const policy = LSP_KEY_DENY[key];
	return policy === undefined ? {} : { [DENY_KEY]: policy };
}

/**
 * The two fields that build a server's command line (#2372). A value they do
 * not take refuses the whole entry in that file (`x-refuse-entry`): nothing is
 * launched on part of a command.
 */
function commandNode(): ConfigSchemaNode {
	const tier = { [STABILITY_TIER_KEY]: "experimental" } as const;
	const program = { type: "string", minLength: 1, ...tier };
	return {
		// The string form is accepted for the compatibility window; argv is
		// the canonical form.
		anyOf: [
			program,
			{
				type: "array",
				minItems: 1,
				prefixItems: [program],
				items: { type: "string", ...tier },
				...tier,
			},
		],
		description:
			"a non-empty string, or an array of strings that starts with the program",
		[REFUSE_ENTRY_KEY]: true,
		...tier,
	};
}

/**
 * The `lsp.servers.<id>` entry shape this schema publishes.
 *
 * #2416 reserved the namespace; #3968 adds its first typed FIELD — `covers`,
 * the runner-ownership claim (`clients/lsp/config.ts`'s
 * `CustomServerConfig.covers`). The entry stays OPEN on every other field
 * (`additionalProperties: true` — the loader owns those shapes' diagnostics
 * today), so declaring `covers` narrows nothing a user already relies on.
 * The type is the fail-closed half of the claim's validation: a non-array
 * value or a non-string member is dropped by `config-core`'s `validate()`
 * with a `PILENS_CFG_0005` record AT THE LEAF'S POINTER (file and tier
 * attributed by the resolution), before any loader projects it. The ID
 * semantics (a recognized dispatch runner id) are the loader's check — the
 * schema cannot import the dispatch registry without closing a
 * `no-client-cycles` cycle, so this node deliberately declares type, not
 * enum.
 *
 * `x-merge-strategy: "replace"` is the core's default, spelled to state the
 * intent: the nearest tier that sets `covers` supplies the WHOLE claim (the
 * field belongs to the server entry's definition — no union of two tiers'
 * claims), matching `x-merge-strategy`'s documented vocabulary rather than
 * introducing a strategy kind.
 */
function lspServerEntryNode(): ConfigSchemaNode {
	return {
		type: "object",
		additionalProperties: true,
		[STABILITY_TIER_KEY]: "experimental",
		properties: {
			covers: {
				type: "array",
				items: { type: "string", [STABILITY_TIER_KEY]: "experimental" },
				[MERGE_STRATEGY_KEY]: "replace",
				[STABILITY_TIER_KEY]: "experimental",
			},
			name: { type: "string", [STABILITY_TIER_KEY]: "experimental" },
			// #2372: a project cannot turn on a server a farther tier turned off.
			enabled: {
				type: "boolean",
				[DENY_KEY]: "boolean-false",
				[STABILITY_TIER_KEY]: "experimental",
			},
			role: {
				type: "string",
				enum: ["language", "auxiliary"],
				[STABILITY_TIER_KEY]: "experimental",
			},
			command: commandNode(),
			args: {
				anyOf: [
					{
						type: "array",
						items: { type: "string", [STABILITY_TIER_KEY]: "experimental" },
						[STABILITY_TIER_KEY]: "experimental",
					},
				],
				description: "an array of strings",
				[REFUSE_ENTRY_KEY]: true,
				[STABILITY_TIER_KEY]: "experimental",
			},
			extensions: {
				type: "array",
				items: { type: "string", [STABILITY_TIER_KEY]: "experimental" },
				[STABILITY_TIER_KEY]: "experimental",
			},
			rootMarkers: {
				type: "array",
				items: { type: "string", [STABILITY_TIER_KEY]: "experimental" },
				[STABILITY_TIER_KEY]: "experimental",
			},
			env: {
				type: "object",
				additionalProperties: {
					type: "string",
					[STABILITY_TIER_KEY]: "experimental",
				},
				[STABILITY_TIER_KEY]: "experimental",
			},
			initializationOptions: {
				type: "object",
				additionalProperties: true,
				[STABILITY_TIER_KEY]: "experimental",
			},
		},
	};
}

function lspServerOverrideNode(): ConfigSchemaNode {
	return {
		type: "object",
		additionalProperties: true,
		[STABILITY_TIER_KEY]: "experimental",
		properties: {
			command: commandNode(),
			env: {
				type: "object",
				additionalProperties: {
					type: "string",
					[STABILITY_TIER_KEY]: "experimental",
				},
				[STABILITY_TIER_KEY]: "experimental",
			},
			initializationOptions: {
				type: "object",
				additionalProperties: true,
				[STABILITY_TIER_KEY]: "experimental",
			},
		},
	};
}

function lspNamespace(): ConfigSchemaNode {
	const properties: Record<string, ConfigSchemaNode> = {
		// Reserved but deliberately UNTYPED. `lens-config.ts` already rejects a
		// non-boolean here with `lsp.enabled must be a boolean` — a message that
		// names the key and the expected type — and it is the one every flag in
		// the registry shares. Declaring `type: "boolean"` would make `validate()`
		// drop the value first and replace that message with the core's generic
		// `expected boolean, got string`, which is strictly less useful. The flag
		// sections move into the schema when their diagnostics do, not before.
		enabled: { [STABILITY_TIER_KEY]: "stable" },
	};
	for (const key of LEGACY_ROOT_LSP_KEYS) {
		const declared = LSP_KEY_TYPES[key];
		properties[key] = {
			...(declared ? { type: declared } : {}),
			...(declared === "array"
				? { items: { type: "string", [STABILITY_TIER_KEY]: "experimental" } }
				: {}),
			[STABILITY_TIER_KEY]: "experimental",
			...(declared === "object"
				? key === "servers"
					? // #3968: server entries are TYPED — each carries the covers
						// claim node — while staying open on every other field.
						{ additionalProperties: lspServerEntryNode() }
					: key === "serverOverrides"
						? { additionalProperties: lspServerOverrideNode() }
						: { additionalProperties: true }
				: {}),
			...denyAnnotation(key),
		};
	}
	return {
		type: "object",
		additionalProperties: true,
		[STABILITY_TIER_KEY]: "stable",
		properties,
	};
}

/**
 * The `dispatch` namespace. `disabledRunners` is the one typed key: a DENIAL
 * list, so a nearer tier can add to it but never lift an entry
 * (`array-union`, the same monotonic rule as `lsp.disabledServers`). The
 * members are plain strings here; whether each names a registered dispatch
 * runner is the dispatch loader's check (`clients/dispatch/disabled-runners.ts`),
 * for the reason `lspServerEntryNode` gives — this module cannot import the
 * dispatch registry. Every other key (`runnerTimeoutFloorMs`) stays opaque, so
 * the global loader keeps owning its per-key diagnostics.
 */
function dispatchNamespace(): ConfigSchemaNode {
	return {
		type: "object",
		additionalProperties: true,
		[STABILITY_TIER_KEY]: "stable",
		properties: {
			disabledRunners: {
				type: "array",
				items: { type: "string", [STABILITY_TIER_KEY]: "experimental" },
				[DENY_KEY]: "array-union",
				[STABILITY_TIER_KEY]: "experimental",
			},
		},
	};
}

/**
 * The `languages.<id>` entry (#195). Typed leaves (a wrong type drops at the
 * leaf with `PILENS_CFG_0005`); domains merge field by field, lists
 * `replace`. Ids are each consumer's to validate, as `lspServerEntryNode`
 * explains.
 */
function languageEntryNode(): ConfigSchemaNode {
	const flag = (): ConfigSchemaNode => ({
		type: "boolean",
		[STABILITY_TIER_KEY]: "experimental",
	});
	const id = (): ConfigSchemaNode => ({
		type: "string",
		[STABILITY_TIER_KEY]: "experimental",
	});
	// #5840: whether the domain's tool choice yields to the project's own tool
	// config. Unset, it follows the tier that set the choice.
	const apply = (): ConfigSchemaNode => ({
		type: "string",
		enum: ["always", "unconfigured"],
		[STABILITY_TIER_KEY]: "experimental",
	});
	return {
		type: "object",
		additionalProperties: true,
		[STABILITY_TIER_KEY]: "experimental",
		properties: {
			files: {
				type: "array",
				items: { type: "string", [STABILITY_TIER_KEY]: "experimental" },
				[MERGE_STRATEGY_KEY]: "replace",
				[STABILITY_TIER_KEY]: "experimental",
			},
			lsp: {
				type: "object",
				additionalProperties: true,
				[STABILITY_TIER_KEY]: "experimental",
				properties: {
					// #195: a project cannot re-enable an LSP a farther tier turned off.
					enabled: { ...flag(), [DENY_KEY]: "boolean-false" },
					server: id(),
					apply: apply(),
				},
			},
			lint: {
				type: "object",
				additionalProperties: true,
				[STABILITY_TIER_KEY]: "experimental",
				properties: {
					enabled: flag(),
					// An ordered list: the nearest tier supplies the whole list.
					tools: {
						type: "array",
						items: { type: "string", [STABILITY_TIER_KEY]: "experimental" },
						[MERGE_STRATEGY_KEY]: "replace",
						[STABILITY_TIER_KEY]: "experimental",
					},
					mode: {
						type: "string",
						enum: ["all", "fallback"],
						[STABILITY_TIER_KEY]: "experimental",
					},
					apply: apply(),
				},
			},
			format: {
				type: "object",
				additionalProperties: true,
				[STABILITY_TIER_KEY]: "experimental",
				properties: { enabled: flag(), formatter: id(), apply: apply() },
			},
			autofix: {
				type: "object",
				additionalProperties: true,
				[STABILITY_TIER_KEY]: "experimental",
				properties: {
					enabled: flag(),
					// An ordered list: the nearest tier supplies the whole list.
					tools: {
						type: "array",
						items: { type: "string", [STABILITY_TIER_KEY]: "experimental" },
						[MERGE_STRATEGY_KEY]: "replace",
						[STABILITY_TIER_KEY]: "experimental",
					},
					apply: apply(),
				},
			},
		},
	};
}

/** The shared public rule policy shape (#4226). */
function rulePolicyEntryNode(): ConfigSchemaNode {
	return {
		type: "object",
		additionalProperties: true,
		properties: {
			threshold: { type: "number", [STABILITY_TIER_KEY]: "experimental" },
			// `disable` is a denial: the union of every tier, so a nearer config
			// adds rules and never re-enables one (#5232, #2415 AC3).
			disable: {
				type: "array",
				items: { type: "string", [STABILITY_TIER_KEY]: "experimental" },
				[DENY_KEY]: "array-union",
				[STABILITY_TIER_KEY]: "experimental",
			},
			// `select` is a typed list, so a non-string member is dropped as in
			// `disable` (#5250); a project file notices only a non-array or an
			// all-dropped list. It is not a denial: the nearest tier that sets a
			// key's list replaces it (the #5232 decision).
			select: {
				type: "array",
				items: { type: "string", [STABILITY_TIER_KEY]: "experimental" },
				[STABILITY_TIER_KEY]: "experimental",
			},
			ignorePaths: {
				type: "array",
				items: {
					type: "string",
					minLength: 1,
					[STABILITY_TIER_KEY]: "experimental",
				},
				[MERGE_STRATEGY_KEY]: "append",
				[DENY_KEY]: "array-union",
				[STABILITY_TIER_KEY]: "experimental",
			},
		},
		[STABILITY_TIER_KEY]: "experimental",
	};
}

/**
 * A file-limit leaf shared by `maxProjectFiles` and `reviewGraph.maxFiles`
 * (#6004): a positive finite number, or a plain decimal string such as
 * `"5000"`. Exponents (`"1e3"`), hex (`"0x400"`), booleans, arrays, objects
 * and zero/negative values fail the leaf with `PILENS_CFG_0005`. So does a
 * part longer than 15 digits, which could read as `Infinity` or `0`.
 */
const POSITIVE_DECIMAL_STRING =
	"^(?=[0-9.]*[1-9])[0-9]{1,15}(?:\\.[0-9]{1,15})?$";
function positiveFileLimitNode(tier: StabilityTier): ConfigSchemaNode {
	const leaf = { [STABILITY_TIER_KEY]: tier };
	return {
		anyOf: [
			{ type: "number", exclusiveMinimum: 0, ...leaf },
			{ type: "string", pattern: POSITIVE_DECIMAL_STRING, ...leaf },
		],
		description: "a positive finite number or a plain decimal string",
		...leaf,
	};
}

/** `resolveSeverityFloor` reads a level in any of these spellings. */
const TRIVY_MIN_SEVERITIES: readonly string[] = [
	"LOW",
	"MEDIUM",
	"HIGH",
	"CRITICAL",
].flatMap((level) => [
	level,
	level.toLowerCase(),
	level[0] + level.slice(1).toLowerCase(),
]);

function buildConfigSchema(): ConfigSchemaNode {
	const properties: Record<string, ConfigSchemaNode> = {};

	// Every top-level section pi-lens recognizes today, derived from the
	// registries rather than listed. These have shipped and are documented, so
	// they are `stable`; declaring long-published fields experimental would
	// understate a guarantee users already rely on.
	for (const key of [
		...flagConfigSectionKeys(LENS_FLAGS),
		...GLOBAL_NON_FLAG_CONFIG_SECTIONS,
		...PROJECT_NON_FLAG_CONFIG_SECTIONS,
	]) {
		properties[key] = opaque("stable");
	}
	properties.tools = {
		type: "object",
		additionalProperties: true,
		properties: Object.fromEntries(
			LENS_TOOL_NAMES.map((name) => [
				name,
				{
					type: "object",
					additionalProperties: true,
					properties: {
						enabled: { type: "boolean", [STABILITY_TIER_KEY]: "experimental" },
					},
					[STABILITY_TIER_KEY]: "experimental",
				},
			]),
		),
		[STABILITY_TIER_KEY]: "stable",
	};
	// Rule ids are an open keyed map, but their policy fields are shared config
	// leaves so global and project policy merge field-wise with provenance.
	properties.rules = {
		type: "object",
		additionalProperties: rulePolicyEntryNode(),
		[STABILITY_TIER_KEY]: "experimental",
	};

	// Namespaces owned by another tool that ride in the same file (`trivy`,
	// `helm`). Reserved so they survive validation, `experimental` because their
	// shape belongs to those runners, not to this schema.
	for (const key of PROJECT_FOREIGN_CONFIG_NAMESPACES) {
		properties[key] ??= opaque("experimental");
	}

	for (const key of [
		"fallow",
		"knip",
		"jscpd",
		"madge",
		"gitleaks",
		"govulncheck",
		"deadCode",
		"complexity",
	]) {
		properties[key] = {
			type: "object",
			additionalProperties: true,
			properties: {
				enabled: { type: "boolean", [STABILITY_TIER_KEY]: "experimental" },
			},
			[STABILITY_TIER_KEY]: "stable",
		};
	}
	properties.maxProjectFiles = positiveFileLimitNode("stable");
	properties.reviewGraph = {
		type: "object",
		additionalProperties: true,
		properties: {
			maxFiles: positiveFileLimitNode("experimental"),
		},
		[STABILITY_TIER_KEY]: "stable",
	};
	properties.trivy = {
		type: "object",
		additionalProperties: true,
		properties: {
			enabled: { type: "boolean", [STABILITY_TIER_KEY]: "experimental" },
			minSeverity: {
				type: "string",
				enum: [...TRIVY_MIN_SEVERITIES],
				[STABILITY_TIER_KEY]: "experimental",
			},
		},
		[STABILITY_TIER_KEY]: "stable",
	};
	properties.helm = {
		type: "object",
		additionalProperties: true,
		properties: {
			renderValidation: {
				type: "object",
				additionalProperties: true,
				properties: {
					enabled: { type: "boolean", [STABILITY_TIER_KEY]: "experimental" },
				},
				[STABILITY_TIER_KEY]: "experimental",
			},
		},
		[STABILITY_TIER_KEY]: "stable",
	};
	properties.startup = {
		type: "object",
		additionalProperties: true,
		properties: {
			mode: {
				type: "string",
				enum: ["quick", "full", "minimal"],
				[STABILITY_TIER_KEY]: "experimental",
			},
			scans: {
				type: "object",
				additionalProperties: true,
				properties: {
					enabled: { type: "boolean", [STABILITY_TIER_KEY]: "experimental" },
				},
				[STABILITY_TIER_KEY]: "experimental",
			},
		},
		[STABILITY_TIER_KEY]: "stable",
	};

	// #5871: gitignore lines. Not an append key: the matcher matches through
	// `ignoreScopes` (#5880 r1), which keeps each line's declaring file and
	// anchor, so no consumer needs the merged list; a nearer `!` lifting a
	// farther line is the per-file order `ignoreScopes` preserves, not a union
	// of denials.
	properties.ignore = {
		type: "array",
		items: { type: "string", [STABILITY_TIER_KEY]: "stable" },
		[STABILITY_TIER_KEY]: "stable",
	};

	// #5793: the one typed key is a list of tool names. Not a denial: the list
	// only ever ADMITS a name, so it is not `array-union`, and the consumer
	// reads the global and project documents apart (trust differs per tier).
	// The node is closed, so a typo'd sub-key is dropped with a record.
	properties.opaqueScan = {
		type: "object",
		properties: {
			nonWriterTools: {
				type: "array",
				items: { type: "string", [STABILITY_TIER_KEY]: "experimental" },
				[STABILITY_TIER_KEY]: "experimental",
			},
		},
		[STABILITY_TIER_KEY]: "experimental",
	};

	// The four legacy ROOT LSP keys. Still accepted for their deprecation window
	// (#2418 registry), and `experimental` because they are scheduled for
	// removal — a `stable` tier on a key with a `removeNotBefore` would be two
	// registries contradicting each other.
	//
	// NO deny annotation, unlike round 1 of #2427 (review round 2, F1). Round 1
	// annotated BOTH spellings and got two independent deny unions for one
	// setting, neither seeing the other tiers. Both resolution entry points now
	// normalize a document legacy root LSP keys into the `lsp` namespace before
	// merging, so this node never receives a contribution at all and a policy on
	// it could not fire. The denial is resolved once, at the canonical node,
	// over every tier and every spelling — which is what the second annotation
	// was trying to achieve and structurally could not.
	for (const key of LEGACY_ROOT_LSP_KEYS) {
		properties[key] = opaque("experimental");
	}

	properties[LSP_NAMESPACE_KEY] = lspNamespace();
	properties.dispatch = dispatchNamespace();
	properties.languages = {
		type: "object",
		additionalProperties: languageEntryNode(),
		[STABILITY_TIER_KEY]: "experimental",
	};

	properties[CONFIG_SCHEMA_ANCHOR_KEY] = {
		type: "string",
		description:
			"Identity anchor naming the schema version this config was written against.",
		[STABILITY_TIER_KEY]: "stable",
	};

	return {
		$schema: CONFIG_SCHEMA_DIALECT,
		$id: CONFIG_SCHEMA_ID,
		type: "object",
		// See shape 1 in the module doc: deliberately open, so the loaders keep
		// their own richer unknown-key diagnostics.
		additionalProperties: true,
		properties,
	};
}

/** The canonical schema both canonical files are validated against. */
export const PI_LENS_CONFIG_SCHEMA: ConfigSchemaNode = buildConfigSchema();
