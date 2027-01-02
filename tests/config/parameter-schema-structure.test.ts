import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TOOL_REGISTRY } from "../../clients/tool-config.js";
import { McpHarness } from "../mcp/harness.js";
import { hostPiAi } from "../support/host-pi-ai.js";
import { startPiRunner } from "../support/pi-runner.js";
import {
	PORTABLE_WIRE,
	type ProviderProfile,
	profileProblems,
	STRICT_CONVERTED,
} from "../support/provider-schema-profiles.js";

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

/** The pi-ai surface the strict profile drives; pi-ai's own `Tool` is a host type. */
type SamplingTool = { name: string; parameters: unknown };
type ConstrainedSamplingModule = {
	getJsonSchemaToolParameters(
		tool: SamplingTool,
		strict: boolean | undefined,
	): unknown;
	resolveJsonSchemaStrictSampling(
		tool: SamplingTool,
		supportsStrictMode: boolean,
	): boolean | undefined;
};

/** One profile's hits over one tool's schema, read as the provider receives it. */
function toolProblems(profile: ProviderProfile, tool: Tool): string[] {
	const schema = tool.inputSchema ?? tool.parameters;
	if (typeof schema !== "object" || schema === null || Array.isArray(schema))
		return [tool.name + " has no schema object"];
	return profileProblems(
		profile,
		JSON.parse(JSON.stringify(schema)),
		tool.name,
	);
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
	let sampling: ConstrainedSamplingModule;

	beforeAll(async () => {
		sampling = await hostPiAi("api", "constrained-sampling.js");
		// The real host's tool definitions, not the registration arguments (#4632).
		const pi = await startPiRunner();
		piTools = pi.getAllRegisteredTools().map((tool) => tool.definition);
		// The developer tools are off by default (#4835).
		mcp = new McpHarness({ developerTools: true });
		const listed = await mcp.request(1, "tools/list");
		mcpTools = ((listed.result as { tools: Tool[] }).tools ?? []) as Tool[];
	});

	afterAll(() => mcp?.dispose());

	// Recurrences this prevents: #5480 (Bedrock Anthropic strict refused a
	// `maxItems` on a strict-carrying tool), #5506 (OpenAI Responses strict
	// refused an untyped `items`) and #5873 (GitHub Copilot Gemini answered 400
	// invalid_request_body to every request for an array-valued `type`). Each
	// was fixed by adding one construct to one walker; the profiles are an
	// allowlist per provider, over a population the registries produce.
	describe("provider profiles over the registered tools (#5951)", () => {
		const registered = (key: "piName" | "mcpName") =>
			TOOL_REGISTRY.flatMap((entry) => entry[key] ?? []).sort();

		it("walks every registered tool on both surfaces, no more and no fewer", () => {
			// A tool the walk never saw is not a clean tool: the population is what
			// the host holds, compared with the registry in both directions, so a
			// new tool is checked with no edit and a dropped one fails here.
			expect(piTools.map((tool) => tool.name).sort()).toEqual(
				registered("piName"),
			);
			expect(mcpTools.map((tool) => tool.name).sort()).toEqual(
				registered("mcpName"),
			);
		});

		it("admits every advertised schema on the portable-wire profile", () => {
			const hits = [...piTools, ...mcpTools].flatMap((tool) =>
				toolProblems(PORTABLE_WIRE, tool),
			);
			expect(hits).toEqual([]);
		});

		it("admits every strict-carrying pi tool on the strict-converted profile, after pi-ai's real conversion", () => {
			const carriers = piTools.filter(
				(tool) =>
					(tool as { constrainedSampling?: unknown }).constrainedSampling !==
						undefined &&
					(tool as { constrainedSampling?: unknown }).constrainedSampling !==
						false,
			);
			// A sweep over nothing reads as clean: the registered tools carry some.
			expect(carriers.length).toBeGreaterThan(0);
			const hits = carriers.flatMap((tool) => {
				const definition = tool as unknown as SamplingTool;
				const strict = sampling.resolveJsonSchemaStrictSampling(
					definition,
					true,
				);
				// pi-ai falls back to non-strict for a schema it cannot convert, so a
				// carrier that does not resolve to strict carries dead metadata.
				if (strict !== true)
					return [`${tool.name}: pi-ai does not convert it to strict`];
				return toolProblems(STRICT_CONVERTED, {
					name: tool.name,
					parameters: sampling.getJsonSchemaToolParameters(definition, strict),
				});
			});
			expect(hits).toEqual([]);
		});
	});

	describe("the profile check fires on each form a provider refused (#5951)", () => {
		const portable = (schema: unknown) =>
			profileProblems(PORTABLE_WIRE, schema, "t");
		const strict = (schema: unknown) =>
			profileProblems(STRICT_CONVERTED, schema, "t");

		it("refuses a non-string type wherever it sits (#5873)", () => {
			const list = ["string", "null"];
			const alias = { type: list };
			const indirect = () => alias;
			const spread = { ...indirect() };
			for (const [at, parameters] of [
				["t/properties/a", { properties: { a: alias } }],
				["t/properties/a/items", { properties: { a: { items: indirect() } } }],
				["t/anyOf/0", { anyOf: [spread] }],
				["t/anyOf/0/items", { anyOf: [{ items: spread }] }],
			] as const) {
				expect(portable(parameters), JSON.stringify(parameters)).toEqual([
					expect.stringContaining(`${at} type=`),
				]);
			}
		});

		it("refuses every keyword the profile does not list, and says why when a peer refused it", () => {
			for (const keyword of [
				"patternProperties",
				"$defs",
				"$ref",
				"oneOf",
				"allOf",
				"default",
				"const",
				"x-unknown",
			]) {
				expect(portable({ [keyword]: { type: ["string"] } }), keyword).toEqual([
					expect.stringContaining(`keyword "${keyword}" is not admitted`),
				]);
			}
			// #5480: the hit cites the report that refused it.
			expect(
				strict({ type: "array", items: { type: "string" }, maxItems: 5 }),
			).toEqual([expect.stringContaining("#5480")]);
			expect(portable({ type: "array", items: {}, maxItems: 5 })).toEqual([]);
		});

		it("refuses an untyped node, an open object, an itemless array and an enum union under strict only (#5506, #5471)", () => {
			const untypedItems = { type: "array", items: {} };
			expect(strict(untypedItems)).toEqual([expect.stringContaining("#5506")]);
			expect(portable(untypedItems)).toEqual([]);
			expect(strict({ type: "object", properties: {} })).toEqual([
				expect.stringContaining("not closed"),
			]);
			expect(strict({ type: "array" })).toEqual([
				expect.stringContaining("names no items"),
			]);
			const enumUnion = {
				anyOf: [{ type: "string", enum: ["a"] }, { type: "null" }],
			};
			expect(strict(enumUnion)).toEqual([expect.stringContaining("#5471")]);
			expect(portable(enumUnion)).toEqual([]);
			// A nested union carries the rule down to its descendants.
			expect(
				strict({
					anyOf: [{ type: "string" }],
					items: { type: "string", enum: ["a"] },
				}),
			).toEqual([expect.stringContaining("#5471")]);
		});

		it("refuses a value shape it cannot read, whatever the keyword", () => {
			for (const schema of [
				null,
				[],
				"string",
				{ properties: [{ type: "string" }] },
				{ items: [{ type: "string" }] },
				{ anyOf: [] },
				{ anyOf: {} },
				{ enum: [] },
				{ required: [1] },
				{ description: 3 },
				{ minItems: -1 },
				{ maxItems: 1.5 },
				{ additionalProperties: "no" },
				{ type: "uuid" },
				{ type: undefined },
			])
				expect(portable(schema), JSON.stringify(schema)).not.toEqual([]);
			expect(
				strict({ type: "array", items: { type: "string" }, minItems: 2 }),
			).not.toEqual([]);
			expect(
				strict({ type: "object", additionalProperties: true }),
			).not.toEqual([]);
		});

		it("reads the JSON a host holds, so an aliased, spread or factory-built schema is judged the same", () => {
			const shared = { type: "array", items: {}, maxItems: 5 };
			const factory = () => ({ ...shared });
			const viaBinding = Object.fromEntries(
				["a", "b"].map((name) => [name, factory()]),
			);
			const schema = {
				type: "object",
				additionalProperties: false,
				properties: viaBinding,
			};
			const hits = strict(JSON.parse(JSON.stringify(schema)));
			// two properties, each: maxItems (refused) and an untyped `items` node.
			expect(hits.filter((hit) => hit.includes("maxItems"))).toHaveLength(2);
			expect(hits.filter((hit) => hit.includes("#5506"))).toHaveLength(2);
		});

		it("treats a property named like a keyword as a name, not a keyword", () => {
			expect(
				portable({
					type: "object",
					properties: {
						type: { type: "string" },
						properties: { properties: { type: {} } },
						open: {},
					},
				}),
			).toEqual([]);
		});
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
