#!/usr/bin/env node
/**
 * scripts/pr-body-sections.mjs (#5861)
 *
 *   node scripts/pr-body-sections.mjs --base <ref> [--tests <vitest-json>]...
 *     [--fold <fold-candidates-output-file> | --fold-none] [--docs]
 *
 * Prints a PR body skeleton in the shape of `.github/PULL_REQUEST_TEMPLATE.md`
 * with every mechanical section filled from what git and the run files know:
 *
 *   Change outline  the changed-file list of `<ref>...HEAD`, the range
 *                   `check-pr-body.mjs --lint-local` judges
 *   Tests           one red-first fence per failing test file of each
 *                   `vitest --reporter=json` file, and a count line per file;
 *                   the template's own paragraph, which the lint refuses,
 *                   when no run was given
 *   Fold check      one line per candidate of the `--fold` file; `none:` only
 *                   for `--fold-none`, the fixer's statement that the search
 *                   ran clean (fold-candidates prints nothing for zero
 *                   candidates, and nothing on stdout when a `gh` read failed,
 *                   so an empty file proves nothing); a stub otherwise
 *   Observability   the exact no-record sentence for a diff with no runtime
 *                   file, else a stub: the generator cannot know that a
 *                   runtime diff holds no failure path
 *   TLA+ unaffected one refused stub per coverage-map row the diff gates on
 *                   (#5861 remainder), naming the family the lint's own error
 *                   names; nothing for a satisfied, unmapped or unmodelled
 *                   row, and the row's advisory on stderr instead
 *   Class sweep     `none:` and its Alignment line for a `--docs` PR
 *
 * Every judgement stays a `<fill: ...>` marker that the body lint refuses
 * or `pr-create.sh` can grep for: Summary, each fold decision, the class-sweep
 * shape, search and verdict, the Alignment line, the Observability answer for
 * runtime code and the mutation rows. Notes for the reviewer and Tests are the
 * template's own paragraphs instead, because a `<fill>` line counts as content
 * to the lint and an unchanged template line does not. The linter is the only
 * judge. Nothing here relaxes it.
 *
 * It fails closed. An unreadable base, an empty diff, a `--docs` run over a
 * code diff, an unreadable fold file, a fold line it cannot parse and a
 * coverage map it cannot read or classify each exit 2 with a message, never a
 * partial body that reads as complete. A line it writes as a pass is a line it
 * knows to be true; anything else is a stub.
 */

import { readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyChangedFiles } from "./ci-changed-files.mjs";
import { gitExecFileSync } from "./lib/git-fixture-env.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { classifyTlaCoverage, loadCoverageMap } from "./lib/tla-coverage.mjs";

// The visible-text budget the lint charges is 5000 characters; the outline
// takes at most this share, then falls back to one line per directory.
const OUTLINE_MAX_CHARS = 1500;
// The lint caps one fence at 20 lines and the whole body at 100 code lines.
const FENCE_MAX_LINES = 20;
const BODY_MAX_CODE_LINES = 80;
const TITLE_MAX_CHARS = 200;

const NO_RECORD = "No new failure path; no record added.";
const DOCS_ONLY = "docs only, no runtime code.";
const FOOTER =
	"🤖 Generated with [Claude Code](https://claude.com/claude-code)";

// The lint's own runtime scope for Observability
// (`isRuntimeObservabilityPath` in check-pr-body.mjs).
const RUNTIME_PATH =
	/^(?:index\.ts|(?:clients|tools|mcp)\/(?!.*(?:__tests__\/|\.test\.[^/]+$|\.d\.m?ts$)).+)$/;
