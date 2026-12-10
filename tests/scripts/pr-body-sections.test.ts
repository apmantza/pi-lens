/**
 * #5861: `scripts/pr-body-sections.mjs` prints the mechanical PR-body sections
 * so a fixer writes only Summary, Notes and the judgement lines.
 *
 * ## The recurrence this guards
 *
 * Fixers wrote the fold check, class sweep, observability line and test
 * transcript by hand and then looped on `check-pr-body.mjs`; on 2026-12-01 a
 * fold round on #5841 pushed a red-linting body live between two edits.
 * Every case here runs the scaffold through the real entry `run` and judges
 * the body with the real lint entry `lintLocalPrBody` (what `--lint-local`
 * runs), so a drifted section reds here, never as a round of lint fixes.
 *
 * Git is injected, as in `bot-refresh-pr-body-lint.test.ts`: no real spawn.
 * The fake answers the three reads the script makes (`--name-status -z`,
 * `--numstat -z`, `-U0`) with the byte shape git prints for them.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { lintLocalPrBody } from "../../scripts/check-pr-body.mjs";
import { loadCoverageMap } from "../../scripts/lib/tla-coverage.mjs";
import {
	parseChangedList,
	renderOutline,
	run,
} from "../../scripts/pr-body-sections.mjs";

// The classification runs against the real checked-in map, so the fixtures
// exercise the map's own rows: clients/installer/index.ts and
// clients/actionable-warnings.ts are plain file-locks rows,
// clients/safe-spawn.ts is unmodelled, and index.ts is anchored.
const REAL_MAP = loadCoverageMap(resolve(import.meta.dirname, "../.."));

interface Fixture {
	path: string;
	status?: "A" | "M" | "D";
	lines?: string[];
	removed?: number;
}

const ROOT = "/work/pr-5861";

const postImage = (file: Fixture) =>
	`${(file.lines ?? ["export const x = 1;"]).join("\n")}\n`;

const nameStatus = (files: Fixture[]) =>
	files.map((file) => `${file.status ?? "M"}\0${file.path}\0`).join("");
const numstat = (files: Fixture[]) =>
	files
		.map(
			(file) =>
				`${(file.lines ?? ["x"]).length}\t${file.removed ?? 0}\t${file.path}\0`,
		)
		.join("");
// The unified diff the lint reads: each file adds its whole post-image.
const unified = (files: Fixture[]) =>
	files
		.filter((file) => file.status !== "D")
		.map((file) => {
			const lines = file.lines ?? ["export const x = 1;"];
			return `diff --git a/${file.path} b/${file.path}\n--- a/${file.path}\n+++ b/${file.path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}\n`;
		})
		.join("");

function fakeGit(files: Fixture[]) {
	return (args: string[]): string => {
		if (args.includes("--name-status")) return nameStatus(files);
		if (args.includes("--numstat")) return numstat(files);
		if (args.includes("-U0")) {
			const named = new Set(args.slice(args.indexOf("--") + 1));
			return unified(files.filter((file) => named.has(file.path)));
		}
		throw new Error(`unexpected git call: ${args.join(" ")}`);
	};
}

function scaffold(
	files: Fixture[],
	{
		flags = [] as string[],
		reads = {} as Record<string, string>,
		readMap = (): unknown => REAL_MAP,
	}: {
		flags?: string[];
		reads?: Record<string, string>;
		readMap?: () => unknown;
	} = {},
) {
	let body = "";
	const errors: string[] = [];
	const code = run(["--base", "origin/master", ...flags], {
		git: fakeGit(files),
		cwd: ROOT,
		readMap,
		readFile: (path: string) => {
			if (!(path in reads)) throw new Error(`no such file: ${path}`);
			return reads[path];
		},
		out: (text: string) => {
			body += text;
		},
		err: (text: string) => errors.push(text),
	});
	return { code, body, errors };
}

function lint(body: string, files: Fixture[], title: string) {
	const diff = unified(files);
	// Every other git read throws: the lint then walks tests/ in process.
	// `ls-files` answers with the fixture's own tests, standing for the head tree
	// the cited paths are read against.
	const git = ((args: string[]) => {
		if (args[0] === "diff") return diff;
		if (args[0] === "ls-files")
			return args.includes("--others")
				? ""
				: files
						.filter((file) => file.path.startsWith("tests/"))
						.map((file) => file.path)
						.join("\n");
		throw new Error("git is not available in this test");
	}) as never;
	return lintLocalPrBody(body, process.cwd(), git, {
		title,
		headFiles: new Map(files.map((file) => [file.path, postImage(file)])),
		// Each fixture adds its whole post-image (`@@ -0,0`), so the pre-image an
		// anchored row places removed lines and known symbols in is empty.
		baseFiles: new Map(files.map((file) => [file.path, ""])),
		bugClosing: false,
		bugReferenced: false,
		refsRemainderTrackers: [],
	});
}

const vitestJson = (
	runs: {
		file: string;
		titles: string[];
		passed?: number;
		other?: string[];
	}[],
) =>
	JSON.stringify({
		testResults: runs.map((entry) => ({
			name: `${ROOT}/${entry.file}`,
			status: "failed",
			assertionResults: [
				...entry.titles.map((title) => ({ title, status: "failed" })),
				...Array.from({ length: entry.passed ?? 0 }, (_, i) => ({
					title: `passing ${i}`,
					status: "passed",
				})),
				...(entry.other ?? []).map((status, i) => ({
					title: `${status} ${i}`,
					status,
				})),
			],
		})),
	});

// The judgement sections, as a fixer writes them over the scaffold: each
// `<fill: ...>` marker line is replaced whole, so the test does not copy the
// script's marker text. The three sweep lines are found by their order.
const SWEEP_FILLED = [
	"Shape: #10, an unanswered check read as a negative answer on a delete path.",
	"Search: `grep -n 'fs.rm(' clients/installer/*.ts`: the venv rung was the one deleting on a bare status.",
	"Verdict: stays distributed, because folding onto one seam would relocate its callers.",
	"Alignment: Closed vocabularies",
];
// The template's own Tests paragraph: the line the body lint reads as no
// content, which is what the scaffold writes when no run was given.
const TEMPLATE_TESTS =
	/### Tests\n\n([^\n]+)/.exec(
		readFileSync(".github/PULL_REQUEST_TEMPLATE.md", "utf8"),
	)?.[1] ?? "";
// The template's own Notes bullet, the line the scaffold writes for Notes for
// the reviewer: the lint reads it as no content until a fixer replaces it.
const TEMPLATE_NOTES =
	/## Notes for the reviewer\n\n([^\n]+)/.exec(
		readFileSync(".github/PULL_REQUEST_TEMPLATE.md", "utf8"),
	)?.[1] ?? "";
const TESTS_FILLED = "Control: tests/a.test.ts: no test in this fixture.";
const OBS_FILLED = "none: the diff adds a constant and no failure path.";
const SWEEP_MARKER =
	/^(?:Alignment: )?<fill: (?:the defect shape|the command that lists|what the sweep decided|family names)[^\n]*$/gm;

function fillJudgement(body: string, closes: string) {
	let at = 0;
	return (
		body
			.replace(
				/^<fill: at most three sentences[^\n]*$/m,
				`The scaffold fills the sections.\n\n${closes}`,
			)
			.replace(
				TEMPLATE_NOTES,
				"- The generator never decides a judgement line.",
			)
			.replace(/^### Mutations\n\n<fill:[^\n]*\n\n/m, "")
			.replace(SWEEP_MARKER, () => SWEEP_FILLED[at++])
			.replace(/^<fill: name a record literal[^\n]*$/m, OBS_FILLED)
			.replace(TEMPLATE_TESTS, TESTS_FILLED)
			// The scaffold's TLA+ stub, filled the way a fixer fills it: whole-line
			// replacement with the reason, never a copied marker fragment.
			.replace(/^TLA\+ unaffected: <fill: file-locks[^\n]*$/m, TLA_LINE)
	);
}

// The file list of #5865 (fix(installer): verify the venv's pip before use),
// with stub post-images. Its two new test files declare tests; the rest add one
// declaration-free line each, so row 1 of the body lint owes only those two.
const PR_5865: Fixture[] = [
	{ path: ".changelog/fix-5827-pip-less-venv.md", status: "A", lines: ["- x"] },
	{ path: "clients/degradation-ledger.ts" },
	{ path: "clients/installer/index.ts" },
	// The anchored row. The fixture adds the file whole, a new module skeleton,
	// so the lint gates its whole row (#3878) and the body owes INDEX_LINE.
	{ path: "index.ts", lines: ["const lensToolsReason = 1;"] },
	{ path: "tests/clients/clean-claim-census.json", lines: ["{}"] },
	{ path: "tests/clients/flake-shape-ratchet.test.ts" },
	{
		path: "tests/clients/installer/pip-venv-no-pip-5827.test.ts",
		status: "A",
		lines: [
			'import { it } from "vitest";',
			'it("keeps the shared venv when the pip probe is killed instead of exiting", () => {});',
		],
	},
	{ path: "tests/clients/writers-census-5551.test.ts" },
	{ path: "tests/config/env-path-key-composition-sweep.test.ts" },
	{ path: "tests/config/glossary-synonym-sweep.test.ts" },
	{ path: "tests/config/hook-await-bounds.test.ts" },
	{ path: "tests/config/silent-catch-sweep.test.ts" },
	{
		path: "tests/index-5827-lens-tools-reason.test.ts",
		status: "A",
		lines: [
			'import { it } from "vitest";',
			'it("shows no reason for a failure recorded in a previous session", () => {});',
		],
	},
	{ path: "tests/support/flake-shape-baseline.json", lines: ["{}"] },
	{ path: "tests/support/pi-mock-importers.ts" },
	{ path: "tests/support/session-state-registry.ts" },
	{ path: "vitest.config.ts" },
];
const TITLE_5865 = "fix(installer): verify the venv's pip before use (#5827)";
// The stub run: a red run of the two new test files, as the fixer pastes it.
const RED_5865 = vitestJson([
	{
		file: "tests/clients/installer/pip-venv-no-pip-5827.test.ts",
		titles: [
			"keeps the shared venv when the pip probe is killed instead of exiting",
		],
		passed: 6,
	},
	{
		file: "tests/index-5827-lens-tools-reason.test.ts",
		titles: ["shows no reason for a failure recorded in a previous session"],
		passed: 1,
	},
]);

// The TLA+ declaration a plain file-locks row owes (`clients/installer/index.ts`
// in #5865, `clients/actionable-warnings.ts` below), in its filled form: the
// scaffold writes the stub naming file-locks, and the fixer replaces it with
// this line (#5861 remainder).
const TLA_LINE =
	"TLA+ unaffected: file-locks — the change sits outside the lock path the family models.";
// The declaration the anchored index.ts row owes when the lint gates its whole
// row (#3878): any one family of the row satisfies it.
const INDEX_LINE =
	"TLA+ unaffected: session-lifecycle — the change adds a helper no hook calls.";

describe("a scaffolded body for a real recent PR (#5865) passes the body lint", () => {
	const reads = { "red.json": RED_5865 };
	const flags = ["--tests", "red.json", "--fold-none"];

	// Recurrence: the issue's acceptance. Summary, Notes, the sweep and the
	// residuals are judgement; the TLA+ stub the scaffold writes is filled with
	// its reason. Every other section is the generator's.
	it("with only the judgement sections filled by hand", () => {
		const { code, body, errors } = scaffold(PR_5865, { flags, reads });
		expect(code).toBe(0);
		// index.ts is the anchored row: the scaffold places no hunks, so it
		// yields this note instead of a line, and the lint does the placement.
		expect(errors).toEqual([
			expect.stringContaining("index.ts is an anchored coverage-map row"),
		]);
		const filled = `${fillJudgement(body, "Closes #5827")}\n${INDEX_LINE}\n`;
		expect(lint(filled, PR_5865, TITLE_5865).errors).toEqual([]);
	});

	it("is refused while any judgement stub is left", () => {
		const { body } = scaffold(PR_5865, { flags, reads });
		const errors = lint(
			`${body}\n${TLA_LINE}\n`,
			PR_5865,
			TITLE_5865,
		).errors.join("\n");
		expect(errors).toContain("Summary");
		expect(errors).toContain('"## Class sweep"');
		expect(errors).toContain('"Class sweep" needs exactly one line "Alignment');
	});

	// Recurrence: a fixer who forgets --tests would otherwise pass row 1 with a
	// body that quotes no red for the two new test files.
	it("owes the red-first transcript when --tests is not given", () => {
		const { body } = scaffold(PR_5865, {
			flags: ["--fold-none"],
			reads,
		});
		const errors = lint(
			`${fillJudgement(body, "Closes #5827")}\n${TLA_LINE}\n`,
			PR_5865,
			TITLE_5865,
		).errors.join("\n");
		expect(errors).toContain(
			"tests/clients/installer/pip-venv-no-pip-5827.test.ts adds or edits test declarations",
		);
	});
});

describe("Change outline", () => {
	it("lists each changed file with its status and counts", () => {
		const files = parseChangedList(
			"A\0new.ts\0M\0old.ts\0D\0gone.ts\0",
			"3\t0\tnew.ts\0-\t-\told.ts\0" + "0\t9\tgone.ts\0",
		);
		expect(renderOutline(files)).toBe(
			[
				"- `new.ts`: added (+3 -0)",
				"- `old.ts`: modified (+0 -0)",
				"- gone.ts: deleted (+0 -9)",
			].join("\n"),
		);
	});

	// Recurrence: a backticked `tests/...` path of a deleted file is a missing
	// test reference to the body lint, so a deletion stays plain text.
	it("keeps a deleted test file out of backticks, so the lint reads no missing reference", () => {
		const files: Fixture[] = [
			{ path: "tests/scripts/old-gone.test.ts", status: "D", lines: ["x"] },
			{ path: "docs/pi-lens-fixer.md", lines: ["text"] },
		];
		const { body } = scaffold(files);
		expect(body).toContain("- tests/scripts/old-gone.test.ts: deleted");
		expect(
			lint(body, files, "docs: x (#5861)").errors.join("\n"),
		).not.toContain("test reference is missing");
	});

	// Recurrence: the lint caps visible text at 5000 characters, and a 60-file
	// PR listed one line per file would spend a third of it on the outline.
	it("falls back to one line per directory when the list is long", () => {
		const files: Fixture[] = Array.from({ length: 60 }, (_, i) => ({
			path: `tests/clients/group-${i % 3}/some-long-descriptive-file-name-${i}.test.ts`,
			status: "A" as const,
			lines: ["x", "y"],
		}));
		const outline = renderOutline(
			parseChangedList(nameStatus(files), numstat(files)),
		);
		expect(outline.length).toBeLessThanOrEqual(1500);
		expect(outline.split("\n")).toEqual([
			"- `tests/clients/group-0/`: 20 files (+40 -0)",
			"- `tests/clients/group-1/`: 20 files (+40 -0)",
			"- `tests/clients/group-2/`: 20 files (+40 -0)",
		]);
	});

	// Recurrence: with rename detection on, `git diff --name-status -z` prints
	// `R100\0old\0new\0`, which the two-token reader would split across rows and
	// misread as a path called `old`. The parser reads one path per row, so the
	// script must ask git for none.
	it("asks git for no rename detection and NUL-separated rows", () => {
		const calls: string[][] = [];
		const git = ((args: string[]) => {
			calls.push(args);
			return fakeGit([{ path: "docs/pi-lens-fixer.md" }])(args);
		}) as never;
		run(["--base", "origin/master", "--docs"], {
			git,
			cwd: ROOT,
			readMap: (): unknown => ({ families: [], map: {} }),
			out: () => {},
			err: () => {},
		});
		const reads = calls.filter(
			(args) => args.includes("--name-status") || args.includes("--numstat"),
		);
		expect(reads).toHaveLength(2);
		for (const args of reads) {
			expect(args).toContain("--no-renames");
			expect(args).toContain("-z");
			expect(args).toContain("origin/master...HEAD");
		}
	});

	it("lists a diff with too many directories as one line", () => {
		const files: Fixture[] = Array.from({ length: 200 }, (_, i) => ({
			path: `package-number-${i}/some-long-directory-name/file-${i}.ts`,
			status: "A" as const,
			lines: ["x"],
		}));
		const outline = renderOutline(
			parseChangedList(nameStatus(files), numstat(files)),
		);
		expect(outline).toBe(
			"- 200 files in too many directories to list (+200 -0)",
		);
	});

	it("groups by the first two directories when per-directory lines are still too long", () => {
		const files: Fixture[] = Array.from({ length: 120 }, (_, i) => ({
			path: `tests/package-${i % 4}/deeply/nested/folder-${i}/file-${i}.ts`,
			status: "A" as const,
			lines: ["x"],
		}));
		const outline = renderOutline(
			parseChangedList(nameStatus(files), numstat(files)),
		);
		expect(outline.split("\n")).toEqual(
			[0, 1, 2, 3].map((i) => `- \`tests/package-${i}/\`: 30 files (+30 -0)`),
		);
	});
});

describe("Tests transcript", () => {
	const testFile: Fixture = {
		path: "tests/scripts/new-thing.test.ts",
		status: "A",
		lines: ['it("does the thing", () => {});'],
	};

	it("prints one fence per failing file and a count line per run", () => {
		const reads = {
			"red.json": vitestJson([
				{
					file: testFile.path,
					titles: ["does the thing", "does another"],
					passed: 3,
				},
			]),
		};
		const { body } = scaffold([testFile], {
			flags: ["--tests", "red.json"],
			reads,
		});
		expect(body).toContain(
			`\`\`\`text\n❯ ${testFile.path} (5 tests | 2 failed)\n× does the thing\n× does another\n\`\`\``,
		);
		expect(body).toContain("red.json: 2 failed, 3 passed in 1 file.");
	});

	// Recurrence: each of the 20-line fence cap and the 100-line body budget
	// reds the lint on a many-failure run; the title list is cut with a count.
	it("cuts a long failure list to the fence cap and says how many are cut", () => {
		const titles = Array.from({ length: 30 }, (_, i) => `case ${i}`);
		const reads = { "red.json": vitestJson([{ file: testFile.path, titles }]) };
		const { body } = scaffold([testFile], {
			flags: ["--tests", "red.json"],
			reads,
		});
		const fence = /```text\n([\s\S]*?)\n```/.exec(body)?.[1].split("\n") ?? [];
		expect(fence).toHaveLength(20);
		expect(fence.at(-1)).toBe("... 12 more failed");
		expect(
			lint(
				body.replace(/^<fill: at most three[^\n]*$/m, "Text."),
				[testFile],
				"chore: x (#5861)",
			).errors.join("\n"),
		).not.toContain("code fence");
	});

	// Recurrence: a failing file the fences cannot hold must not vanish from the
	// body without a word; the script names it, and the lint then owes it.
	it("names a failing file that does not fit the code-line budget", () => {
		const failing = Array.from({ length: 8 }, (_, i) => ({
			file: `tests/scripts/many-${i}.test.ts`,
			titles: Array.from({ length: 17 }, (_, n) => `case ${n}`),
		}));
		const files: Fixture[] = failing.map((entry) => ({
			path: entry.file,
			status: "A" as const,
			lines: ['it("x", () => {});'],
		}));
		const { errors, body } = scaffold(files, {
			flags: ["--tests", "red.json"],
			reads: { "red.json": vitestJson(failing) },
		});
		expect(body.match(/^❯ /gm)).toHaveLength(4);
		expect(errors.join("\n")).toContain("4 failing test file(s) did not fit");
		expect(errors.join("\n")).toContain("tests/scripts/many-7.test.ts");
	});

	it("names a changed test file the run does not fail", () => {
		const { errors } = scaffold([testFile], {
			flags: ["--tests", "green.json"],
			reads: { "green.json": JSON.stringify({ testResults: [] }) },
		});
		expect(errors.join("\n")).toContain(
			`${testFile.path}. Each owes a red-first`,
		);
	});

	// Recurrence (review of #5869 F4): the `<fill: ...>` marker in Tests counted
	// as content, so a body that never ran its tests linted clean. The stub is
	// the template's own paragraph, which the lint reads as no content.
	it("writes the template paragraph, which the lint refuses, when no run file is given", () => {
		const { body } = scaffold([testFile]);
		expect(body).toContain(`### Tests\n\n${TEMPLATE_TESTS}\n`);
		const errors = lint(
			fillJudgement(body, "Closes #5861").replace(TESTS_FILLED, TEMPLATE_TESTS),
			[testFile],
			"fix: x (#5861)",
		).errors.join("\n");
		expect(errors).toContain('"## Tests"');
	});

	// Recurrence (review of #5869 F4): an unfilled Mutations stub linted clean
	// even when the diff added a guard; the lint's row 2 names it. The stub is
	// only safe because that row refuses it.
	it("leaves a Mutations stub that the lint refuses once the diff adds a guard", () => {
		const files: Fixture[] = [
			{ path: "clients/some-module.ts", lines: ["if (ready) start();"] },
		];
		const { body } = scaffold(files, { flags: ["--fold-none"] });
		expect(body).toContain("### Mutations\n\n<fill:");
		const filled = fillJudgement(body, "Closes #5861").replace(
			"### Class sweep",
			"### Mutations\n\n<fill: one row>\n\n### Class sweep",
		);
		expect(lint(filled, files, "fix: x (#5861)").errors.join("\n")).toContain(
			"needs a Mutation section naming that file",
		);
	});

	// Recurrence (review of #5869 F5): skipped and todo tests were not counted,
	// so a run that skipped the new tests printed as a clean "N passed".
	it("counts skipped and todo tests in the run line", () => {
		const { body } = scaffold([testFile], {
			flags: ["--tests", "red.json"],
			reads: {
				"red.json": vitestJson([
					{
						file: testFile.path,
						titles: ["does the thing"],
						passed: 2,
						other: ["skipped", "pending", "todo", "todo"],
					},
				]),
			},
		});
		expect(body).toContain(
			"red.json: 1 failed, 2 passed, 2 skipped, 2 todo in 1 file.",
		);
	});

	// Recurrence (CodeRabbit on #5869): a title holding a line break and a fence
	// line broke the red-first fence open, with text outside it.
	it("collapses a title's line breaks, so one title stays one fence line", () => {
		const { body } = scaffold([testFile], {
			flags: ["--tests", "red.json"],
			reads: {
				"red.json": vitestJson([
					{ file: testFile.path, titles: ["first\n```\nsecond\r\nthird"] },
				]),
			},
		});
		const fence = /```text\n([\s\S]*?)\n```\n/.exec(body)?.[1] ?? "";
		expect(fence.split("\n")).toEqual([
			`❯ ${testFile.path} (1 test | 1 failed)`,
			"× first ``` second third",
		]);
	});

	// Recurrence (CodeRabbit on #5869): a content line `++ b/x` of a test file
	// prints as `+++ b/x`, which the reader took for the next file's header and
	// credited the file's later declarations to that name.
	it("reads a content line that looks like a file header as content", () => {
		const git = ((args: string[]) => {
			if (args.includes("-U0"))
				return [
					`diff --git a/${testFile.path} b/${testFile.path}`,
					`--- a/${testFile.path}`,
					`+++ b/${testFile.path}`,
					"@@ -3,0 +4,2 @@",
					"+++ b/tests/other.test.ts",
					'+it("declares", () => {});',
					"",
				].join("\n");
			return fakeGit([testFile])(args);
		}) as never;
		const errors: string[] = [];
		run(["--base", "origin/master", "--tests", "green.json"], {
			git,
			cwd: ROOT,
			readMap: (): unknown => ({ families: [], map: {} }),
			readFile: () => JSON.stringify({ testResults: [] }),
			out: () => {},
			err: (text: string) => errors.push(text),
		});
		expect(errors.join("\n")).toContain(
			`add test declarations and have no failing run in --tests: ${testFile.path}.`,
		);
	});

	it("refuses a file that is not a vitest report", () => {
		const { code, errors } = scaffold([testFile], {
			flags: ["--tests", "bad.json"],
			reads: { "bad.json": "{}" },
		});
		expect(code).toBe(2);
		expect(errors.join("\n")).toContain("not a vitest JSON report");
	});

	// Recurrence: the lint caps a code line at 400 columns; a long title with a
	// pasted assertion would red the body on its own.
	it("clips a long failing title", () => {
		const reads = {
			"red.json": vitestJson([
				{ file: testFile.path, titles: ["t".repeat(500)] },
			]),
		};
		const { body } = scaffold([testFile], {
			flags: ["--tests", "red.json"],
			reads,
		});
		expect(body).toContain(`× ${"t".repeat(199)}…\n`);
	});

	it("refuses a run file it cannot read", () => {
		const { code, errors } = scaffold([testFile], {
			flags: ["--tests", "missing.json"],
		});
		expect(code).toBe(2);
		expect(errors.join("\n")).toContain(
			"cannot read the --tests file missing.json",
		);
	});

	// Recurrence: a test file that failed to load reports no assertion, so a
	// reader of assertion rows alone would show the file as passing.
	it("names a test file that failed to load", () => {
		const reads = {
			"red.json": JSON.stringify({
				testResults: [
					{
						name: `${ROOT}/${testFile.path}`,
						status: "failed",
						assertionResults: [],
					},
				],
			}),
		};
		const { body } = scaffold([testFile], {
			flags: ["--tests", "red.json"],
			reads,
		});
		expect(body).toContain(
			`❯ ${testFile.path} (0 tests | 1 failed)\n× the file failed to load`,
		);
		expect(body).toContain("red.json: 1 failed, 0 passed in 1 file.");
	});
});

describe("Fold check", () => {
	const files: Fixture[] = [{ path: "docs/pi-lens-fixer.md", lines: ["text"] }];
	const candidates = [
		"#5076 issue same-group pr-body-check",
		"  #5833 pr same-file scripts/check-pr-body.mjs",
	].join("\n");
	const foldErrors = (body: string) =>
		lint(
			fillJudgement(body, "Closes #5076\n\nCloses #5833"),
			files,
			"docs: x (#5861)",
		).errors.join("\n");

	it("writes one undecided line per candidate, with its relation inside the marker", () => {
		const { body } = scaffold(files, {
			flags: ["--docs", "--fold", "fold.txt"],
			reads: { "fold.txt": candidates },
		});
		expect(body).toContain(
			"#5076 <fill: decision and reason (issue same-group pr-body-check)>\n#5833 <fill: decision and reason (pr same-file scripts/check-pr-body.mjs)>",
		);
	});

	// Recurrence: #4717. An undecided candidate line must red the lint, even
	// when the body closes the candidate (a `folded` marker would pass there).
	it("is refused until each candidate is decided", () => {
		const { body } = scaffold(files, {
			flags: ["--docs", "--fold", "fold.txt"],
			reads: { "fold.txt": candidates },
		});
		expect(foldErrors(body)).toContain(
			'"## Fold check" must decide each candidate',
		);
		const decided = body
			.replace(/^#5076 <fill:[^\n]*$/m, "#5076 folded: the same seam")
			.replace(/^#5833 <fill:[^\n]*$/m, "#5833 not folded: a different file");
		expect(foldErrors(decided)).not.toContain("Fold check");
	});

	// Recurrence (review of #5869 F3): the relation words sat outside the marker,
	// so replacing only the marker with `not folded` left `(issue same-group x)`
	// for the lint to count as the reason. A decision word alone must not pass.
	it("refuses a decision word with no reason of the fixer's own", () => {
		const { body } = scaffold(files, {
			flags: ["--docs", "--fold", "fold.txt"],
			reads: { "fold.txt": candidates },
		});
		const bare = body
			.replace(/<fill: decision and reason[^>]*>/, "not folded")
			.replace(/<fill: decision and reason[^>]*>/, "not folded");
		expect(foldErrors(bare)).toContain(
			'"## Fold check" must decide each candidate',
		);
	});

	// Recurrence (review of #5869 F2): fold-candidates prints nothing on zero
	// candidates AND nothing on stdout when its gh read fails, so an empty file
	// told the generator nothing. It must not read as a search that found none.
	it("leaves a refused stub for an empty candidate file, never none", () => {
		for (const text of ["", "\n", "  \n\n"]) {
			const { code, body } = scaffold(files, {
				flags: ["--docs", "--fold", "fold.txt"],
				reads: { "fold.txt": text },
			});
			expect(code).toBe(0);
			expect(body).not.toContain("none: fold-candidates");
			expect(body).toContain(
				"### Fold check\n\n<fill: the fold search did not run",
			);
			expect(foldErrors(body)).toContain('"## Fold check"');
		}
	});

	// An explicit flag is the only way to claim the search ran and found none.
	it("says none only for --fold-none, and the lint accepts it", () => {
		const { body } = scaffold(files, { flags: ["--docs", "--fold-none"] });
		expect(body).toContain(
			"### Fold check\n\nnone: fold-candidates ran and listed no candidate for this change.",
		);
		expect(
			lint(fillJudgement(body, "Closes #5861"), files, "docs: x (#5861)")
				.errors,
		).toEqual([]);
	});

	it("exits 2 when --fold and --fold-none are both given", () => {
		const { code, body, errors } = scaffold(files, {
			flags: ["--docs", "--fold", "fold.txt", "--fold-none"],
			reads: { "fold.txt": candidates },
		});
		expect(code).toBe(2);
		expect(body).toBe("");
		expect(errors.join("\n")).toContain("--fold and --fold-none");
	});

	// Recurrence: a missing --fold file was a raw ENOENT stack, not an exit 2.
	it("exits 2 with a message for a candidate file it cannot read", () => {
		const { code, body, errors } = scaffold(files, {
			flags: ["--docs", "--fold", "missing.txt"],
		});
		expect(code).toBe(2);
		expect(body).toBe("");
		expect(errors.join("\n")).toContain(
			"cannot read the --fold file missing.txt",
		);
	});

	// Recurrence: without any fold flag the script has no claim to make, so the
	// lint refuses the marker.
	it("leaves a refused marker when no fold flag is given", () => {
		const { body } = scaffold(files, { flags: ["--docs"] });
		expect(body).toContain(
			"### Fold check\n\n<fill: the fold search did not run",
		);
		expect(foldErrors(body)).toContain('"## Fold check"');
	});

	// Fail closed: a line the parser cannot read is never silently dropped.
	it("exits 2 on a line that is not a candidate", () => {
		const { code, errors } = scaffold(files, {
			flags: ["--docs", "--fold", "fold.txt"],
			reads: {
				"fold.txt":
					"#5076 issue same-group x\nfold-candidates: gh read failed: pr list",
			},
		});
		expect(code).toBe(2);
		expect(errors.join("\n")).toContain("cannot parse the fold candidate line");
	});
});

describe("Observability", () => {
	const SENTENCE = "### Observability\n\nNo new failure path; no record added.";
	const runtimeLine = (line: string): Fixture[] => [
		{ path: "clients/some-module.ts", lines: [line] },
	];

	// Recurrence (review of #5869 F1): the sentence was written when no added
	// line held one of eight tokens, and a swallow in another spelling got it
	// (`.then(() => undefined, ...)`, `.on("error", () => {})`, `??`,
	// `allSettled`), with the lint passing it. The generator knows nothing about
	// a runtime diff, so every runtime diff gets the stub, whatever its lines say.
	it.each([
		["a swallowing then", "p.then(() => undefined, () => undefined);"],
		["an empty error listener", 'child.on("error", () => {});'],
		["a nullish default", 'const name = cfg.name ?? "";'],
		["allSettled", "await Promise.allSettled(jobs);"],
		["a plain constant", "export const limit = 3;"],
		["a catch", "try { run(); } catch {}"],
		["a throw", "throw new Error('x');"],
		["a branch", "if (ready) start();"],
	])("writes the stub for a runtime diff holding %s", (_name, line) => {
		const { body } = scaffold(runtimeLine(line));
		expect(body).not.toContain("No new failure path; no record added.");
		expect(body).toContain("### Observability\n\n<fill: name a record literal");
	});

	it("is refused until the fixer answers", () => {
		const files = runtimeLine("export const limit = 3;");
		const { body } = scaffold(files);
		expect(
			lint(
				fillJudgement(body, "Closes #5861").replace(OBS_FILLED, "<fill: x>"),
				files,
				"fix: x (#5861)",
			).errors.join("\n"),
		).toContain("Observability");
	});

	// Recurrence: a path git quotes never matches its diff header; the stub
	// holds for any runtime path, read or not.
	it("writes the stub for a runtime path git quotes", () => {
		const { body } = scaffold([{ path: 'clients/q"x.ts' }]);
		expect(body).toContain("<fill: name a record literal");
	});

	// Recurrence: a deleted file adds no line, so no failure path.
	it("writes the sentence when the only runtime file is deleted", () => {
		const { body } = scaffold([
			{ path: "clients/old-module.ts", status: "D", lines: ["x"] },
			{ path: "scripts/some-tool.mjs", lines: ["x"] },
		]);
		expect(body).toContain(SENTENCE);
	});

	// The exact sentence is the template's answer for a diff with no runtime
	// file, whatever else the diff holds.
	it.each([
		["a script", { path: "scripts/some-tool.mjs", lines: ["if (x) y();"] }],
		["a test", { path: "tests/a.test.ts", lines: ["throw new Error('x');"] }],
		["a doc", { path: "docs/pi-lens-fixer.md", lines: ["text"] }],
		["a declaration file", { path: "clients/some-module.d.ts", lines: ["x"] }],
	])("writes the sentence for a diff holding only %s", (_name, file) => {
		expect(scaffold([file as Fixture]).body).toContain(SENTENCE);
	});
});

describe("docs-only defaults", () => {
	const files: Fixture[] = [
		{ path: "docs/pi-lens-fixer.md", lines: ["text"] },
		{ path: ".changelog/x.md", status: "A", lines: ["- x"] },
	];

	it("fills Tests, Class sweep, Alignment and Observability", () => {
		const { code, body } = scaffold(files, {
			flags: ["--docs", "--fold-none"],
		});
		expect(code).toBe(0);
		expect(body).toContain(
			"Docs only: 2 files changed, no test file among them.",
		);
		expect(body).toContain(
			"### Class sweep\n\nnone: docs only, no runtime code.\n\nAlignment: none: docs only, no runtime code.",
		);
		expect(body).not.toContain("### Mutations");
		const filled = body
			.replace(
				/^<fill: at most three[^\n]*$/m,
				"A docs change.\n\nCloses #5861",
			)
			.replace(TEMPLATE_NOTES, "- Docs only.");
		expect(lint(filled, files, "docs: x (#5861)").errors).toEqual([]);
	});

	// Recurrence (Greptile P2 on #5869, PRRT_kwDORt8rec69-3iW): the Notes stub
	// was a `<fill>` bullet, which the lint counts as content, so a docs-only
	// body with only its Summary written linted clean. The stub is the
	// template's own bullet, which the lint reads as no content.
	it("refuses a docs-only body whose Notes stub is left", () => {
		const { body } = scaffold(files, { flags: ["--docs", "--fold-none"] });
		const summaryOnly = body.replace(
			/^<fill: at most three[^\n]*$/m,
			"A docs change.\n\nCloses #5861",
		);
		expect(
			lint(summaryOnly, files, "docs: x (#5861)").errors.join("\n"),
		).toContain(
			'has no content before the next heading "## Notes for the reviewer"',
		);
	});

	// Recurrence: pr-create.sh's `--docs` pre-fill trusted the flag, so a
	// mislabelled code PR got a class sweep of `none:`. The flag is checked
	// against the diff's own paths.
	it("refuses --docs over a diff that holds code", () => {
		const { code, body, errors } = scaffold(
			[...files, { path: "clients/some-module.ts" }],
			{ flags: ["--docs", "--fold-none"] },
		);
		expect(code).toBe(2);
		expect(body).toBe("");
		expect(errors.join("\n")).toContain(
			"--docs given but the diff is not docs only",
		);
	});
});

describe("class sweep and Alignment stubs", () => {
	// Recurrence: a `none:` default for a code PR is what the lint refuses for
	// runtime code; the stub is refused for every part still unfilled.
	it("are refused one by one until filled", () => {
		const files: Fixture[] = [{ path: "clients/some-module.ts" }];
		const { body } = scaffold(files, {
			flags: ["--fold-none"],
		});
		const base = fillJudgement(body, "Closes #5861");
		expect(lint(base, files, "fix: x (#5861)").errors).toEqual([]);
		for (const line of SWEEP_FILLED) {
			const open = base.replace(line, "<fill: x>");
			expect(
				lint(open, files, "fix: x (#5861)").errors.length,
				line,
			).toBeGreaterThan(0);
		}
	});
});

describe("TLA+ unaffected line", () => {
	// The real checked-in coverage map decides these: clients/actionable-warnings.ts
	// is a plain row mapped to file-locks (an unmet row gates),
	// clients/safe-spawn.ts is unmodelled, index.ts is the anchored row the lint
	// gates on hunk placement, and formal/file-locks/ holds the family's models.
	const mapped: Fixture[] = [
		{ path: "clients/actionable-warnings.ts", lines: ["export const x = 1;"] },
	];

	// Recurrence (#5861 remainder): a fixer hand-wrote the unaffected line and
	// could name a family the diff never gates on. An unmapped diff owes none.
	it("writes no TLA+ line for a diff the map leaves unmapped", () => {
		const files: Fixture[] = [
			{ path: "docs/pi-lens-fixer.md", lines: ["text"] },
			{ path: "scripts/some-tool.mjs", lines: ["if (x) y();"] },
		];
		const { code, body, errors } = scaffold(files, { flags: ["--fold-none"] });
		expect(code).toBe(0);
		expect(body).toContain("## Change outline");
		expect(body).not.toContain("TLA+ unaffected");
		expect(errors.join("\n")).not.toContain("TLA+");
	});

	it("writes the refused stub naming the family for a mapped file", () => {
		const { body, errors } = scaffold(mapped, { flags: ["--fold-none"] });
		expect(body).toMatch(/^TLA\+ unaffected: <fill: file-locks/m);
		expect(errors).toEqual([]);
		// The stub is no answer: the lint still demands the line until it is
		// filled, and its error names the family the scaffold named.
		expect(lint(body, mapped, "fix: x (#5827)").errors.join("\n")).toContain(
			"is modelled by formal/file-locks/",
		);
	});

	it("passes the lint once the stub's reason is filled", () => {
		const { body } = scaffold(mapped, { flags: ["--fold-none"] });
		const filled = fillJudgement(body, "Closes #5827").replace(
			/^TLA\+ unaffected: <fill: file-locks[^\n]*$/m,
			TLA_LINE,
		);
		expect(filled).toContain(TLA_LINE);
		expect(lint(filled, mapped, "fix: x (#5827)").errors).toEqual([]);
	});

	it("writes one stub in a mixed diff, only for the mapped file", () => {
		const files: Fixture[] = [
			...mapped,
			{ path: "docs/pi-lens-fixer.md", lines: ["text"] },
		];
		const { body } = scaffold(files, { flags: ["--fold-none"] });
		expect(body.match(/^TLA\+ unaffected: <fill: file-locks/gm)).toHaveLength(
			1,
		);
	});

	// Two rows with the same family list (session-event-guard.ts and turn-summary.ts)
	// owe one declaration, not two identical lines.
	it("writes one stub when two unmet rows name the same families", () => {
		const files: Fixture[] = [
			{ path: "clients/session-event-guard.ts", lines: ["x"] },
			{ path: "clients/turn-summary.ts", lines: ["x"] },
		];
		const { body } = scaffold(files, { flags: ["--fold-none"] });
		expect(
			body.match(/^TLA\+ unaffected: <fill: session-lifecycle/gm),
		).toHaveLength(1);
	});

	// The lint's error names list[0]; the stub names the same family, and a
	// two-family row says any listed family satisfies the gate.
	it("names each unmet row's own family", () => {
		const files: Fixture[] = [
			...mapped,
			{ path: "clients/read-guard-branch.ts", lines: ["x"] },
		];
		const { body } = scaffold(files, { flags: ["--fold-none"] });
		expect(body).toMatch(/^TLA\+ unaffected: <fill: file-locks[^\n]*$/m);
		expect(body).toMatch(/^TLA\+ unaffected: <fill: read-guard[^\n]*$/m);
		expect(body).toContain("read-guard, session-lifecycle");
	});

	it("writes no line when the diff also moves the family's model", () => {
		const files: Fixture[] = [
			...mapped,
			{ path: "formal/file-locks/Locks.cfg", lines: ["x"] },
		];
		const { body } = scaffold(files, { flags: ["--fold-none"] });
		expect(body).not.toContain("TLA+ unaffected");
		expect(
			lint(fillJudgement(body, "Closes #5827"), files, "fix: x (#5827)").errors,
		).toEqual([]);
	});

	// The lint prints the same advisory as a ::notice; the scaffold relays it
	// so the fixer sees the gap without a round of lint fixes.
	it("notes an unmodelled row instead of writing a line", () => {
		const files: Fixture[] = [{ path: "clients/safe-spawn.ts", lines: ["x"] }];
		const { body, errors } = scaffold(files, { flags: ["--fold-none"] });
		expect(body).not.toContain("TLA+ unaffected");
		expect(errors.join("\n")).toContain(
			"TLA+ unmodelled: clients/safe-spawn.ts",
		);
	});

	// Fail closed: the anchored row's gate depends on the lifecycle hook the
	// changed hunk lands in, which the scaffold cannot place. It never claims
	// unaffected; it says what it yields and leaves the judgement to the lint.
	it("notes the anchored row instead of claiming unaffected", () => {
		const files: Fixture[] = [{ path: "index.ts", lines: ["const x = 1;"] }];
		const { body, errors } = scaffold(files, { flags: ["--fold-none"] });
		expect(body).not.toContain("TLA+ unaffected");
		expect(errors.join("\n")).toContain("anchored coverage-map row");
		// The lint does judge the change: a new module-scope binding gates the
		// whole row (#3878), and one declaration naming a row family clears it.
		const filled = fillJudgement(body, "Closes #5861");
		expect(lint(filled, files, "fix: x (#5861)").errors).toEqual([
			expect.stringContaining("Changed file index.ts is modelled by"),
		]);
		expect(
			lint(`${filled}\n${INDEX_LINE}\n`, files, "fix: x (#5861)").errors,
		).toEqual([]);
	});

	// Fail closed: an unreadable map must never read as a clean classification.
	it("exits 2 when the coverage map cannot be read", () => {
		const { code, body, errors } = scaffold(mapped, {
			flags: ["--fold-none"],
			readMap: () => {
				throw new Error("cannot read formal/coverage-map.json: ENOENT");
			},
		});
		expect(code).toBe(2);
		expect(body).toBe("");
		expect(errors.join("\n")).toContain("TLA+ coverage map unavailable");
	});

	// Fail closed: a row the map cannot classify never yields a silent pass.
	it("exits 2 for a map row it cannot classify", () => {
		const cases: [unknown, string][] = [
			["bogus", 'is neither "unmodelled" nor a family list'],
			[["ghost"], "unknown family ghost"],
		];
		for (const [row, message] of cases) {
			const { code, body, errors } = scaffold(mapped, {
				flags: ["--fold-none"],
				readMap: () => ({
					families: ["file-locks"],
					map: { "clients/actionable-warnings.ts": row },
				}),
			});
			expect(code, message).toBe(2);
			expect(body, message).toBe("");
			expect(errors.join("\n"), message).toContain(message);
		}
	});
});

describe("usage errors", () => {
	const files: Fixture[] = [{ path: "docs/pi-lens-fixer.md", lines: ["text"] }];

	// Recurrence: a `--base` that starts with a dash reaches git as an option,
	// and a flag swallowed as another flag's value hides the missing value.
	it("exits 2 for a malformed command line", () => {
		const cases: [string[], string][] = [
			[[], "usage: pr-body-sections.mjs"],
			[["--base"], "--base requires a value"],
			[["--base", "--docs"], "--base requires a value"],
			[["--base", "-x"], "--base is not a revision"],
			[["--base", "origin/master", "--wat"], "unknown argument: --wat"],
		];
		for (const [argv, message] of cases) {
			const errors: string[] = [];
			const code = run(argv, {
				git: fakeGit(files),
				err: (text: string) => errors.push(text),
				out: () => {},
			});
			expect(code, argv.join(" ")).toBe(2);
			expect(errors.join("\n"), argv.join(" ")).toContain(message);
		}
	});

	it("exits 2 when git cannot diff the range", () => {
		const errors: string[] = [];
		const code = run(["--base", "nope"], {
			git: (() => {
				throw new Error("fatal: bad revision 'nope...HEAD'");
			}) as never,
			err: (text: string) => errors.push(text),
			out: () => {},
		});
		expect(code).toBe(2);
		expect(errors.join("\n")).toContain("cannot diff nope...HEAD");
	});

	// Recurrence: an empty diff would print a body with an empty outline that
	// reads as complete; the lint compares against origin/master...HEAD too.
	it("exits 2 for an empty diff", () => {
		const { code, errors } = scaffold([]);
		expect(code).toBe(2);
		expect(errors.join("\n")).toContain("changes no file");
	});
});
