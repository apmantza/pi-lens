/**
 * #5138 PR 3 — the MCP catalog projects the pi tool definitions.
 *
 * An MCP entry's `inputSchema` is `schemaWithCwd(piTool.parameters)` and its
 * `description` is the pi tool's own `description` routed through the MCP name
 * translator, so no entry hand-restates a schema pi already owns. Both sides are
 * the live production surfaces: the pi definitions come from pi's own
 * `ExtensionRunner` (tier 1) and the MCP entries from the spawned stdio server.
 *
 * Cells:
 *
 * 1. **schema-identity** — one cell per `TOOL_REGISTRY` row that has both a
 *    `piName` and an `mcpName`, so a newly registered tool cannot skip the
 *    projection.
 * 2. **description identity** — the same cell asserts the wire text is the pi
 *    sentence through the translator. Three pre-PR-3 entries still hand-write
 *    their prose; each is admitted with its reason and reds once it joins.
 * 3. **constrained-only-on-declared-set** — a tool carries `constrainedSampling`
 *    only on the declared strict-safe set. What the strict conversion may emit
 *    is the strict-converted provider profile in
 *    `tests/config/parameter-schema-structure.test.ts` (#5471, #5951).
 *
 * Requires `npm run build` first (both tiers load the compiled twins).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	TOOL_REGISTRY,
	translateGuidanceToolNames,
} from "../../clients/tool-config.js";
import { schemaWithCwd } from "../../mcp/input-schema.js";
import { hostPiAi } from "../support/host-pi-ai.js";
import { startPiRunner } from "../support/pi-runner.js";
import { McpHarness } from "./harness.js";

/** The constrained-sampling value retained by strict-safe tools. */
const CONSTRAINED = { type: "json_schema", strict: "prefer" };

/** Strict-safe carriers; required enums remain constrained (#5471). */
const EXPECTED_CONSTRAINED_TOOLS = [
	"lens_diagnostic_mark",
	"pi_lens_activate_tools",
];

// #5506: lsp_navigation keeps object-valued command arguments that pi-ai's
// strict conversion cannot represent, so it deliberately opts out of strict.

/**
 * Entries whose `inputSchema` already projects but whose `description` still
 * hand-restates the pi prose. Their wire text differs from the pi sentence only
 * in wording (“code” for “source”), which is a prose change to three shipped
 * tools; the PR-3 brief keeps the four already-projected entries untouched, so
 * this axis is admitted here rather than widened in this PR. Each row reds once
 * the entry joins the projection.
 */
const DESCRIPTION_NOT_PROJECTED: Record<string, string> = {
	pilens_ast_grep_search:
		'MCP says "Search code by AST structure"; pi says "Search source by AST structure".',
	pilens_ast_grep_replace:
		"MCP wording predates the pi sentence; schema already projects.",
	pilens_lsp_navigation:
		"MCP wording predates the pi sentence; schema already projects.",
};

type PiDefinition = {
	name: string;
	description?: string;
	parameters?: unknown;
	constrainedSampling?: unknown;
};

type ListedMcpTool = {
	name: string;
	description?: string;
	inputSchema?: unknown;
};

/** The pi-ai surface the validation guard drives; pi-ai's own `Tool` is a host type. */
type SamplingTool = { name: string; parameters: unknown };

/** The argument check pi's agent loop runs before a tool's `execute`. */
type ValidationModule = {
	validateToolArguments(
		tool: SamplingTool,
		call: { name: string; arguments: unknown },
	): unknown;
};

function carriesConstrainedSampling(definition: PiDefinition): boolean {
	return (
		definition.constrainedSampling !== undefined &&
		definition.constrainedSampling !== false
	);
}

/** Registry rows that have a definition on BOTH surfaces. */
const projectablePopulation = TOOL_REGISTRY.filter(
	(entry) =>
		typeof entry.piName === "string" && typeof entry.mcpName === "string",
);