// The template the lint reads its placeholder lines from.
const TEMPLATE_FILE = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	".github/PULL_REQUEST_TEMPLATE.md",
);
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
// The lint's row 1 owes a transcript for a new `it(` or `test(` line. This
// reads the added lines raw, a superset, so only the note may over-report.
const DECLARATION = /(?<![\w$.])(?:it|test)\b[^\n;]*?\(/;

class UsageError extends Error {}

/**
 * @param {string[]} argv
 * @returns {{ base: string, tests: string[], fold: string | null, foldNone: boolean, docs: boolean }}
 */
export function parseArgs(argv) {
	const options = {
		base: "",
		tests: [],
		fold: null,
		foldNone: false,
		docs: false,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i];
		if (flag === "--docs") {
			options.docs = true;
			continue;
		}
		if (flag === "--fold-none") {
			options.foldNone = true;
			continue;
		}
		if (flag !== "--base" && flag !== "--tests" && flag !== "--fold")
			throw new UsageError(`unknown argument: ${flag}`);
		const value = argv[i + 1];
		if (!value || value.startsWith("--"))
			throw new UsageError(`${flag} requires a value`);
		i += 1;
		if (flag === "--base") options.base = value;
		else if (flag === "--fold") options.fold = value;
		else options.tests.push(value);
	}
	if (!options.base)
		throw new UsageError(
			"usage: pr-body-sections.mjs --base <ref> [--tests <vitest-json>]... [--fold <file> | --fold-none] [--docs]",
		);
	if (options.fold && options.foldNone)
		throw new UsageError("--fold and --fold-none exclude each other");
	// A leading dash would reach git as an option, not a revision.
	if (options.base.startsWith("-"))
		throw new UsageError(`--base is not a revision: ${options.base}`);
	return options;
}

/**
 * The `git diff --name-status -z` and `--numstat -z` outputs of one range,
 * with renames split into a delete and an add so each row has one path.
 *
 * @returns {{ path: string, status: "added" | "modified" | "deleted", added: number, removed: number }[]}
 */
export function parseChangedList(nameStatus, numstat) {
	const counts = new Map();
	for (const entry of numstat.split("\0")) {
		const match = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(entry);
		if (match)
			counts.set(match[3], {
				added: match[1] === "-" ? 0 : Number(match[1]),
				removed: match[2] === "-" ? 0 : Number(match[2]),
			});
	}
	const tokens = nameStatus.split("\0").filter(Boolean);
	const files = [];
	for (let i = 0; i + 1 < tokens.length; i += 2) {
		const code = tokens[i][0];
		const path = tokens[i + 1];
		const status =
			code === "A" ? "added" : code === "D" ? "deleted" : "modified";
		files.push({
			path,
			status,
			...(counts.get(path) ?? { added: 0, removed: 0 }),
		});
	}
	return files;
}

function counts(files) {
	const added = files.reduce((sum, file) => sum + file.added, 0);
	const removed = files.reduce((sum, file) => sum + file.removed, 0);
	return `+${added} -${removed}`;
}

function outlineLine(label, files) {
	return `- ${label}: ${files.length === 1 ? files[0].status : `${files.length} files`} (${counts(files)})`;
}

// A deleted path is not in the committed tree, so the body lint would read a
// backticked `tests/...` path of it as a missing test reference. It stays plain.
function pathLabel(file) {
	return file.status === "deleted" ? file.path : `\`${file.path}\``;
}

/**
 * The change outline: one line per file, then per directory at three depths,
 * then one line for the whole diff, whichever first fits the character budget.
 */
export function renderOutline(files) {
	const perFile = files
		.map((file) => outlineLine(pathLabel(file), [file]))
		.join("\n");
	if (perFile.length <= OUTLINE_MAX_CHARS) return perFile;
	for (const depth of [Infinity, 2, 1]) {
		const groups = new Map();
		for (const file of files) {
			const dirs = file.path.split("/").slice(0, -1);
			const key = dirs.length ? `${dirs.slice(0, depth).join("/")}/` : "./";
			groups.set(key, [...(groups.get(key) ?? []), file]);
		}
		const text = [...groups]
			.map(([dir, group]) => outlineLine(`\`${dir}\``, group))
			.join("\n");
		if (text.length <= OUTLINE_MAX_CHARS) return text;
	}
	return `- ${files.length} files in too many directories to list (${counts(files)})`;
}

// One title is one fence line: a line break would end the fence early.
const clip = (raw) => {
	const text = raw.replace(/\s+/g, " ").trim();
	return text.length > TITLE_MAX_CHARS
		? `${text.slice(0, TITLE_MAX_CHARS - 1)}…`
		: text;
};

