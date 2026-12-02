// flake-shape: real-process-spawn — the subject is the brief-catalog CLI's own
// boundary: the `git diff` it runs against a base, the argv/env it reads
// (PI_LENS_CATALOG_PATH / PI_LENS_AGENTS_PATH), and the stdout and exit code a
// brief generator acts on. An in-process call of the pure selection functions
// cannot prove any of those; the fixture repo runs the real script over a real
// git history.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	parseCatalogBlocks,
	renderCatalogBrief,
	selectCatalogBlocks,
} from "../../scripts/lib/brief-catalog.mjs";
import { gitExecFileSync } from "../../scripts/lib/git-fixture-env.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

/** A small catalog with one block per selection reason. */
const FIXTURE_CATALOG = `## Recurring defect shapes

<important if="paths block">
<!-- trigger: {"paths": ["clients/x.ts"], "diff": "makeWidget\\\\("} -->

### paths block

1. **First shape:** does the thing. Enforced by \`tests/x.test.ts\`.

2. **Second shape:** watches the other thing.

</important>

<important if="diff block">
<!-- trigger: {"paths": ["nowhere/**"], "diff": "spawnHelper\\\\("} -->

### diff block

3. **Third shape:** spawns carefully.

</important>

<important if="always block">
<!-- trigger: {"always": true} -->

### always block

4. **Fourth shape:** always applies.

</important>

<important if="unhinted block">

### unhinted block

5. **Fifth shape:** has no trigger line, so a selection never drops it.

</important>
`;

/** The digest fixture: shapes 1-4 indexed, shape 5 deliberately missing. */
const FIXTURE_AGENTS = `# pi-lens — agent context

## Recurring defect shapes

<important if="paths block">

1. **First shape:** does the thing.

</important>

<important if="diff block">

3. **Third shape:** spawns carefully.

</important>

<important if="always block">

4. **Fourth shape:** always applies.

</important>
`;

describe("parseCatalogBlocks", () => {
	it("reads each block's condition, trigger and entries", () => {
		const { blocks } = parseCatalogBlocks(FIXTURE_CATALOG);
		expect(blocks.map((block) => block.condition)).toEqual([
			"paths block",
			"diff block",
			"always block",
			"unhinted block",
		]);
		const [paths, diff, always, unhinted] = blocks;
		expect(paths.trigger).toEqual({
			paths: ["clients/x.ts"],
			diff: "makeWidget\\(",
		});
		expect(paths.triggerProblems).toEqual([]);
		expect(always.trigger).toEqual({ always: true });
		expect(unhinted.trigger).toBe(null);
		expect(unhinted.triggerProblems).toContain(
			"no `<!-- trigger: {...} -->` line directly after the opener",
		);
		expect(paths.entryNumbers).toEqual([1, 2]);
		expect(diff.entryNumbers).toEqual([3]);
	});

	it("does not read a fenced example as a block or an entry", () => {
		const catalog = `${FIXTURE_CATALOG}
<important if="fenced example">

The fence below is prose, not a block.

\`\`\`
<important if="hidden">
<!-- trigger: {"always": true} -->
\`\`\`

</important>
`;
		const { blocks } = parseCatalogBlocks(catalog);
		expect(blocks).toHaveLength(5);
		expect(blocks[4].condition).toBe("fenced example");
		// The fenced opener inside the block is prose: the block holds no
		// entry heads and the tag scan reports no problem.
		expect(blocks[4].entryNumbers).toEqual([]);
		expect(blocks[4].tagProblems).toEqual([]);
	});
});

