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
import { gitFixtureEnv } from "../support/git-fixture-env.js";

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

	/** One real git child for the fixture repo's own history. */
	const git = (args: string[], cwd: string) =>
		spawnSync("git", args, {
			cwd,
			env: gitFixtureEnv(cwd),
			encoding: "utf8",
		});

	let fixtureRepo: string;
	let baseSha: string;
	let clientsSha: string;
	let docsSha: string;

	beforeAll(() => {
		fixtureRepo = fs.mkdtempSync(
			path.join(os.tmpdir(), "brief-catalog-fixture-"),
		);
		for (const args of [
			["init", "-q"],
			["config", "user.email", "fixture@example.com"],
			["config", "user.name", "Fixture"],
		])
			expect(git(args, fixtureRepo).status).toBe(0);
		expect(
			git(["commit", "--allow-empty", "-m", "base"], fixtureRepo).status,
		).toBe(0);
		baseSha = git(["rev-parse", "HEAD"], fixtureRepo).stdout.trim();
		fs.mkdirSync(path.join(fixtureRepo, "clients"));
		fs.writeFileSync(
			path.join(fixtureRepo, "clients/x.ts"),
			"export const x = 1;\n",
		);
		expect(git(["add", "clients/x.ts"], fixtureRepo).status).toBe(0);
		expect(git(["commit", "-m", "clients"], fixtureRepo).status).toBe(0);
		clientsSha = git(["rev-parse", "HEAD"], fixtureRepo).stdout.trim();
		fs.mkdirSync(path.join(fixtureRepo, "docs"));
		fs.writeFileSync(path.join(fixtureRepo, "docs/y.md"), "docs\n");
		expect(git(["add", "docs/y.md"], fixtureRepo).status).toBe(0);
		expect(git(["commit", "-m", "docs"], fixtureRepo).status).toBe(0);
		docsSha = git(["rev-parse", "HEAD"], fixtureRepo).stdout.trim();
	});

	afterAll(() => {
		fs.rmSync(fixtureRepo, { recursive: true, force: true });
	});

	const fixtureEnv = () => ({
		PI_LENS_CATALOG_PATH: writeFixture("catalog", FIXTURE_CATALOG),
		PI_LENS_AGENTS_PATH: writeFixture("agents", FIXTURE_AGENTS),
	});

	let fixtureDir: string | undefined;
	function writeFixture(name: string, content: string): string {
		fixtureDir ??= fs.mkdtempSync(
			path.join(os.tmpdir(), "brief-catalog-fixture-docs-"),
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
		// Pinned SHAs: this PR's docs-only commit, so the case survives later
		// history (the diff stays the docs commit, 3 files).
		const docsOnly = runCli(
			[
				"--diff",
				"2befad2c3566c1e6a9c19326be6f3b5c5342e710",
				"--head",
				"423d5e484e90a036e51649727535fdcf33293b80",
				"--json",
			],
			REPO_ROOT,
		);
		expect(docsOnly.status).toBe(0);
		const payload = JSON.parse(docsOnly.stdout) as {
			base: string;
			head: string;
			changedFiles: string[];
			blocks: unknown[];
		};
		expect(payload.head).toBe("423d5e484e90a036e51649727535fdcf33293b80");
		// The docs commit matches no block: the selection is empty, not failed.
		expect(payload.changedFiles).toHaveLength(3);
		expect(payload.blocks).toEqual([]);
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