/**
 * @param {unknown} json one parsed `vitest --reporter=json` file
 * @param {string} root the checkout the run was made in
 * @returns {{ summary: string, failing: { file: string, tests: number, titles: string[] }[] }}
 */
export function summarizeRun(json, root) {
	const results = Array.isArray(json?.testResults) ? json.testResults : null;
	if (!results)
		throw new UsageError("a --tests file is not a vitest JSON report");
	const failing = [];
	let failed = 0;
	let passed = 0;
	let skipped = 0;
	let todo = 0;
	for (const result of results) {
		const titles = [];
		for (const assertion of result.assertionResults ?? []) {
			if (assertion.status === "failed") {
				failed += 1;
				titles.push(clip(String(assertion.title)));
			} else if (assertion.status === "passed") passed += 1;
			else if (assertion.status === "todo") todo += 1;
			else skipped += 1;
		}
		// A file that failed to load has no assertion; it still names a failure.
		const unloaded = result.status === "failed" && titles.length === 0;
		if (!titles.length && !unloaded) continue;
		if (unloaded) failed += 1;
		const file = relative(root, resolve(String(result.name)))
			.split(sep)
			.join("/");
		failing.push({
			file,
			tests: (result.assertionResults ?? []).length,
			titles: titles.length ? titles : ["the file failed to load"],
		});
	}
	const files = results.length;
	return {
		// A skipped or todo test ran nothing: it is named, never read as a pass.
		summary: `${failed} failed, ${passed} passed${skipped ? `, ${skipped} skipped` : ""}${todo ? `, ${todo} todo` : ""} in ${files} file${files === 1 ? "" : "s"}`,
		failing,
	};
}

// One fence per failing file, `❯ file (N tests | M failed)` then `× title`,
// the form the lint reads as a red for that file. A fence stays under the
// lint's line cap, and the whole body stays under its code-line budget: a file
// past the budget is returned in `omitted` and owes a hand-written transcript.
function renderTranscripts(failing) {
	const fences = [];
	const omitted = [];
	let used = 0;
	for (const run of failing) {
		// The header takes one line; a cut list gives one more to its count line.
		const room = FENCE_MAX_LINES - 1;
		const titles =
			run.titles.length <= room ? run.titles : run.titles.slice(0, room - 1);
		const rest = run.titles.length - titles.length;
		const lines = [
			`❯ ${run.file} (${run.tests} test${run.tests === 1 ? "" : "s"} | ${run.titles.length} failed)`,
			...titles.map((title) => `× ${title}`),
			...(rest ? [`... ${rest} more failed`] : []),
		];
		if (used + lines.length > BODY_MAX_CODE_LINES) {
			omitted.push(run.file);
			continue;
		}
		used += lines.length;
		fences.push(["```text", ...lines, "```"].join("\n"));
	}
	return { fences, omitted };
}

/**
 * @param {string} text the `fold-candidates` output: one `#N <kind> <relation>`
 *   line per candidate
 */
export function parseFoldCandidates(text) {
	const candidates = [];
	for (const line of String(text).split(/\r?\n/)) {
		if (!line.trim()) continue;
		const match = /^\s*#(\d+)\s+(\S.*?)\s*$/.exec(line);
		if (!match)
			throw new UsageError(`cannot parse the fold candidate line: ${line}`);
		candidates.push({ number: match[1], relation: match[2] });
	}
	return candidates;
}

// The decision and the relation both stay inside one marker with no decision
// word, so an unfilled line is refused by the body lint and by `pr-create.sh`'s
// fold gate alike, and a bare `not folded` has no generated words left to
// count as its reason. `none:` is written only for `--fold-none`: an empty
// candidate file is also what a failed `gh` read leaves on stdout.
function renderFold(fold) {
	if (fold === "none")
		return "none: fold-candidates ran and listed no candidate for this change.";
	if (!fold?.length)
		return "<fill: the fold search did not run (no --fold output, or an empty file); run fold-candidates.py with 2>&1, then pass its output as --fold, or --fold-none after an rc 0 run that printed nothing>";
	return fold
		.map(
			({ number, relation }) =>
				`#${number} <fill: decision and reason (${relation})>`,
		)
		.join("\n");
}

