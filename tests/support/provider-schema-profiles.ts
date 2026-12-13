/**
 * Provider profiles for tool schemas (#5951).
 *
 * A model provider validates the tool declarations it is sent, and each one
 * rejects a different subset of JSON Schema. Three reports in one month each
 * named one more construct a provider refused, and each fix added one case to
 * one walker: #5480 (Bedrock Anthropic strict: `maxItems`), #5506 (OpenAI
 * Responses strict: an untyped `items`) and #5873 (GitHub Copilot Gemini: an
 * array-valued `type`). A peer's behaviour is a fact about the peer, so the
 * list here is an allowlist of known-good forms, never of known-bad ones: an
 * unlisted keyword, an unrecognised value shape and an unresolvable node are
 * all hits (AGENTS.md shape 69).
 *
 * Every admitted keyword carries the evidence a peer accepted it, and every
 * refused keyword carries the report that a peer rejected it, so adding a form
 * is a visible, reasoned diff to this table and not a quiet edit to a test.
 *
 * The check reads the JSON the host holds (a registered definition, or an MCP
 * `tools/list` answer, after pi-ai's real strict conversion where the profile
 * says so). It never reads source: an aliased, spread or factory-built schema
 * is the same JSON by the time it is here.
 */

export interface ProviderProfile {
	readonly id: string;
	/** Which providers receive a schema under this profile, and when. */
	readonly peers: string;
	/** Admitted keyword -> the evidence a peer accepted it. */
	readonly keywords: Readonly<Record<string, string>>;
	/** Refused keyword -> the report that a peer rejected it (cited in the hit). */
	readonly refused: Readonly<Record<string, string>>;
	/** Largest `minItems` admitted. */
	readonly minItemsMax: number;
	/** A node with no `type`, `anyOf` or `enum` is admitted (`items: {}`). */
	readonly untypedNodes: boolean;
	/**
	 * The strict-conversion shape: an object is closed (`additionalProperties:
	 * false`), an array names its `items`, and an `enum` never sits in a union.
	 */
	readonly strictShape: boolean;
}

/**
 * Every tool, both surfaces, as advertised: the pi definition's `parameters`
 * and the MCP `tools/list` `inputSchema`. This is what a non-strict provider
 * (GitHub Copilot's Gemini and OpenAI-compatible chat endpoints, Bedrock
 * non-strict, Anthropic) and every MCP client receive.
 */
export const PORTABLE_WIRE: ProviderProfile = {
	id: "portable-wire",
	peers:
		"every tool on the pi and MCP surfaces as advertised: GitHub Copilot Gemini, OpenAI-compatible completions, Bedrock and Anthropic non-strict, MCP clients",
	keywords: {
		type: "one string per node; an array-valued type is refused (#5873)",
		properties: "every object schema; shipped on every advertised tool",
		required: "every object schema with required fields",
		description: "documentation text; shipped on every tool",
		items:
			"one schema per array; #5873's Copilot Gemini table accepts `items: {}` and `items: {type: string}`",
		anyOf:
			"#5873's Copilot Gemini table accepts `anyOf` of a boolean and a string enum",
		enum: "string enums under a typed node; #5873's table accepts one inside `anyOf`",
		minItems:
			"shipped on pi_lens_activate_tools since 2026-10-14 with no peer report",
		maxItems:
			"#5873's table accepts `{type: array, items: {type: string}, maxItems: 100}`; refused only under Bedrock strict (#5480)",
	},
	refused: {},
	minItemsMax: Number.POSITIVE_INFINITY,
	untypedNodes: true,
	strictShape: false,
};

/**
 * A tool that carries `constrainedSampling`, after pi-ai's real strict
 * conversion (`getJsonSchemaToolParameters`): the schema OpenAI Responses and
 * Bedrock Anthropic receive in strict mode.
 */
export const STRICT_CONVERTED: ProviderProfile = {
	id: "strict-converted",
	peers:
		"every pi tool that carries constrainedSampling, after pi-ai's strict conversion: OpenAI Responses strict, Bedrock Anthropic strict",
	keywords: {
		type: "one string per node",
		anyOf:
			"pi-ai turns an optional property into `anyOf: [schema, null]`; shipped on lens_diagnostic_mark",
		enum: "a required string enum; shipped on lens_diagnostic_mark and pi_lens_activate_tools",
		properties: "every object schema",
		required: "pi-ai lists every property",
		items: "a typed `items` (#5506: an untyped one was refused)",
		additionalProperties:
			"`false` only; pi-ai closes every object, and a schema or `true` is refused",
		description: "documentation text; accepted by every strict provider",
		minItems:
			"`1` on pi_lens_activate_tools, strict since 4.4.11; the #5480 reporter confirmed 4.4.12 resolved",
	},
	refused: {
		maxItems:
			"#5480: Bedrock Anthropic strict rejects `For 'array' type, property 'maxItems' is not supported`",
	},
	minItemsMax: 1,
	untypedNodes: false,
	strictShape: true,
};