describe("selectCatalogBlocks", () => {
	const { blocks } = parseCatalogBlocks(FIXTURE_CATALOG);

	it("selects a block whose path glob matches a changed file", () => {
		const { selected, counts } = selectCatalogBlocks(blocks, {
			files: ["clients/x.ts"],
			addedLines: [],
		});
		expect(selected.map((row) => row.block.condition)).toEqual([
			"paths block",
			"always block",
			"unhinted block",
		]);
		expect(selected[0].reason).toBe("paths");
		expect(counts.selectedEntries).toBe(4);
		expect(counts.matchedByTrigger).toBe(2);
	});

	it("selects a block whose diff regex matches an added line", () => {
		const { selected } = selectCatalogBlocks(blocks, {
			files: ["docs/readme.md"],
			addedLines: ["const helper = spawnHelper(x);"],
		});
		const diff = selected.find((row) => row.block.condition === "diff block");
		expect(diff?.reason).toBe("diff");
	});

	it("selects nothing by trigger when neither paths nor added lines match", () => {
		const { selected, counts } = selectCatalogBlocks(blocks, {
			files: ["docs/readme.md"],
			addedLines: ["plain text"],
		});
		expect(selected.map((row) => row.reason)).toEqual(["always", "unhinted"]);
		expect(counts.matchedByTrigger).toBe(0);
	});

	it("includes an always block and counts it separately", () => {
		const { selected, counts } = selectCatalogBlocks(blocks, {
			files: [],
			addedLines: [],
		});
		const always = selected.find(
			(row) => row.block.condition === "always block",
		);
		expect(always?.reason).toBe("always");
		expect(counts.alwaysEntries).toBe(1);
	});

	it("never drops an unhinted block and counts it fail-closed", () => {
		const { selected, counts } = selectCatalogBlocks(blocks, {
			files: [],
			addedLines: [],
		});
		const unhinted = selected.find(
			(row) => row.block.condition === "unhinted block",
		);
		expect(unhinted?.reason).toBe("unhinted");
		expect(counts.unhintedEntries).toBe(1);
	});
});

describe("selectCatalogBlocks diff axis and gate-invalid triggers", () => {
	const catalogWith = (trigger: string) =>
		`<important if="x">\n<!-- trigger: ${trigger} -->\n\n1. **Only shape:** x.\n\n</important>\n`;
	const reasonFor = (trigger: string, addedLines: string[]) =>
		selectCatalogBlocks(parseCatalogBlocks(catalogWith(trigger)).blocks, {
			files: [],
			addedLines,
		}).selected.map((row) => row.reason);

	it("tests the diff regex against each added line, not the joined text (#5883 F3)", () => {
		// Recurrence this prevents: the gate accepts an anchored regex (`^import `,
		// `foo$`), and the selector ran it over all added lines joined by a
		// newline with no `m` flag, so an anchor matched only the first line's
		// start or the last line's end and silently omitted the block.
		const anchored = '{"diff": "^import "}';
		expect(reasonFor(anchored, ["const a = 1;", "import x from 'y';"])).toEqual(
			["diff"],
		);
		expect(reasonFor('{"diff": "foo$"}', ["foo", "bar"])).toEqual(["diff"]);
		// Never match across two added lines: `\s` must not span the newline.
		expect(reasonFor('{"diff": "a\\\\s+b"}', ["a", "b"])).toEqual([]);
	});

	it("includes a block whose trigger parses but fails the gate, fail-closed (#5883 F5)", () => {
		// Recurrence this prevents: a trigger the gate refuses (an unknown key)
		// still carries a usable `diff`; trusting it would drop the block on a
		// non-matching diff instead of including it as unhinted.
		expect(reasonFor('{"bogus": 1, "diff": "needle"}', ["plain"])).toEqual([
			"unhinted",
		]);
	});
});

describe("parseCatalogBlocks entries outside a block (#5883 F4)", () => {
	// Recurrence this prevents: entries were assigned to blocks by position (an
	// opener to the next opener), so a shape before the first opener was in no
	// block and never rendered, and one between a closer and the next opener
	// rode the previous block's trigger.
	const catalog = `## Recurring defect shapes

1. **Before any block:** floats free.

<important if="first">
<!-- trigger: {"paths": ["a/**"]} -->

2. **Inside first:** owned by first.

</important>

3. **Between blocks:** floats free.

<important if="second">
<!-- trigger: {"paths": ["b/**"]} -->

4. **Inside second:** owned by second.

</important>
`;
	const { blocks } = parseCatalogBlocks(catalog);

	it("keeps each entry with the block that encloses it", () => {
		expect(blocks.find((b) => b.condition === "first")?.entryNumbers).toEqual([
			2,
		]);
		expect(blocks.find((b) => b.condition === "second")?.entryNumbers).toEqual([
			4,
		]);
	});

	it("selects every entry outside a block, unhinted, whatever the diff", () => {
		const { selected, counts } = selectCatalogBlocks(blocks, {
			files: ["b/file.ts"],
			addedLines: [],
		});
		const outside = selected.find((row) => row.reason === "unhinted");
		expect(outside?.block.entryNumbers).toEqual([1, 3]);
		expect(counts.unhintedEntries).toBe(2);
		expect(counts.totalEntries).toBe(4);
	});
});