/**
 * The `TLA+ unaffected:` stub for one unmet coverage-map row: it names the
 * family the lint's own error names (`list[0]`), so the fixer fills only the
 * reason or swaps in another listed family. The stub is written so the lint's
 * own declaration read cannot match it (the family token sits inside the
 * `<fill:` marker, never directly after `unaffected:`), so a body holding it
 * is refused until the fixer answers (#5861 remainder).
 *
 * @param {readonly string[]} families the unmet row's family list
 */
function renderTlaLine(families) {
	const dirs = families.map((family) => `formal/${family}/`).join(", ");
	const others =
		families.length > 1
			? ` The row gates on any of ${families.join(", ")}, so naming one suffices.`
			: "";
	return `TLA+ unaffected: <fill: ${families[0]} — the reason this change leaves the family's model untouched.${others} Or delete this line and change a .tla/.cfg under one of ${dirs} instead>`;
}

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

/**
 * The added lines per path of `git diff -U0` over the named paths. A hunk
 * header says how many lines follow it, so a content line that prints as
 * `+++ b/x` is read as content and never as the next file's header.
 */
function addedLines(read, range, paths) {
	const added = new Map();
	if (!paths.length) return added;
	const diff = read([
		"-c",
		"core.quotePath=false",
		"diff",
		"-U0",
		"--no-color",
		"--no-renames",
		range,
		"--",
		...paths,
	]);
	let current = null;
	let oldLeft = 0;
	let newLeft = 0;
	for (const line of diff.split("\n")) {
		if (oldLeft > 0 && line.startsWith("-")) oldLeft -= 1;
		else if (newLeft > 0 && line.startsWith("+")) {
			newLeft -= 1;
			if (current)
				added.set(current, `${added.get(current)}${line.slice(1)}\n`);
		} else if (!line.startsWith("\\")) {
			oldLeft = 0;
			newLeft = 0;
			const hunk = HUNK_HEADER.exec(line);
			if (hunk) {
				oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
				newLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
			} else if (line.startsWith("+++ ")) {
				current = line.startsWith("+++ b/") ? line.slice(6) : null;
				if (current) added.set(current, "");
			}
		}
	}
	return added;
}

// The sentence says no line of the diff is a failure path. The generator knows
// that of a diff with no runtime file and of nothing else: a swallow has more
// spellings than any list holds (`.then(() => undefined, ...)`, an empty
// `.on("error", ...)`, `??`, `allSettled`), so a runtime diff gets the stub.
function renderObservability(files) {
	const runtime = files.some(
		({ path, status }) => status !== "deleted" && RUNTIME_PATH.test(path),
	);
	return runtime
		? '<fill: name a record literal this diff adds, "covered by existing record <kind> at <file>:<line>", or "none: <reason>">'
		: NO_RECORD;
}

// The first paragraph line under a template heading, the line the lint reads
// as a placeholder. Read from the file the lint reads, so the two cannot drift.
function templateParagraph(heading) {
	const match = new RegExp(`^${heading}\\r?\\n\\r?\\n([^\\r\\n]+)`, "m").exec(
		readFileSync(TEMPLATE_FILE, "utf8"),
	);
	if (!match)
		throw new UsageError(
			`cannot read the paragraph under "${heading}" in .github/PULL_REQUEST_TEMPLATE.md`,
		);
	return match[1];
}

/**
 * The body skeleton. Pure: every input is read by the caller.
 *
 * @param {{
 *   files: ReturnType<typeof parseChangedList>,
 *   added: Map<string, string>,
 *   runs: ReturnType<typeof summarizeRun>[],
 *   runNames: string[],
 *   fold: ReturnType<typeof parseFoldCandidates> | "none" | null,
 *   testsStub: string,
 *   notesStub: string,
 *   docs: boolean,
 *   tlaLines: string[],
 * }} input
 * @returns {{ body: string, notes: string[] }}
 */