describe("MCP schema projection (#5138 PR 3)", () => {
	let piDefinitions: PiDefinition[];
	let mcpTools: ListedMcpTool[];
	let harness: McpHarness;

	let validation: ValidationModule;

	beforeAll(async () => {
		validation = await hostPiAi("utils", "validation.js");
		const pi = await startPiRunner();
		piDefinitions = pi
			.getAllRegisteredTools()
			.map((tool) => tool.definition as PiDefinition);
		harness = new McpHarness();
		const listed = await harness.request(1, "tools/list");
		mcpTools = (listed.result as { tools: ListedMcpTool[] }).tools ?? [];
	});

	afterAll(() => harness?.dispose());

	const piByName = () =>
		new Map(piDefinitions.map((definition) => [definition.name, definition]));
	const mcpByName = () => new Map(mcpTools.map((tool) => [tool.name, tool]));

	it("drives every registry row that exists on both surfaces", () => {
		expect(projectablePopulation).toHaveLength(10);
		const populationNames = projectablePopulation.map((entry) => entry.mcpName);
		for (const admitted of Object.keys(DESCRIPTION_NOT_PROJECTED)) {
			expect(populationNames).toContain(admitted);
		}
		// Every row projects its schema; only the description axis has residue,
		// and it is the three rows above.
		expect(
			projectablePopulation.length -
				Object.keys(DESCRIPTION_NOT_PROJECTED).length,
		).toBe(7);
	});

	for (const entry of projectablePopulation) {
		const mcpName = entry.mcpName as string;
		const piName = entry.piName as string;
		const admittedDescription = DESCRIPTION_NOT_PROJECTED[mcpName];

		it(`${mcpName} projects ${piName}'s parameters and description`, () => {
			const piDefinition = piByName().get(piName);
			const mcpTool = mcpByName().get(mcpName);
			expect(piDefinition, `${piName} is not registered on pi`).toBeDefined();
			expect(
				mcpTool,
				`${mcpName} is not listed by the MCP server`,
			).toBeDefined();
			// Value identity through the shared projection seam, not pointer
			// identity: `schemaWithCwd` builds a fresh object per call.
			expect(mcpTool?.inputSchema).toEqual(
				schemaWithCwd(piDefinition?.parameters),
			);
			// Independently of the wrapper: the wire must carry the pi tool's own
			// `required` list and every pi property, and add only `cwd`. Without
			// this, a `schemaWithCwd` that dropped `required` would match itself.
			const piParams = (piDefinition?.parameters ?? {}) as {
				properties?: Record<string, unknown>;
				required?: string[];
			};
			const wire = (mcpTool?.inputSchema ?? {}) as {
				properties?: Record<string, unknown>;
				required?: string[];
			};
			expect(wire.required ?? []).toEqual(piParams.required ?? []);
			// Recurrence this prevents: the MCP catalog advertising pi-only tool
			// names (`ast_grep_search's`, bare `module_report`) inside property
			// descriptions, which MCP does not serve; only the top-level text went
			// through the translator at first (#5438 review F2).
			for (const [key, value] of Object.entries(piParams.properties ?? {})) {
				const expected = { ...(value as Record<string, unknown>) };
				if (typeof expected.description === "string") {
					expected.description = translateGuidanceToolNames(
						expected.description,
						"mcp",
					);
				}
				expect(wire.properties?.[key], `${mcpName}.${key}`).toEqual(expected);
			}
			expect(
				Object.keys(wire.properties ?? {}).filter(
					(key) => !(key in (piParams.properties ?? {})),
				),
			).toEqual(["cwd"]);
			if (admittedDescription) {
				expect(admittedDescription.length).toBeGreaterThan(40);
				expect(mcpTool?.description).not.toBe(
					translateGuidanceToolNames(piDefinition?.description ?? "", "mcp"),
				);
			} else {
				expect(mcpTool?.description).toBe(
					translateGuidanceToolNames(piDefinition?.description ?? "", "mcp"),
				);
			}
		});
	}

	// Recurrence this prevents: a schema edit for a provider (#5506, #5873)
	// narrowing or coercing the LSPAny values `executeCommand` forwards.
	it("passes every JSON value through pi's argument validation as a commandArguments item", () => {
		const definition = piByName().get("lsp_navigation") as SamplingTool;
		const commandArguments = [
			"s",
			"42",
			42,
			1.5,
			true,
			false,
			{ uri: "file:///x.ts", options: { nested: [1, null] } },
			[1, ["x"], {}],
			null,
		];
		const call = {
			name: "lsp_navigation",
			arguments: { operation: "executeCommand", commandArguments },
		};
		expect(validation.validateToolArguments(definition, call)).toStrictEqual(
			call.arguments,
		);
	});

	it("names no pi-only tool in the two property descriptions that cited one", () => {
		const properties = (name: string, key: string) => {
			const props = (mcpByName().get(name)?.inputSchema ?? {}) as {
				properties?: Record<string, { description?: string }>;
			};
			return props.properties?.[key]?.description ?? "";
		};
		const lang = properties("pilens_symbol_search", "lang");
		expect(lang).toContain("pilens_ast_grep_search's");
		expect(lang).not.toMatch(/(?<!pilens_)ast_grep_search/);
		const symbol = properties("pilens_read_symbol", "symbol");
		expect(symbol).toContain("pilens_module_report");
		expect(symbol).not.toMatch(/(?<!pilens_)module_report/);
	});

	it("retains constrainedSampling on exactly the strict-safe tools", () => {
		const carriers = piDefinitions
			.filter(carriesConstrainedSampling)
			.map((definition) => definition.name)
			.sort();
		expect(carriers).toEqual(EXPECTED_CONSTRAINED_TOOLS);
		for (const definition of piDefinitions.filter(carriesConstrainedSampling)) {
			expect(definition.constrainedSampling, definition.name).toEqual(
				CONSTRAINED,
			);
		}
	});
});
