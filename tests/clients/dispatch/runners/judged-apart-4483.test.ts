/**
 * #4483: which findings a linter judged from the given text alone. The
 * recurrence: `import(named)` followed `b.js` -> `a.js` -> `b.js`, read the new
 * `b.js` while it was asked about the old one, and named the agent's error old.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { setupTestEnvironment } from "../../test-utils.js";
import { parseWithSink } from "../../../support/runner-double.js";
import { describe, expect, it } from "vitest";
import eslintRunner from "../../../../clients/dispatch/runners/eslint.js";
import oxlintRunner, {
	parseOxlintJson,
} from "../../../../clients/dispatch/runners/oxlint.js";
import { parseRuffJson } from "../../../../clients/dispatch/runners/ruff.js";

const apart = (code: string | undefined) => {
	const raw = JSON.stringify({
		diagnostics: [
			{
				message: "m",
				code,
				severity: "error",
				causes: [],
				url: "",
				help: "",
				filename: "a.ts",
				labels: [{ span: { offset: 0, length: 1, line: 1, column: 1 } }],
				related: [],
			},
		],
		number_of_files: 1,
		number_of_rules: 1,
		threads_count: 1,
		start_time: 0.1,
	});
	const parsed = parseWithSink(raw, (output, sink) =>
		parseOxlintJson(output, "a.ts", process.cwd(), sink),
	);
	return JSON.stringify(parsed).includes('"judgedApart":true');
};

describe("oxlint findings judged from one text", () => {
	it.each([
		["eslint(no-undef)", true],
		["oxc(const-comparisons)", true],
		["unicorn(no-new-array)", true],
		["import(named)", false],
		["typescript-eslint(no-unsafe-call)", false],
		["typescript(no-explicit-any)", false],
		["my-plugin(eslint)", false],
		[undefined, false],
	])("%s: %s", (code, expected) => {
		expect(apart(code)).toBe(expected);
	});
});

// A config that is code may import the file, and turn the rule on.
it.each([
	[[], false],
	[["oxlint.json"], false],
	[["oxlint.config.mts"], true],
	[["oxlint.json", "vite-plus.json"], true],
])("oxlint configured by %j reads code: %s", (configs, expected) => {
	const env = setupTestEnvironment("pi-lens-apart-");
	try {
		for (const name of configs)
			fs.writeFileSync(path.join(env.tmpDir, name), "{}\n");
		expect(oxlintRunner.configIsCode?.(env.tmpDir)).toBe(expected);
		expect(eslintRunner.configIsCode?.(env.tmpDir)).toBe(true);
	} finally {
		env.cleanup();
	}
});

it("ruff judges every finding from one text", () => {
	const raw = JSON.stringify([
		{
			code: "F821",
			message: "Undefined name",
			location: { row: 1, column: 1 },
		},
	]);
	expect(
		parseWithSink(raw, (output, sink) =>
			parseRuffJson(output, "a.py", sink, false),
		),
	).toMatchObject([{ judgedApart: true }]);
});