export function buildSections({
	files,
	added,
	runs,
	runNames,
	fold,
	testsStub,
	notesStub,
	docs,
	tlaLines,
}) {
	const notes = [];
	const out = [
		"## Summary\n\n<fill: at most three sentences, then Closes #N or Refs #N with what remains>",
		`## Notes for the reviewer\n\n${notesStub}`,
		`## Change outline\n\n${renderOutline(files)}`,
		"## Proof and checks",
	];
	const tests = [];
	if (docs) {
		tests.push(
			`Docs only: ${files.length} file${files.length === 1 ? "" : "s"} changed, no test file among them.`,
		);
	} else if (!runs.length) {
		// The template's own paragraph: the lint reads it as no content, which a
		// `<fill: ...>` marker is not (it counts as the section's one line).
		tests.push(testsStub);
	} else {
		const failing = runs.flatMap((run) => run.failing);
		const { fences, omitted } = renderTranscripts(failing);
		tests.push(...fences);
		tests.push(...runs.map((run, i) => `${runNames[i]}: ${run.summary}.`));
		if (omitted.length)
			notes.push(
				`${omitted.length} failing test file(s) did not fit the body's code-line budget: ${omitted.join(", ")}. Quote them by hand or add a Control line.`,
			);
		const named = new Set(failing.map((run) => run.file));
		const bare = files.filter(
			(file) =>
				TEST_FILE.test(file.path) &&
				DECLARATION.test(added.get(file.path) ?? "") &&
				!named.has(file.path),
		);
		if (bare.length)
			notes.push(
				`${bare.length} changed test file(s) add test declarations and have no failing run in --tests: ${bare.map((file) => file.path).join(", ")}. Each owes a red-first transcript on the pre-fix source or a Control line.`,
			);
	}
	out.push(`### Tests\n\n${tests.join("\n\n")}`);
	if (!docs)
		out.push(
			"### Mutations\n\n<fill: one row per new guard, branch, filter, cap or fallback; delete this section when the diff adds none>",
		);
	out.push(
		docs
			? `### Class sweep\n\nnone: ${DOCS_ONLY}\n\nAlignment: none: ${DOCS_ONLY}`
			: [
					"### Class sweep",
					"<fill: the defect shape number from docs/defect-shapes.md, or a new name, after a Shape label>",
					"<fill: the command that lists the population, in backticks>",
					"<fill: what the sweep decided about the siblings it found>",
					"Alignment: <fill: family names from docs/alignment-families.md, or none: and a reason of 12 or more characters>",
				].join("\n\n"),
	);
	out.push(`### Observability\n\n${renderObservability(files)}`);
	out.push(`### Fold check\n\n${renderFold(fold)}`);
	out.push(FOOTER);
	// The declaration a fixer appends by hand today sits after the footer, so
	// the scaffold writes its stub in the same place and the fill is one edit.
	out.push(...tlaLines);
	return { body: `${out.join("\n\n")}\n`, notes };
}

/**
 * @param {string[]} argv
 * @param {{
 *   git?: typeof gitExecFileSync,
 *   readFile?: (path: string) => string,
 *   readMap?: () => unknown,
 *   cwd?: string,
 *   out?: (text: string) => void,
 *   err?: (text: string) => void,
 * }} [io]
 * @returns {number} exit code
 */