const JSON_TYPES: ReadonlySet<unknown> = new Set([
	"object",
	"array",
	"string",
	"number",
	"integer",
	"boolean",
	"null",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isNonNegativeInteger = (value: unknown): value is number =>
	typeof value === "number" && Number.isInteger(value) && value >= 0;

/** One hit per unrecognised form in `schema`, under `at`; empty means admitted. */
export function profileProblems(
	profile: ProviderProfile,
	schema: unknown,
	at: string,
): string[] {
	return nodeProblems(profile, schema, at, false);
}

function nodeProblems(
	profile: ProviderProfile,
	node: unknown,
	at: string,
	inUnion: boolean,
): string[] {
	if (!isRecord(node)) return [`${at}: schema node is not an object`];
	const here = `${at} [${profile.id}]`;
	const union = inUnion || "anyOf" in node;
	const out: string[] = [];
	for (const [key, value] of Object.entries(node)) {
		if (!Object.hasOwn(profile.keywords, key)) {
			const why = Object.hasOwn(profile.refused, key)
				? ` — ${profile.refused[key]}`
				: "";
			out.push(`${here}: keyword "${key}" is not admitted${why}`);
			continue;
		}
		out.push(...keywordProblems(profile, key, value, at, here, union));
	}
	if (
		!profile.untypedNodes &&
		!("type" in node || "anyOf" in node || "enum" in node)
	) {
		out.push(
			`${here}: untyped node (#5506: OpenAI Responses strict refuses a schema with no type)`,
		);
	}
	if (profile.strictShape) {
		if (node.type === "object" && node.additionalProperties !== false)
			out.push(`${here}: object is not closed (additionalProperties: false)`);
		if (node.type === "array" && !("items" in node))
			out.push(`${here}: array names no items`);
		if (union && "enum" in node)
			out.push(
				`${here}: enum inside a union (#5471: beam-free refuses it after strict conversion)`,
			);
	}
	return out;
}

function keywordProblems(
	profile: ProviderProfile,
	key: string,
	value: unknown,
	at: string,
	here: string,
	union: boolean,
): string[] {
	const bad = (what: string) => [`${here}: ${key} ${what}`];
	switch (key) {
		case "type":
			return JSON_TYPES.has(value)
				? []
				: [
						`${at} type=${JSON.stringify(value)} [${profile.id}]${Array.isArray(value) ? " (#5873: Copilot Gemini refuses an array-valued type)" : ""}`,
					];
		case "properties":
			return isRecord(value)
				? Object.entries(value).flatMap(([name, child]) =>
						nodeProblems(profile, child, `${at}/properties/${name}`, union),
					)
				: bad("is not a name map");
		case "items":
			return isRecord(value)
				? nodeProblems(profile, value, `${at}/items`, union)
				: bad("is not one schema");
		case "anyOf":
			return Array.isArray(value) && value.length > 0
				? value.flatMap((child, index) =>
						nodeProblems(profile, child, `${at}/anyOf/${index}`, true),
					)
				: bad("is not a non-empty array");
		case "additionalProperties":
			return value === false ? [] : bad("must be false");
		case "enum":
			return Array.isArray(value) && value.length > 0
				? []
				: bad("is not a non-empty array");
		case "required":
			return Array.isArray(value) && value.every((v) => typeof v === "string")
				? []
				: bad("is not a string array");
		case "description":
			return typeof value === "string" ? [] : bad("is not a string");
		case "minItems":
			return isNonNegativeInteger(value) && value <= profile.minItemsMax
				? []
				: bad(`is not an integer from 0 to ${profile.minItemsMax}`);
		case "maxItems":
			return isNonNegativeInteger(value) ? [] : bad("is not an integer");
		default:
			// A keyword the profile admits but this switch cannot read is a hit:
			// the table and the reader must move together.
			return bad("is admitted by the profile but has no reader");
	}
}