describe("renderCatalogBrief", () => {
	const { blocks } = parseCatalogBlocks(FIXTURE_CATALOG);
	const { selected, counts } = selectCatalogBlocks(blocks, {
		files: ["clients/x.ts"],
		addedLines: [],
	});
	const agentsIndex = new Map([
		[1, "1. **First shape:** does the thing."],
		[2, "2. **Second shape:** watches the other thing."],
	]);

	it("prints the counts, the fail-closed total and the catalog pointer", () => {
		const text = renderCatalogBrief({
			base: "abc123",
			selection: { selected, counts },
			agentsIndex,
			catalogPath: "docs/defect-shapes.md",
			changedFileCount: 1,
			addedLineCount: 0,
		});
		expect(text).toContain("selected: 4 of 5 entries in 3 of 4 blocks");
		expect(text).toContain("no machine-readable hint, included fail-closed: 1");
		expect(text).toContain("Full catalog: docs/defect-shapes.md");
	});

	it("prints the digest line and never drops an entry without one", () => {
		const text = renderCatalogBrief({
			base: "abc123",
			selection: { selected, counts },
			agentsIndex,
			catalogPath: "docs/defect-shapes.md",
			changedFileCount: 1,
			addedLineCount: 0,
		});
		expect(text).toContain("1. **First shape:** does the thing.");
		expect(text).toContain(
			"shape 5 has no AGENTS.md digest line; included fail-closed",
		);
	});
});