export function run(argv, io = {}) {
	const {
		git = gitExecFileSync,
		readFile = (path) => readFileSync(path, "utf8"),
		// The checked-in map, through the same seam the lint reads it from
		// (`loadCoverageMap`); injectable so a fixture diff can carry one.
		readMap = () => loadCoverageMap(cwd),
		cwd = process.cwd(),
		out = (text) => process.stdout.write(text),
		err = (text) => console.error(text),
	} = io;
	try {
		const options = parseArgs(argv);
		const range = `${options.base}...HEAD`;
		const read = (args) =>
			String(git(args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
		let files;
		try {
			files = parseChangedList(
				read(["diff", "--name-status", "--no-renames", "-z", range]),
				read(["diff", "--numstat", "--no-renames", "-z", range]),
			);
		} catch (error) {
			throw new UsageError(
				`cannot diff ${range}: ${error instanceof Error ? error.message.split("\n")[0] : error}`,
			);
		}
		if (!files.length)
			throw new UsageError(
				`${range} changes no file; commit before scaffolding`,
			);
		if (options.docs) {
			const verdict = classifyChangedFiles(files.map((file) => file.path));
			if (verdict.code)
				throw new UsageError(
					`--docs given but the diff is not docs only: ${verdict.reason}`,
				);
		}
		// The coverage-map classification of the changed files, read the same way
		// the lint classifies them (#5861 remainder). The paths come from the
		// `--name-status --no-renames` list above, whose set equals the paths the
		// lint parses off the diff headers of the same range: one path per row, a
		// rename split into its delete and its add, a deletion's path kept.
		let tlaRows;
		try {
			tlaRows = classifyTlaCoverage({
				map: readMap(),
				changedFiles: files.map((file) => file.path),
			});
		} catch (error) {
			throw new UsageError(
				`TLA+ coverage map unavailable: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		for (const verdict of tlaRows) {
			// Fail closed: a row the map cannot classify is never a silent pass.
			if (verdict.kind === "malformed")
				throw new UsageError(
					`the coverage map cannot classify ${verdict.matched[0]}: row ${verdict.glob} is neither "unmodelled" nor a family list`,
				);
			if (verdict.kind === "unknown-family")
				throw new UsageError(
					`the coverage map cannot classify ${verdict.matched[0]}: row ${verdict.glob} names unknown family ${verdict.unknown.join(", ")}`,
				);
		}
		const tlaLines = [];
		const tlaNotes = [];
		for (const verdict of tlaRows) {
			if (verdict.kind === "unmodelled") {
				// The lint prints the same advisories as ::notice; relaying them
				// keeps the gap visible without a round of lint fixes.
				tlaNotes.push(...(verdict.advisories ?? []));
			} else if (verdict.kind === "gate-unmet") {
				const line = renderTlaLine(verdict.families);
				if (!tlaLines.includes(line)) tlaLines.push(line);
				// The scaffold places no hunks, so an anchored row is written on
				// its whole family list; the lint narrows it to the hooks a hunk
				// lands in, and a family outside them no longer satisfies it.
				if (verdict.anchors)
					tlaNotes.push(
						`${verdict.matched[0]} is an anchored coverage-map row: the lint narrows the families to the lifecycle hook the changed hunk lands in, and the scaffold places no hunks; if the lint names fewer families than the TLA+ line above, name one of those.`,
					);
			}
		}
		const added = addedLines(
			read,
			range,
			files
				.filter(
					(file) => file.status !== "deleted" && TEST_FILE.test(file.path),
				)
				.map((file) => file.path),
		);
		const runs = options.tests.map((path) => {
			let json;
			try {
				json = JSON.parse(readFile(path));
			} catch (error) {
				throw new UsageError(
					`cannot read the --tests file ${path}: ${error instanceof Error ? error.message : error}`,
				);
			}
			return summarizeRun(json, cwd);
		});
		let fold = options.foldNone ? "none" : null;
		if (options.fold) {
			let text;
			try {
				text = readFile(options.fold);
			} catch (error) {
				throw new UsageError(
					`cannot read the --fold file ${options.fold}: ${error instanceof Error ? error.message : error}`,
				);
			}
			fold = parseFoldCandidates(text);
		}
		const { body, notes } = buildSections({
			files,
			added,
			runs,
			runNames: options.tests.map((path) => path.split(/[\\/]/).pop()),
			fold,
			testsStub:
				options.docs || runs.length ? "" : templateParagraph("### Tests"),
			notesStub: templateParagraph("## Notes for the reviewer"),
			docs: options.docs,
			tlaLines,
		});
		out(body);
		for (const note of [...tlaNotes, ...notes])
			err(`pr-body-sections: ${note}`);
		return 0;
	} catch (error) {
		if (!(error instanceof UsageError)) throw error;
		err(`pr-body-sections: ${error.message}`);
		return 2;
	}
}

if (isMainModule(import.meta.url))
	process.exitCode = run(process.argv.slice(2));
