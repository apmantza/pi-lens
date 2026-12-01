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
import { describe, expect, it } from "vitest";
import { lintLocalPrBody } from "../../scripts/check-pr-body.mjs";
import {
	parseChangedList,
	renderOutline,
	run,
} from "../../scripts/pr-body-sections.mjs";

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
	}: { flags?: string[]; reads?: Record<string, string> } = {},
) {
	let body = "";
	const errors: string[] = [];
	const code = run(["--base", "origin/master", ...flags], {
		git: fakeGit(files),
		cwd: ROOT,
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
		bugClosing: false,
		bugReferenced: false,
		refsRemainderTrackers: [],
	});
}

const vitestJson = (
	runs: { file: string; titles: string[]; passed?: number }[],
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
const SWEEP_MARKER =
	/^(?:Alignment: )?<fill: (?:the defect shape|the command that lists|what the sweep decided|family names)[^\n]*$/gm;

function fillJudgement(body: string, closes: string) {
	let at = 0;
	return body
		.replace(
			/^<fill: at most three sentences[^\n]*$/m,
			`The scaffold fills the sections.\n\n${closes}`,
		)
		.replace(
			/^- <fill: decisions and risks[^\n]*$/m,
			"- The generator never decides a judgement line.",
		)
		.replace(/^### Mutations\n\n<fill:[^\n]*\n\n/m, "")
		.replace(SWEEP_MARKER, () => SWEEP_FILLED[at++]);
}

// The file list of #5865 (fix(installer): verify the venv's pip before use),
// with stub post-images. Its two new test files declare tests; the rest add one
// declaration-free line each, so row 1 of the body lint owes only those two.
const PR_5865: Fixture[] = [
	{ path: ".changelog/fix-5827-pip-less-venv.md", status: "A", lines: ["- x"] },
	{ path: "clients/degradation-ledger.ts" },
	{ path: "clients/installer/index.ts" },
	{ path: "index.ts" },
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
const NO_CANDIDATES = "";

// What a fixer adds by hand besides the scaffold: the TLA+ declaration the
// coverage map owes for `clients/installer/index.ts`. It is not a scaffolded
// section (the lint names the family it wants).
const TLA_LINE =
	"TLA+ unaffected: file-locks — the change sits in the pip strategy ladder, not the install-lock path the family models.";

describe("a scaffolded body for a real recent PR (#5865) passes the body lint", () => {
	const reads = { "red.json": RED_5865, "fold.txt": NO_CANDIDATES };
	const flags = ["--tests", "red.json", "--fold", "fold.txt"];

	// Recurrence: the issue's acceptance. Summary, Notes, the sweep and the
	// residuals are judgement; the TLA+ line is hand-written because the lint
	// names the family it owes. Every other section is the generator's.
	it("with only the judgement sections filled by hand", () => {
		const { code, body, errors } = scaffold(PR_5865, { flags, reads });
		expect(code).toBe(0);
		expect(errors).toEqual([]);
		const filled = `${fillJudgement(body, "Closes #5827")}\n${TLA_LINE}\n`;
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
			flags: ["--fold", "fold.txt"],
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

	// Recurrence: a Tests section that claims no run at all reads as content to
	// the lint, so the marker names the flag the fixer must pass.
	it("leaves a marker when no run file is given", () => {
		const { body } = scaffold([testFile]);
		expect(body).toContain("--reporter=json --outputFile=<file>");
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

	it("writes one undecided line per candidate, with its relation", () => {
		const { body } = scaffold(files, {
			flags: ["--docs", "--fold", "fold.txt"],
			reads: { "fold.txt": candidates },
		});
		expect(body).toContain(
			"#5076 <fill: decision and reason> (issue same-group pr-body-check)\n#5833 <fill: decision and reason> (pr same-file scripts/check-pr-body.mjs)",
		);
	});

	// Recurrence: #4717. An undecided candidate line must red the lint, even
	// when the body closes the candidate (a `folded` marker would pass there).
	it("is refused until each candidate is decided", () => {
		const { body } = scaffold(files, {
			flags: ["--docs", "--fold", "fold.txt"],
			reads: { "fold.txt": candidates },
		});
		const open = fillJudgement(body, "Closes #5076\n\nCloses #5833");
		const errors = lint(open, files, "docs: x (#5861)").errors.join("\n");
		expect(errors).toContain('"## Fold check" must decide each candidate');
		const decided = open
			.replace(
				"<fill: decision and reason> (issue",
				"folded: the same seam (issue",
			)
			.replace(
				"<fill: decision and reason> (pr",
				"not folded: a different file (pr",
			);
		expect(
			lint(decided, files, "docs: x (#5861)").errors.join("\n"),
		).not.toContain("Fold check");
	});

	it("says none for an empty candidate file, and the lint accepts it", () => {
		const { body } = scaffold(files, {
			flags: ["--docs", "--fold", "fold.txt"],
			reads: { "fold.txt": "\n" },
		});
		expect(body).toContain(
			"none: fold-candidates listed no candidate for this change.",
		);
		expect(
			lint(fillJudgement(body, "Closes #5861"), files, "docs: x (#5861)")
				.errors,
		).toEqual([]);
	});

	// Recurrence: "none" is a claim the search ran. Without a candidate file the
	// script has no such claim to make, so the lint refuses the marker.
	it("leaves a refused marker when no candidate file is given", () => {
		const { body } = scaffold(files, { flags: ["--docs"] });
		expect(body).toContain("pass the fold-candidates output file as --fold");
		expect(
			lint(
				fillJudgement(body, "Closes #5861"),
				files,
				"docs: x (#5861)",
			).errors.join("\n"),
		).toContain('"## Fold check"');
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
	const runtimeLine = (line: string): Fixture[] => [
		{ path: "clients/some-module.ts", lines: [line] },
	];

	it("writes the no-record sentence for an added line with no failure token", () => {
		const files = runtimeLine("export const limit = 3;");
		const { body } = scaffold(files);
		expect(body).toContain(
			"### Observability\n\nNo new failure path; no record added.",
		);
	});

	// Recurrence: the scaffold must never assert "no failure path" for a diff
	// the lint reads as one. Each token the lint counts withholds the sentence,
	// and the lint itself still refuses the sentence on that diff, which pins
	// that the withholding is needed and not only cautious.
	it.each([
		["catch", "try { run(); } catch {}"],
		["throw", "throw new Error('x');"],
		["return null", "return null;"],
		["recordDegradationOnce", "recordDegradationOnce({ kind: 'k' });"],
	])("withholds the sentence for %s", (_token, line) => {
		const files = runtimeLine(line);
		const { body } = scaffold(files);
		expect(body).not.toContain("No new failure path; no record added.");
		expect(body).toContain("### Observability\n\n<fill: name a record literal");
		const forced = body.replace(
			/<fill: name a record literal[^\n]*/,
			"No new failure path; no record added.",
		);
		expect(
			lint(
				fillJudgement(forced, "Closes #5861"),
				files,
				"fix: x (#5861)",
			).errors.join("\n"),
		).toContain("Observability");
	});

	it.each([
		["if", "if (ready) start();"],
		["else", "} else {"],
		["switch", "switch (kind) {"],
		["case", "case 3:"],
	])(
		"withholds the sentence for a seam decision branch (%s)",
		(_name, line) => {
			const { body } = scaffold(runtimeLine(line));
			expect(body).toContain("<fill: name a record literal");
		},
	);

	// Recurrence: a path git quotes (a double quote or backslash survives
	// `core.quotePath=false`) never matches its diff header. A runtime file
	// whose added lines were not read is unknown, and unknown never reads as
	// "no failure path".
	it("withholds the sentence when a runtime file's added lines were not read", () => {
		const git = ((args: string[]) => {
			if (args.includes("-U0"))
				return 'diff --git "a/clients/q\\"x.ts" "b/clients/q\\"x.ts"\n+++ "b/clients/q\\"x.ts"\n+throw new Error("x");\n';
			return fakeGit([{ path: 'clients/q"x.ts' }])(args);
		}) as never;
		let body = "";
		run(["--base", "origin/master"], {
			git,
			cwd: ROOT,
			out: (text: string) => {
				body += text;
			},
			err: () => {},
		});
		expect(body).toContain("<fill: name a record literal");
	});

	// Recurrence: the lint reads the added lines of a runtime file, and a
	// deleted file adds none. Its absent diff entry must not read as "unread".
	it("writes the sentence when the only runtime file is deleted", () => {
		const { body } = scaffold([
			{ path: "clients/old-module.ts", status: "D", lines: ["x"] },
			{ path: "scripts/some-tool.mjs", lines: ["x"] },
		]);
		expect(body).toContain(
			"### Observability\n\nNo new failure path; no record added.",
		);
	});

	// Recurrence: the exact sentence is the template's answer for a diff with no
	// runtime file, whatever else the diff holds.
	it("writes the sentence for a diff with no runtime file", () => {
		const { body } = scaffold([
			{ path: "scripts/some-tool.mjs", lines: ["if (x) y();"] },
		]);
		expect(body).toContain(
			"### Observability\n\nNo new failure path; no record added.",
		);
	});
});

describe("docs-only defaults", () => {
	const files: Fixture[] = [
		{ path: "docs/pi-lens-fixer.md", lines: ["text"] },
		{ path: ".changelog/x.md", status: "A", lines: ["- x"] },
	];

	it("fills Tests, Class sweep, Alignment and Observability", () => {
		const { code, body } = scaffold(files, {
			flags: ["--docs", "--fold", "fold.txt"],
			reads: { "fold.txt": "" },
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
			.replace(/^- <fill: decisions[^\n]*$/m, "- Docs only.");
		expect(lint(filled, files, "docs: x (#5861)").errors).toEqual([]);
	});

	// Recurrence: pr-create.sh's `--docs` pre-fill trusted the flag, so a
	// mislabelled code PR got a class sweep of `none:`. The flag is checked
	// against the diff's own paths.
	it("refuses --docs over a diff that holds code", () => {
		const { code, body, errors } = scaffold(
			[...files, { path: "clients/some-module.ts" }],
			{ flags: ["--docs", "--fold", "fold.txt"], reads: { "fold.txt": "" } },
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
			flags: ["--fold", "fold.txt"],
			reads: { "fold.txt": "" },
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