describe("brief-catalog.mjs CLI", () => {
	/** One real node child: the CLI's argv/stdout/exit boundary is the subject. */
	const runCli = (
		args: string[],
		cwd: string,
		env: Record<string, string> = {},
	) =>
		spawnSync(
			process.execPath,
			[path.join(REPO_ROOT, "scripts/brief-catalog.mjs"), ...args],
			{
				cwd,
				env: { ...process.env, ...env },
				encoding: "utf8",
			},
		);

	/**
	 * One real git child for the fixture repo's own history, routed through
	 * the fixture env the git-fixture governance sweep requires.
	 */
	const git = (args: string[], cwd: string): string =>
		String(gitExecFileSync(args, { cwd, encoding: "utf8" }));

	let fixtureRepo: string;
	let baseSha: string;
	let clientsSha: string;
	let docsSha: string;
	let deleteSha: string;
	let readdSha: string;
	let renameSha: string;

	beforeAll(() => {
		fixtureRepo = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-brief-catalog-fixture-"),
		);
		for (const args of [
			["init", "-q"],
			["config", "user.email", "t@t.t"],
			["config", "user.name", "t"],
			["commit", "--allow-empty", "-m", "base"],
		])
			git(args, fixtureRepo);
		baseSha = git(["rev-parse", "HEAD"], fixtureRepo).trim();
		fs.mkdirSync(path.join(fixtureRepo, "clients"));
		fs.writeFileSync(
			path.join(fixtureRepo, "clients/x.ts"),
			"export const x = 1;\n",
		);
		git(["add", "clients/x.ts"], fixtureRepo);
		git(["commit", "-m", "clients"], fixtureRepo);
		clientsSha = git(["rev-parse", "HEAD"], fixtureRepo).trim();
		fs.mkdirSync(path.join(fixtureRepo, "docs"));
		fs.writeFileSync(path.join(fixtureRepo, "docs/y.md"), "docs\n");
		git(["add", "docs/y.md"], fixtureRepo);
		git(["commit", "-m", "docs"], fixtureRepo);
		docsSha = git(["rev-parse", "HEAD"], fixtureRepo).trim();
		// Side history past HEAD (the default-head cases above read docsSha as
		// HEAD): a trigger file deleted, re-added with unrelated content, then
		// renamed away, so a diff can carry a deletion and a rename's old path.
		git(["switch", "-q", "-c", "side"], fixtureRepo);
		git(["rm", "-q", "clients/x.ts"], fixtureRepo);
		git(["commit", "-q", "-m", "delete"], fixtureRepo);
		deleteSha = git(["rev-parse", "HEAD"], fixtureRepo).trim();
		fs.mkdirSync(path.join(fixtureRepo, "clients"), { recursive: true });
		fs.writeFileSync(
			path.join(fixtureRepo, "clients/x.ts"),
			"// a different module entirely\nfunction other() {\n\treturn 42;\n}\n",
		);
		git(["add", "clients/x.ts"], fixtureRepo);
		git(["commit", "-q", "-m", "re-add"], fixtureRepo);
		readdSha = git(["rev-parse", "HEAD"], fixtureRepo).trim();
		fs.mkdirSync(path.join(fixtureRepo, "lib"));
		git(["mv", "clients/x.ts", "lib/x.ts"], fixtureRepo);
		git(["commit", "-q", "-m", "rename"], fixtureRepo);
		renameSha = git(["rev-parse", "HEAD"], fixtureRepo).trim();
		git(["switch", "-q", "-"], fixtureRepo);
	});

	afterAll(() => {
		fs.rmSync(fixtureRepo, { recursive: true, force: true });
		if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
	});

	const fixtureEnv = () => ({
		PI_LENS_CATALOG_PATH: writeFixture("catalog", FIXTURE_CATALOG),
		PI_LENS_AGENTS_PATH: writeFixture("agents", FIXTURE_AGENTS),
	});

	let fixtureDir: string | undefined;
	function writeFixture(name: string, content: string): string {
		fixtureDir ??= fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-brief-catalog-fixture-docs-"),
		);
		const file = path.join(fixtureDir, `${name}.md`);
		fs.writeFileSync(file, content);
		return file;
	}

	it("selects the matching block over a real diff (match)", () => {
		const run = runCli(["--diff", baseSha], fixtureRepo, fixtureEnv());
		expect(run.status).toBe(0);
		expect(run.stdout).toContain('## <important if="paths block">');
		expect(run.stdout).toContain("selected by: paths");
		expect(run.stdout).toContain("**First shape:** does the thing");
	});

	it("selects nothing by trigger over an unrelated diff (no match)", () => {
		const run = runCli(["--diff", clientsSha], fixtureRepo, fixtureEnv());
		expect(run.status).toBe(0);
		// The docs-only diff matches no paths glob and no diff regex.
		expect(run.stdout).toContain("selected: 2 of 5 entries in 2 of 4 blocks");
		expect(run.stdout).toContain("selected by: always");
		expect(run.stdout).toContain("selected by: unhinted");
		expect(run.stdout).not.toContain("selected by: paths");
	});

	it("always includes the unhinted block over any diff (fail closed)", () => {
		for (const base of [baseSha, clientsSha, docsSha]) {
			const run = runCli(["--diff", base], fixtureRepo, fixtureEnv());
			expect(run.status).toBe(0);
			expect(run.stdout).toContain('## <important if="unhinted block">');
			expect(run.stdout).toContain(
				"shape 5 has no AGENTS.md digest line; included fail-closed",
			);
		}
	});

	it("reports the real catalog's population and pointer in this repo", () => {
		const run = runCli(["--diff", "HEAD"], REPO_ROOT);
		expect(run.status).toBe(0);
		// Pin the real counts: 7 trigger blocks, 94 entries, all hinted today,
		// so the fail-closed population is 0.
		expect(run.stdout).toContain("selected: 0 of 94 entries in 0 of 7 blocks");
		expect(run.stdout).toContain("by trigger: 0, always: 0");
		expect(run.stdout).toContain(
			"no machine-readable hint, included fail-closed: 0",
		);
		expect(run.stdout).toContain("Full catalog: docs/defect-shapes.md");
	});

	it("diffs a named --head, not only HEAD", () => {
		// Recurrence this prevents (#5883 F1): a case pinned to this PR's own
		// unmerged commit SHAs, which a depth-1 CI checkout does not have. The
		// fixture repo is built here, so every ref exists wherever the test runs.
		// The fixture's HEAD is docsSha, so ignoring --head would add docs/y.md
		// to the clients diff.
		const json = (base: string, head: string) =>
			JSON.parse(
				runCli(["--diff", base, "--head", head, "--json"], fixtureRepo, {
					...fixtureEnv(),
				}).stdout,
			) as {
				head: string;
				changedFiles: string[];
				addedLineCount: number;
				blocks: { reason: string }[];
			};
		const clients = json(baseSha, clientsSha);
		expect(clients.head).toBe(clientsSha);
		expect(clients.changedFiles).toEqual(["clients/x.ts"]);
		expect(clients.blocks.map((row) => row.reason)).toContain("paths");
		const docs = json(clientsSha, docsSha);
		expect(docs.changedFiles).toEqual(["docs/y.md"]);
		expect(docs.blocks.map((row) => row.reason)).not.toContain("paths");
	});

	it("reads a deleted trigger file and a rename's old path (#5883 F2)", () => {
		// Recurrence this prevents: `--diff-filter=ACMR` plus rename detection
		// dropped a deletion and a rename's old path, so removing the files a
		// block guards selected nothing.
		const reasons = (base: string, head: string) => {
			const run = runCli(
				["--diff", base, "--head", head, "--json"],
				fixtureRepo,
				fixtureEnv(),
			);
			expect(run.status).toBe(0);
			const payload = JSON.parse(run.stdout) as {
				changedFiles: string[];
				blocks: { reason: string }[];
			};
			return {
				files: payload.changedFiles,
				reasons: payload.blocks.map((row) => row.reason),
			};
		};
		const deleted = reasons(docsSha, deleteSha);
		expect(deleted.files).toEqual(["clients/x.ts"]);
		expect(deleted.reasons).toContain("paths");
		const renamed = reasons(readdSha, renameSha);
		expect(renamed.files).toEqual(["clients/x.ts", "lib/x.ts"]);
		expect(renamed.reasons).toContain("paths");
	});

	it("does not count a diff's file headers as added lines (#5883 F5)", () => {
		// Recurrence this prevents: the `+++ b/<path>` header of every file read as
		// an added line, so a diff regex matched a path it never added. The docs
		// commit adds one line (`docs`) in one file.
		const run = runCli(
			["--diff", clientsSha, "--head", docsSha, "--json"],
			fixtureRepo,
			fixtureEnv(),
		);
		expect(run.status).toBe(0);
		expect(
			(JSON.parse(run.stdout) as { addedLineCount: number }).addedLineCount,
		).toBe(1);
	});

	// Class: a git output reader that assumes the default porcelain (colour
	// off, unquoted paths, no `+++` content). Each case builds a one-block
	// catalog and a small repo whose diff the default reader mishandles.
	const smallRepos: string[] = [];
	afterAll(() => {
		for (const dir of smallRepos)
			fs.rmSync(dir, { recursive: true, force: true });
	});

	/** A repo with one base commit and one commit adding `files`. */
	function smallRepo(
		files: Record<string, string>,
		config: [string, string][] = [],
	): { dir: string; baseSha: string } {
		const dir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-brief-catalog-small-"),
		);
		smallRepos.push(dir);
		for (const args of [
			["init", "-q"],
			["config", "user.email", "t@t.t"],
			["config", "user.name", "t"],
			...config.map(([key, value]) => ["config", key, value]),
			["commit", "--allow-empty", "-m", "base"],
		])
			git(args, dir);
		const baseSha = git(["rev-parse", "HEAD"], dir).trim();
		for (const [name, content] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
			fs.writeFileSync(path.join(dir, name), content);
			git(["add", "--", name], dir);
		}
		git(["commit", "-q", "-m", "change"], dir);
		return { dir, baseSha };
	}

	/** Reasons the one-block `trigger` is selected for the repo's diff. */
	function reasonsFor(
		repo: { dir: string; baseSha: string },
		trigger: string,
	): { reasons: string[]; files: string[]; addedLineCount: number } {
		const catalog = `<important if="x">\n<!-- trigger: ${trigger} -->\n\n1. **Only shape:** x.\n\n</important>\n`;
		const run = runCli(["--diff", repo.baseSha, "--json"], repo.dir, {
			PI_LENS_CATALOG_PATH: writeFixture("small-catalog", catalog),
			PI_LENS_AGENTS_PATH: writeFixture("small-agents", FIXTURE_AGENTS),
		});
		expect(run.status).toBe(0);
		const payload = JSON.parse(run.stdout) as {
			changedFiles: string[];
			addedLineCount: number;
			blocks: { reason: string }[];
		};
		return {
			reasons: payload.blocks.map((row) => row.reason),
			files: payload.changedFiles,
			addedLineCount: payload.addedLineCount,
		};
	}

	it("selects the diff axis when color.diff=always colours every added line (#5860)", () => {
		// Recurrence this prevents: `git diff` honours the host's colour config
		// even when piped, so every added line began with an escape byte, no
		// line started with `+`, and the diff axis selected nothing at exit 0.
		const repo = smallRepo({ "src/a.ts": "makeWidget(1);\n" }, [
			["color.diff", "always"],
		]);
		const got = reasonsFor(repo, '{"diff": "makeWidget\\\\("}');
		expect(got.addedLineCount).toBe(1);
		expect(got.reasons).toEqual(["diff"]);
	});

	it("selects an exact path trigger for a non-ASCII changed path (#5860)", () => {
		// Recurrence this prevents: without `-z`, git quotes `clients/café.ts` as
		// `"clients/caf\\303\\251.ts"`, so an exact path trigger never matched it.
		const repo = smallRepo({ "clients/café.ts": "export {};\n" });
		const got = reasonsFor(repo, '{"paths": ["clients/café.ts"]}');
		expect(got.files).toEqual(["clients/café.ts"]);
		expect(got.reasons).toEqual(["paths"]);
	});

	it("keeps an added line that begins with ++ but not a file header (#5860)", () => {
		// Recurrence this prevents: dropping every line that starts with `+++`
		// also dropped the added line `++counter;` (patch line `+++counter;`).
		// The second file's real `+++ b/` header must still stay out: its path
		// holds the needle, and the diff regex is anchored to the line start.
		const repo = smallRepo({
			"src/a.ts": "++counter;\n",
			"src/needle-b.ts": "plain\n",
		});
		const got = reasonsFor(repo, '{"diff": "^\\\\+\\\\+counter"}');
		expect(got.addedLineCount).toBe(2);
		expect(got.reasons).toEqual(["diff"]);
		const header = reasonsFor(repo, '{"diff": "needle-b"}');
		expect(header.reasons).toEqual([]);
	});

	it("reads the patch past a diff.external driver (#5860 r1 F1)", () => {
		// Recurrence this prevents: a host's `diff.external` (a difftastic driver,
		// or GIT_EXTERNAL_DIFF) replaces the patch `git diff` prints, so no line
		// starts with `+` and the diff axis selected nothing at exit 0, while the
		// name-only read still listed the changed file.
		const repo = smallRepo({ "src/a.ts": "makeWidget(1);\n" }, [
			["diff.external", "echo EXTERNAL-DRIVER-OUTPUT"],
		]);
		const got = reasonsFor(repo, '{"diff": "makeWidget\\\\("}');
		expect(got.files).toEqual(["src/a.ts"]);
		expect(got.addedLineCount).toBe(1);
		expect(got.reasons).toEqual(["diff"]);
	});

	it("answers --json with the same counts", () => {
		const run = runCli(["--diff", "HEAD", "--json"], REPO_ROOT);
		expect(run.status).toBe(0);
		const payload = JSON.parse(run.stdout) as {
			blocks: unknown[];
			counts: { totalEntries: number; totalBlocks: number };
		};
		expect(payload.counts.totalEntries).toBe(94);
		expect(payload.counts.totalBlocks).toBe(7);
		expect(payload.blocks).toHaveLength(0);
	});

	it("refuses a missing or unreadable --diff base", () => {
		const missing = runCli([], REPO_ROOT, fixtureEnv());
		expect(missing.status).toBe(2);
		expect(missing.stderr).toMatch(/--diff/);
		const badBase = runCli(["--diff", "no-such-ref"], REPO_ROOT);
		expect(badBase.status).toBe(2);
		expect(badBase.stderr).toMatch(/no-such-ref/);
	});
});
