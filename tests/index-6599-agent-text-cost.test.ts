/**
 * #6599: what pi-lens adds to a session it stays in.
 *
 * Recurrence prevented: every text stays in the session, and each later request
 * pays for it again (#6577). A 50-prompt session of this script cost 160,676
 * characters: 138,619 of them were a whole file after each autofix, and the
 * rest repeated blockers, a reason or a hint the agent already had.
 *
 * Tier 2 (#4632): the BUILT extension in a real pi `AgentSession` with the
 * repository's own biome, the model scripted at the provider boundary.
 *
 * Lane: ubuntu Unit tests.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it } from "vitest";
import {
	endTurn,
	readTarget,
	step,
	toolResults,
	writeTarget,
} from "./support/pi-session-commit-gate.js";
import {
	entriesWith,
	findingEntries,
	stageTestBatch,
} from "./support/pi-session-findings.js";
import {
	fauxAssistantMessage,
	fauxToolCall,
	type PiFauxReply,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";

const fixture = piSessionFixture();
/** Prompts of the session; each round of five edits every file once, one twice. */
const PROMPTS = 15;
const bigFile = (n: number) =>
	`${Array.from({ length: 200 }, (_, i) => `export function f${i}(value: number): number {\n\treturn value + ${i};\n}`).join("\n")}\nexport function changed(value: number): number {\n\tlet next = value + ${n};\n\treturn next;\n}\n`;
const standing = (n: number) =>
	`const a = 1;\nexport function f(): number {\n\tdebugger;\n\treturn a + ${n};\n}\n`;
const unused = (n: number) =>
	`function helper${n}(): number {\n\treturn ${n};\n}\n\nexport const s = ${n};\n`;
const FAILURE =
	"[Tests] ✗ 1/12 failed (vitest)\n  ✗ sum > adds\n    AssertionError: expected 3 to be 4\n      at tests/sum.test.ts:4:21\n      at runTest (node_modules/vitest/dist/runner.js:100:3)";

/** A project whose own biome fixes and lints `src`. */
function biomeProject(name: string): string {
	const proj = path.join(fixture.root, name);
	const src = path.join(proj, "src");
	fs.mkdirSync(src, { recursive: true });
	fs.writeFileSync(
		path.join(proj, "package.json"),
		'{"name":"p","version":"1.0.0","type":"module","devDependencies":{"@biomejs/biome":"2.6.11"}}\n',
	);
	fs.writeFileSync(
		path.join(proj, "biome.json"),
		JSON.stringify({
			linter: {
				rules: {
					recommended: true,
					style: { useConst: "error" },
					correctness: { noUnusedVariables: "warn" },
				},
			},
			formatter: { indentStyle: "tab" },
		}),
	);
	fs.writeFileSync(
		path.join(proj, "package-lock.json"),
		'{"lockfileVersion":3,"packages":{"node_modules/@biomejs/biome":{"version":"2.6.11"}}}',
	);
	const bin = path.join(proj, "node_modules", ".bin");
	fs.mkdirSync(bin, { recursive: true });
	const biome = path.join(
		process.cwd(),
		"node_modules",
		"@biomejs",
		"biome",
		"bin",
		"biome",
	);
	if (process.platform === "win32") {
		// Windows cannot spawn the extensionless Node script: its launcher is the
		// .cmd shim, which the resolver tries first there. Point it at the
		// package's JS entry, not at the .bin script npm writes as a shell file.
		fs.writeFileSync(
			path.join(bin, "biome.cmd"),
			`@"${process.execPath}" "${biome}" %*\r\n`,
		);
	} else {
		fs.symlinkSync(biome, path.join(bin, "biome"));
	}
	return proj;
}

const AUTOFIX_FLAGS = [
	["no-autofix", false],
	["no-delta", false],
	["no-complexity", false],
	["no-autoformat", false],
] as const;

