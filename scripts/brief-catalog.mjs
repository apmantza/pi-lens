#!/usr/bin/env node
// Select the defect-shape catalog entries a diff bites (#5860 item 1).
//
//   node scripts/brief-catalog.mjs --diff <base> [--head <ref>] [--json]
//
// The brief generator injects only the entries a change can reach: the blocks
// of docs/defect-shapes.md whose `<!-- trigger: {...} -->` line names path
// globs matching the diff's changed files or a regex matching its added lines
// (selection and fail-closed semantics in `scripts/lib/brief-catalog.mjs`).
// The output ends with a pointer to the full catalog; it never replaces it.
//
// Flags and environment (probe seams, mirroring PI_LENS_AGENTS_PATH):
//   --diff <base>     the diff's base ref (merge-base diff against HEAD);
//                     required, and `HEAD` answers the empty diff.
//   --head <ref>      the diff's far end (default HEAD); a merged PR's brief
//                     is measured at its merge commit, not at a moved tree.
//   --json            emit one JSON payload instead of brief text.
//   PI_LENS_CATALOG_PATH  catalog override (default docs/defect-shapes.md,
//                     relative to the working directory).
//   PI_LENS_AGENTS_PATH   AGENTS.md override (default AGENTS.md), shared with
//                     tests/config/agents-governance.test.ts.
import { gitExecFileSync } from "./lib/git-fixture-env.mjs";
import * as fs from "node:fs";
import * as path from "node:path";

import {
	parseAgentsIndex,
	parseCatalogBlocks,
	renderCatalogBrief,
	selectCatalogBlocks,
} from "./lib/brief-catalog.mjs";

const usage = (message) => {
	process.stderr.write(`brief-catalog: ${message}\n`);
	process.stderr.write(
		"usage: node scripts/brief-catalog.mjs --diff <base> [--json]\n",
	);
	process.exit(2);
};

const args = process.argv.slice(2);
let base = null;
let head = "HEAD";
let json = false;
for (let i = 0; i < args.length; i++) {
	if (args[i] === "--diff")
		base = args[++i] ?? usage("--diff needs a base ref");
	else if (args[i] === "--head")
		head = args[++i] ?? usage("--head needs a ref");
	else if (args[i] === "--json") json = true;
	else if (args[i] === "--help") {
		console.log("usage: node scripts/brief-catalog.mjs --diff <base> [--json]");
		process.exit(0);
	} else usage(`unknown argument ${args[i]}`);
}
if (!base) usage("--diff <base> is required");
if (base.includes("...") || base.includes(".."))
	usage("--diff takes a single base ref, not a range");

const git = (gitArgs) => {
	try {
		return gitExecFileSync(gitArgs, {
			encoding: "utf8",
			maxBuffer: 1 << 28,
		});
	} catch (error) {
		process.stderr.write(
			`brief-catalog: git ${gitArgs.join(" ")} failed: ${
				error.stderr?.trim() || error.message
			}\n`,
		);
		process.exit(2);
	}
};

// The diff the trigger gate defines: changed files, and added lines without
// their `+` (`<base>...<head>`, the merge-base diff a PR review reads).
// Deletions and a rename's old path count: removing a file a block guards
// bites it as much as editing it (#5883 F2), so no `--diff-filter` and no
// rename folding.
//
// Both reads state the porcelain they depend on (#5860): `-z` returns paths
// raw, NUL-separated (git quotes a non-ASCII path otherwise, and a path may
// hold any byte but NUL, so no trimming). The patch read passes `--no-color`,
// which keeps a host's `color.diff=always` from putting an escape byte before
// every added line, and `--no-ext-diff`, which keeps a `diff.external` driver
// from replacing the patch text with its own output.
const changedFiles = git([
	"diff",
	"--name-only",
	"--no-renames",
	"-z",
	`${base}...${head}`,
])
	.split("\0")
	.filter(Boolean);

/**
 * The added lines of a `--unified=0` patch, without their `+`. A line is added
 * only inside a hunk: a `diff --git` line opens a file header (its `---`/`+++`
 * lines are not content), `@@` opens the hunk, and every `+` line in a hunk is
 * content, `+++counter;` included. Content lines start with `+`, `-`, space or
 * `\`, so `diff --git ` and `@@` cannot be content and need no hunk counts.
 */
function addedPatchLines(patch) {
	const added = [];
	let inHunk = false;
	for (const line of patch.split("\n")) {
		if (line.startsWith("diff --git ")) inHunk = false;
		else if (line.startsWith("@@")) inHunk = true;
		else if (inHunk && line.startsWith("+")) added.push(line.slice(1));
	}
	return added;
}
const addedLines = addedPatchLines(
	git([
		"diff",
		"--no-color",
		"--no-ext-diff",
		"--unified=0",
		`${base}...${head}`,
	]),
);

// The display spelling stays as given (repo-relative by default); only the
// read resolves it against the working directory.
const catalogSpelling =
	process.env.PI_LENS_CATALOG_PATH ?? "docs/defect-shapes.md";
const agentsSpelling = process.env.PI_LENS_AGENTS_PATH ?? "AGENTS.md";
const catalogPath = path.resolve(catalogSpelling);
const agentsPath = path.resolve(agentsSpelling);
const catalogMarkdown = fs.readFileSync(catalogPath, "utf8");
const agentsMarkdown = fs.readFileSync(agentsPath, "utf8");

const { blocks } = parseCatalogBlocks(catalogMarkdown);
const agentsIndex = parseAgentsIndex(agentsMarkdown);
const selection = selectCatalogBlocks(blocks, {
	files: changedFiles,
	addedLines,
});

if (json) {
	console.log(
		JSON.stringify({
			base,
			head,
			changedFiles,
			addedLineCount: addedLines.length,
			catalogPath,
			agentsPath,
			catalogSpelling,
			agentsSpelling,
			counts: selection.counts,
			blocks: selection.selected.map(({ block, reason }) => ({
				condition: block.condition,
				reason,
				trigger: block.trigger,
				entryNumbers: block.entryNumbers,
				entries: block.entries,
				triggerProblems: block.triggerProblems,
			})),
		}),
	);
} else {
	process.stdout.write(
		renderCatalogBrief({
			base,
			selection,
			agentsIndex,
			catalogPath: catalogSpelling,
			changedFileCount: changedFiles.length,
			addedLineCount: addedLines.length,
		}),
	);
}
