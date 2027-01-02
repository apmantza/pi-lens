import { spawnSync } from "node:child_process";
import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { createAstGrepSearchTool } from "../../tools/ast-grep-search.js";
import { type RealPi, withRealPi } from "../support/real-pi-harness.js";

// flake-shape: real-process-spawn — only pi's own codemode host turns a tool result into what a script reads
//
// Recurrence prevented: #6776 — a script got one string from every pi-lens tool,
// so a check that did not run read like an empty result.

const realPiAvailable =
	spawnSync("pi", ["--version"], { stdio: "ignore" }).status === 0;
const tool = createAstGrepSearchTool({} as never);

const scenario = (script: string) => ({
	fixture: "codemode-data",
	script,
	args: ["--no-lsp"],
	env: { PI_LENS_TEST_MODE: "0" },
});

async function textOf(pi: RealPi, name: string): Promise<string> {
	await pi.prompt("go");
	await pi.events("agent_end");
	const row = pi.toolResults().find((entry) => entry.toolName === name);
	const { content } = row!.result as { content: Array<{ text: string }> };
	return content.map((block) => block.text).join("\n");
}

describe.skipIf(!realPiAvailable)(
	"real pi codemode: typed tool results",
	() => {
		it("hands a script the file and line of a match and a status for each case", async () => {
			await withRealPi(
				{
					...scenario("script.json"),
					agentSettings: { defaultTools: ["+codemode"] },
				},
				async (pi) => {
					const text = await textOf(pi, "codemode");
					const out = JSON.parse(text.slice(text.indexOf('{"')));
					expect(out.first).toBe("many.ts:1");
					expect(out.ok).toMatchObject({
						status: "ok",
						page: { returned: 2, total: 3, next: 2 },
					});
					expect(out.empty).toEqual({
						status: "empty",
						items: [],
						notChecked: [],
					});
					expect(out.unavailable).toMatchObject({
						status: "unavailable",
						items: [],
						notChecked: [{ what: "gone.ts", reason: "not found on disk" }],
					});
					expect(out.error).toMatchObject({
						status: "error",
						notChecked: [{ reason: expect.stringContaining("unknown lang") }],
					});
					for (const name of ["ok", "empty", "unavailable", "error"])
						expect(Value.Check(tool.outputSchema, out[name]), name).toBe(true);
					// A call that searches nothing keeps its text.
					expect(out.dump).toEqual(expect.any(String));
					// A call pi refuses never reaches the tool: the script gets a throw.
					expect(out.thrown).toMatchObject({
						thrown: expect.stringContaining("lang"),
					});
				},
			);
		}, 60_000);

		it("adds no byte to the tool or its answer when codemode is off", async () => {
			await withRealPi(scenario("direct.json"), async (pi) => {
				const text = await textOf(pi, "ast_grep_search");
				expect(text).not.toContain("notChecked");
				const seen = pi.providerObservations().at(-1)?.tools as Array<
					Record<string, unknown>
				>;
				expect(seen.find((t) => t.name === "ast_grep_search")).toMatchObject({
					descriptionBytes: Buffer.byteLength(tool.description),
					schemaBytes: Buffer.byteLength(JSON.stringify(tool.parameters)),
				});
			});
		}, 60_000);
	},
);
