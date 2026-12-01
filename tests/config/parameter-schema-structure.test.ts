import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TOOL_REGISTRY } from "../../clients/tool-config.js";
import { McpHarness } from "../mcp/harness.js";
import { startPiRunner } from "../support/pi-runner.js";

type Tool = {
	name: string;
	parameters?: unknown;
	inputSchema?: unknown;
};

const snapshotPath = path.join(
	process.cwd(),
	"tests/config/parameter-schema-structure.snapshot.json",
);
const trimmedPiNames = [
	"ast_grep_search",
	"lens_diagnostics",
	"lsp_navigation",
];
const trimmedMcpNames = [
	"pilens_ast_grep_search",
	"pilens_diagnostics",
	"pilens_lsp_navigation",
];

function withoutDescriptions(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(withoutDescriptions);
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value)
				.filter(([key]) => key !== "description")
				.map(([key, child]) => [key, withoutDescriptions(child)]),
		);
	}
	return value;
}

/** Keywords whose object value maps NAMES (any word, `type` too) to subschemas. */
const NAME_MAP_KEYWORDS = new Set([
	"properties",
	"patternProperties",
	"$defs",
	"definitions",
	"dependentSchemas",
	"dependencies",
	"dependentRequired",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Every node of a wire schema whose `type` is not one string. Fail closed:
 * only a string `type` or no `type` passes, and every value under every key is
 * walked, unknown keywords and instance data included.
 */
function nonStringTypes(node: unknown, at: string): string[] {
	if (Array.isArray(node))
		return node.flatMap((child, i) => nonStringTypes(child, `${at}/${i}`));
	if (!isRecord(node)) return [];
	const own =
		"type" in node && typeof node.type !== "string"
			? [`${at} type=${JSON.stringify(node.type)}`]
			: [];
	return own.concat(
		Object.entries(node).flatMap(([key, value]) =>
			NAME_MAP_KEYWORDS.has(key) && isRecord(value)
				? Object.entries(value).flatMap(([name, child]) =>
						nonStringTypes(child, `${at}/${key}/${name}`),
					)
				: nonStringTypes(value, `${at}/${key}`),
		),
	);
}

/** The schema as the provider or MCP client receives it. */
function providerHostileNodes(tool: Tool): string[] {
	const schema = tool.inputSchema ?? tool.parameters;
	if (!isRecord(schema)) return [`${tool.name} has no schema object`];
	return nonStringTypes(JSON.parse(JSON.stringify(schema)), tool.name);
}

function selectedSchemas(
	tools: Tool[],
	names: string[],
): Record<string, unknown> {
	return Object.fromEntries(
		names.map((name) => {
			const tool = tools.find((candidate) => candidate.name === name);
			expect(tool, `missing trimmed tool ${name}`).toBeDefined();
			return [name, withoutDescriptions(tool?.inputSchema ?? tool?.parameters)];
		}),
	);
}

describe("trimmed parameter schema structure (#2800 item 13)", () => {
	let piTools: Tool[];
	let mcp: McpHarness;
	let mcpTools: Tool[];

	beforeAll(async () => {
		// The real host's tool definitions, not the registration arguments (#4632).
		const pi = await startPiRunner();
		piTools = pi.getAllRegisteredTools().map((tool) => tool.definition);
		mcp = new McpHarness();
		const listed = await mcp.request(1, "tools/list");
		mcpTools = ((listed.result as { tools: Tool[] }).tools ?? []) as Tool[];
	});

	afterAll(() => mcp?.dispose());

	// Recurrence this prevents: #5873, an array-valued `type` on
	// lsp_navigation's commandArguments made GitHub Copilot's Gemini endpoint
	// answer 400 invalid_request_body to every request.
	it("advertises one string `type`, or none, on every node of every tool", () => {
		// A tool the walk never saw is not a clean tool.
		const registered = (key: "piName" | "mcpName") =>
			TOOL_REGISTRY.flatMap((entry) => entry[key] ?? []).sort();
		expect(piTools.map((tool) => tool.name).sort()).toEqual(
			registered("piName"),
		);
		expect(mcpTools.map((tool) => tool.name).sort()).toEqual(
			registered("mcpName"),
		);
		expect([...piTools, ...mcpTools].flatMap(providerHostileNodes)).toEqual([]);
	});

	it("refuses every non-string `type` wherever it sits (#5873)", () => {
		const list = ["string", "null"];
		const alias = { type: list };
		const indirect = () => alias;
		const spread = { ...indirect() };
		for (const [at, parameters] of [
			["t/properties/a", { properties: { a: alias } }],
			["t/properties/a/items", { properties: { a: { items: indirect() } } }],
			["t/anyOf/0", { anyOf: [spread] }],
			["t/items/0", { items: [{ type: ["string"] }] }],
			["t/additionalProperties", { additionalProperties: { type: {} } }],
			["t/patternProperties/^x", { patternProperties: { "^x": { type: 1 } } }],
			["t/$defs/d", { $defs: { d: { type: null } } }],
			["t/x-unknown/deep", { "x-unknown": { deep: { type: true } } }],
			["t/default", { default: { type: list } }],
			// A name-map keyword holding a non-map is walked as a plain value.
			["t/properties/0", { properties: [alias], patternProperties: null }],
		] as const) {
			expect(
				providerHostileNodes({ name: "t", parameters }),
				JSON.stringify(parameters),
			).toEqual([expect.stringContaining(`${at} type=`)]);
		}
		expect(providerHostileNodes({ name: "t" })).toEqual([
			"t has no schema object",
		]);
		// A property NAMED `type` or `properties` is a name, not a keyword.
		expect(
			providerHostileNodes({
				name: "t",
				parameters: {
					type: "object",
					properties: {
						type: { type: "string" },
						properties: { properties: { type: {} } },
						open: {},
					},
				},
			}),
		).toEqual([]);
	});

	it("preserves every accepted argument shape on pi and MCP surfaces", () => {
		const actual = {
			pi: selectedSchemas(piTools, trimmedPiNames),
			mcp: selectedSchemas(mcpTools, trimmedMcpNames),
		};
		if (process.env.UPDATE_PARAMETER_SCHEMA_SNAPSHOT === "1") {
			fs.writeFileSync(snapshotPath, `${JSON.stringify(actual, null, "\t")}\n`);
		}
		const expected = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
		// Recurrence: byte-only pins can bless a narrowed enum or nested schema after regeneration.
		expect(actual).toEqual(expected);
	});
});