it(
	"tells each fact once in a session of repeated edits",
	{
		timeout: 180_000,
	},
	async () => {
		const proj = biomeProject("proj");
		const src = path.join(proj, "src");
		const at = (name: string) => path.join(src, name);
		const files: Record<string, (n: number) => string> = {
			"big.ts": bigFile,
			"standing.ts": standing,
			"unused.ts": unused,
			"clean.ts": (n) => `export const c = ${n};\n`,
		};
		for (const [name, content] of Object.entries(files))
			fs.writeFileSync(
				at(name),
				name === "standing.ts"
					? content(0).replace("\tdebugger;\n", "")
					: content(0),
			);
		const responses: PiFauxReply[] = Object.keys(files).map((name) =>
			step(readTarget(at(name))),
		);
		for (let i = 1; i <= PROMPTS; i += 5)
			responses.push(
				step(writeTarget(at("standing.ts"), standing(i))),
				endTurn(),
				step(
					fauxToolCall("edit", {
						path: at("standing.ts"),
						edits: [
							{ oldText: `return a + ${i};`, newText: `return a + ${i + 1};` },
						],
					}),
				),
				endTurn(),
				step(writeTarget(at("unused.ts"), unused(i))),
				endTurn(),
				step(writeTarget(at("clean.ts"), `export const c = ${i};\n`)),
				endTurn(),
				step(writeTarget(at("big.ts"), bigFile(i))),
				// The next edit repeats a line only the shown change holds.
				step(
					fauxToolCall("edit", {
						path: at("big.ts"),
						edits: [
							{
								oldText: `const next = value + ${i};`,
								newText: `const next = value - ${i};`,
							},
						],
					}),
				),
				endTurn(),
			);
		const handle = await startPiSession({
			root: fixture.root,
			cwd: proj,
			flags: new Map(AUTOFIX_FLAGS),
			responses,
		});
		for (let i = 1; i <= PROMPTS; i++) {
			if (i % 5 === 0) stageTestBatch(handle, proj, FAILURE);
			await handle.prompt(`p${i}`);
		}
		expect(handle.errors).toEqual([]);

		const last = handle.requests.at(-1) ?? [];
		const results = [
			...toolResults(last, "write"),
			...toolResults(last, "edit"),
		];
		expect(results.filter(({ isError }) => isError)).toEqual([]);
		/** The results that hold `needle`, out of the ones that name `file`. */
		const holding = (file: string, needle: string) =>
			results.filter(({ text }) => text.includes(file) && text.includes(needle))
				.length;
		const rounds = PROMPTS / 5;

		// The autofix shows the line it changed, and no line it did not.
		expect(holding("big.ts", "+	const next = value + ")).toBe(rounds);
		expect(holding("big.ts", "export function f0(")).toBe(0);
		// A blocker is told by its tool result; no entry repeats it.
		expect(holding("standing.ts", "🔴 STOP")).toBeGreaterThan(0);
		expect(entriesWith(handle, "turn-end")).toEqual([]);
		// General texts come once. A check that did not run never reads as clean.
		expect(holding("clean.ts", "unconfirmed — no primary checker")).toBe(1);
		expect(holding("clean.ts", "unconfirmed, for the same reason")).toBe(
			rounds - 1,
		);
		expect(holding("clean.ts", "✓")).toBe(0);
		expect(holding("unused.ts", "🔴 STOP")).toBe(rounds);
		expect(holding("unused.ts", "helper")).toBe(rounds);
		expect(holding("unused.ts", "blocks in delta mode")).toBe(1);
		expect(findingEntries(handle).map(({ content }) => content)).toEqual([
			expect.stringContaining("expected 3 to be 4"),
			...Array.from({ length: rounds - 1 }, () =>
				expect.stringMatching(/Same test result as reported earlier:[^]*✗ sum/),
			),
		]);
	},
);

/** A workspace with two packages, each with its own manifest and biome. */
function workspace(name: string): string {
	const root = path.join(fixture.root, name);
	for (const pkg of ["a", "b"]) biomeProject(path.join(name, "packages", pkg));
	fs.writeFileSync(
		path.join(root, "package.json"),
		'{"name":"w","version":"1.0.0","private":true,"workspaces":["packages/*"]}\n',
	);
	return root;
}

