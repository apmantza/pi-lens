import * as fs from "node:fs";
import * as path from "node:path";
import { getDefaults, Lexer } from "marked";
import { describe, expect, it } from "vitest";
import {
	LENS_FLAGS,
	PROJECT_FOREIGN_NAMESPACE_HONORED_KEYS,
	PROJECT_NON_FLAG_CONFIG_SECTIONS,
	PROJECT_SCOPED_LENS_FLAGS,
} from "../../clients/lens-flag-registry.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const tokensFor = (file: string) =>
	new Lexer({ ...getDefaults(), gfm: true }).lex(
		fs.readFileSync(path.join(ROOT, file), "utf8"),
	);

interface MarkdownCell {
	text: string;
}
interface MarkdownTable {
	header: MarkdownCell[];
	rows: MarkdownCell[][];
}

function flagTables(
	file: string,
): Array<{ heading: string; table: MarkdownTable }> {
	const out: Array<{ heading: string; table: MarkdownTable }> = [];
	let heading = "";
	for (const token of tokensFor(file) as unknown as Array<{
		type: string;
		text?: string;
		header?: MarkdownCell[];
		rows?: MarkdownCell[][];
	}>) {
		if (token.type === "heading") heading = token.text ?? "";
		if (token.type === "table" && token.header && token.rows) {
			out.push({
				heading,
				table: { header: token.header, rows: token.rows },
			});
		}
	}
	return out;
}

/** The documented table rows whose first two cells carry flag and key. */
const TABLE_DOCS = ["docs/settings.md", "docs/globalconfig.md"] as const;

// `--no-tool=<name>` is the one documented CLI row with no LENS_FLAGS registry
// entry: `tools.<name>.enabled` is hand-parsed by `clients/tool-config.ts`.
const DOC_ONLY_FLAG_ROWS = new Set(["--no-tool=<name>"]);

describe("the flag tables match LENS_FLAGS (#6006)", () => {
	it.each(TABLE_DOCS)("%s has one row per registry flag and key", (file) => {
		const table = flagTables(file).find(({ table: candidate }) =>
			candidate.header.some((cell) => cell.text.includes("CLI flag")),
		)?.table;
		expect(table, `no CLI flag table in ${file}`).toBeDefined();
		const rows = table?.rows ?? [];
		const registryFlags = new Set(LENS_FLAGS.map((spec) => `--${spec.name}`));
		for (const spec of LENS_FLAGS) {
			const flag = `--${spec.name}`;
			const matches = rows.filter((row) =>
				(row[0]?.text ?? "").includes(`\`${flag}\``),
			);
			expect(matches, `${file}: ${flag}`).toHaveLength(1);
			expect(matches[0]?.[1]?.text, `${file}: ${flag} key`).toContain(
				`\`${spec.configKey}\``,
			);
		}
		for (const row of rows) {
			const written = /^`([^`]+)`/.exec(row[0]?.text ?? "")?.[1];
			if (!written || !written.startsWith("--")) continue;
			if (DOC_ONLY_FLAG_ROWS.has(written)) continue;
			expect(
				registryFlags.has(written),
				`${file}: documented flag ${written} is not in LENS_FLAGS`,
			).toBe(true);
		}
	});

	it("docs/usage.md runtime flags carry every registry flag, including package-wide autofix", () => {
		const tokens = tokensFor("docs/usage.md") as unknown as Array<{
			type: string;
			text?: string;
			lang?: string;
			raw?: string;
		}>;
		let heading = "";
		let block = "";
		for (const token of tokens) {
			if (token.type === "heading") heading = token.text ?? "";
			if (
				token.type === "code" &&
				heading.includes("Runtime flags") &&
				token.lang === "bash"
			) {
				block = token.raw ?? "";
			}
		}
		expect(block, "Runtime flags bash block").not.toBe("");
		const rows = block
			.split("\n")
			.map((line) => /^pi\s+(--[a-z0-9-]+)(?:\s*#(.*))?$/.exec(line.trim()))
			.filter((match): match is RegExpExecArray => match !== null);
		const byFlag = new Map(
			rows.map((match) => [match[1] as string, match[2] ?? ""]),
		);
		expect(
			[...byFlag.keys()].filter(
				(flag) => !LENS_FLAGS.some((spec) => `--${spec.name}` === flag),
			),
		).toEqual([]);
		for (const spec of LENS_FLAGS) {
			expect(byFlag.has(`--${spec.name}`), `--${spec.name}`).toBe(true);
		}
		expect(byFlag.get("--lens-package-wide-autofix")).toContain(
			"autofix.packageWide",
		);
	});
});

describe("the project-scope key list is checked against the registry constants (#6006)", () => {
	function projectKeyList(): string {
		const markdown = fs.readFileSync(
			path.join(ROOT, "docs/settings.md"),
			"utf8",
		);
		const start = markdown.indexOf("A project file honors **only**:");
		expect(start, 'docs/settings.md "A project file honors only"').not.toBe(-1);
		const end = markdown.indexOf("### `helm.renderValidation.enabled`", start);
		expect(end, "project key list end").toBeGreaterThan(start);
		return markdown.slice(start, end);
	}

	it("names every project-scoped flag key, non-flag section and foreign honored key", () => {
		const section = projectKeyList();
		const present = new Set(
			[...section.matchAll(/`([^`]+)`/g)].map((match) => match[1]),
		);
		const expected = [
			...PROJECT_SCOPED_LENS_FLAGS.map((spec) => spec.configKey),
			...PROJECT_NON_FLAG_CONFIG_SECTIONS,
			...[...PROJECT_FOREIGN_NAMESPACE_HONORED_KEYS].flatMap(
				([namespace, keys]) => keys.map((key) => `${namespace}.${key}`),
			),
		];
		for (const key of expected) {
			expect(present.has(key), `project key list names ${key}`).toBe(true);
		}
		for (const concrete of [
			"tools.<name>.enabled",
			"startup.mode",
			"startup.scans.enabled",
			"reviewGraph.maxFiles",
			"trivy.enabled",
			"trivy.minSeverity",
			"helm.renderValidation.enabled",
		]) {
			expect(present.has(concrete), `project key list names ${concrete}`).toBe(
				true,
			);
		}
	});
});