it(
	"tells a blocker in a nested package once",
	{ timeout: 120_000 },
	async () => {
		// RECURRENCE GUARDED: #6599 review B1: the tool result recorded the file
		// under the workspace root and looked it up under the package root, so
		// each edit told a standing blocker in full again.
		const root = workspace("nested");
		const target = path.join(root, "packages/a/src/standing.ts");
		fs.writeFileSync(target, standing(0).replace("\tdebugger;\n", ""));
		const handle = await startPiSession({
			root: fixture.root,
			cwd: root,
			flags: new Map(AUTOFIX_FLAGS),
			responses: [
				step(readTarget(target)),
				step(writeTarget(target, standing(1))),
				...[1, 2].map((n) =>
					step(
						fauxToolCall("edit", {
							path: target,
							edits: [
								{
									oldText: "return a + " + n + ";",
									newText: "return a + " + (n + 1) + ";",
								},
							],
						}),
					),
				),
				endTurn(),
			],
		});
		await handle.prompt("p");
		expect(handle.errors).toEqual([]);
		const last = handle.requests.at(-1) ?? [];
		const [written, ...edits] = [
			...toolResults(last, "write"),
			...toolResults(last, "edit"),
		].map(({ text }) => text);
		expect(written).toContain("🔴 STOP");
		expect(edits).toHaveLength(2);
		for (const text of edits) {
			expect(text).not.toContain("🔴 STOP");
			expect(text).toContain("Still unfixed");
		}
	},
);

it(
	"shows a fixed CRLF file so that the next edit matches it",
	{ timeout: 120_000 },
	async () => {
		// RECURRENCE GUARDED: #6599 review: nothing drove an edit built from the
		// shown change alone against a file with CRLF lines.
		const proj = biomeProject("crlf");
		const file = path.join(proj, "src", "crlf.ts");
		const handle = await startPiSession({
			root: fixture.root,
			cwd: proj,
			flags: new Map(AUTOFIX_FLAGS),
			responses: [
				step(
					writeTarget(
						file,
						"export const a = 1;\nexport function f(): number {\n\tlet next = a;\n\treturn next;\n}\n".replaceAll(
							"\n",
							"\r\n",
						),
					),
				),
				(context) => {
					const told = toolResults(context.messages, "write")[0]?.text ?? "";
					const added = told
						.split("\n")
						.filter((line) => line.startsWith("+"))
						.map((line) => line.slice(1));
					return fauxAssistantMessage(
						fauxToolCall("edit", {
							path: file,
							edits: [
								{
									oldText: `${added.join("\n")}\n\treturn next;`,
									newText: "\treturn a;",
								},
							],
						}),
						{ stopReason: "toolUse" },
					);
				},
				endTurn(),
			],
		});
		await handle.prompt("p1");
		const last = handle.requests.at(-1) ?? [];
		expect(toolResults(last, "edit")[0]?.isError).toBeFalsy();
		expect(fs.readFileSync(file, "utf8")).toContain("\treturn a;");
		expect(handle.errors).toEqual([]);
	},
);

it("numbers a removed line as a diff does", { timeout: 120_000 }, async () => {
	// RECURRENCE GUARDED: #6599 review F2: a side without lines named the line
	// after the change. This is the header `diff -U0` prints.
	const proj = biomeProject("hunks");
	const file = path.join(proj, "src", "hunks.ts");
	const handle = await startPiSession({
		root: fixture.root,
		cwd: proj,
		flags: new Map(AUTOFIX_FLAGS),
		responses: [
			step(
				writeTarget(
					file,
					"export const a = 1;\nexport {};\nexport const b = a;\n",
				),
			),
			endTurn(),
		],
	});
	await handle.prompt("p1");
	const told =
		toolResults(handle.requests.at(-1) ?? [], "write")[0]?.text ?? "";
	expect(told).toContain("\n@@ -2,1 +1,0 @@\n-export {};");
	expect(handle.errors).toEqual([]);
});
