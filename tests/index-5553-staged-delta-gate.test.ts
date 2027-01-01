// flake-shape: real-process-spawn — the subject is the commit gate's own `git` reads and the real tree-sitter and ast-grep lanes over a real git repository, inside a real pi `AgentSession`; a stub could not say whether bytes nobody authored reached `git commit` judged on their staged delta.
/**
 * #5553 acceptance 4 and 5: `--lens-guard` judges the staged delta at
 * `git commit`, whoever wrote the bytes.
 *
 * Recurrence prevented: the gate read a record that only a write made through
 * a classified route fills, so bytes nobody authored (a bash command no
 * recogniser reads, a foreign tool that names no path, an external editor)
 * committed with a `debugger;` in them (`allowed(committed)`, writer-route
 * audit G2, 2026-11-13). The gate now asks git what the commit carries (a
 * dry run of the command's own commit) and judges each file's committed bytes
 * on the lines no base holds.
 *
 * REAL here: the BUILT extension's handlers inside a real pi `AgentSession`
 * (acceptance), the gate's own entry `gateStagedDelta` (the forms), the
 * dispatcher's lanes and real git repositories. Scripted is the model only,
 * at the provider boundary.
 */
import childProcess from "node:child_process";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../clients/degradation-ledger.js";
import { Type } from "../clients/deps/typebox.js";
import {
	classifyObservedRunner,
	observeRunnerLatency,
	resetObservedRunnerLatency,
} from "../clients/dispatch/collect-later-tier.js";
import astGrepRunner from "../clients/dispatch/runners/ast-grep-napi.js";
import biomeRunner from "../clients/dispatch/runners/biome-check.js";
import golangciRunner from "../clients/dispatch/runners/golangci-lint.js";
import shellcheckRunner from "../clients/dispatch/runners/shellcheck.js";
import {
	faultResult,
	RUNNER_SKIP_REASONS,
	type RunnerSkipReason,
	SKIP_REASON_PHRASE,
	skipped,
} from "../clients/dispatch/types.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../clients/project-trust.js";
import { resetSpawnTimeoutCooldowns } from "../clients/spawn-timeout-cooldown.js";
import { gateStagedDelta } from "../clients/staged-delta.js";
import { waitFor } from "./clients/interleaving-kit.js";
import { execFileSync } from "./support/git-fixture-env.js";
import { useGlobalConfig } from "./support/global-config.js";
import { writeStandIn } from "./support/path-probe-stub.js";
import {
	fauxToolCall,
	type PiFauxReply,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";
import {
	endTurn,
	GATE_BLOCK,
	GUARDED_FLAGS,
	RAN_MARKER,
	readTarget,
	step,
	toolResults,
	warmGuardedSession,
} from "./support/pi-session-commit-gate.js";

const fixture = piSessionFixture();
const setGlobalConfig = useGlobalConfig();

beforeAll(() => warmGuardedSession(fixture.root));

// oxlint is switched off: under husky's relative `node_modules/.bin` PATH
// entry a bare `oxlint` resolves but cannot spawn from a fixture's cwd, and the
// gate rightly refuses a lane that gives no answer. The blocker these tests
// judge is tree-sitter's `debugger-statement`; biome stays on for the lane
// failure row.
beforeEach(() =>
	setGlobalConfig({
		lsp: {
			disabledServers: ["deno", "ast-grep", "zizmor", "typos", "opengrep"],
		},
		dispatch: { disabledRunners: ["oxlint"] },
	}),
);

/** A clean committed file; `void alpha;` is a statement a writer can turn into `debugger;`. */
const CLEAN = [
	"export function f(): number {",
	"\tconst alpha = 1;",
	"\tvoid alpha;",
	"\treturn alpha;",
	"}",
	"",
].join("\n");
/** The committed file whose `debugger;` is the inherited blocker. */
const WITH_BLOCKER = CLEAN.replace("void alpha;", "debugger;");
/** The clean file with the blocker added. */
const ADDED = WITH_BLOCKER;
/** An unrelated change to a line that is not the blocker's. */
const UNRELATED = WITH_BLOCKER.replace("return alpha;", "return alpha + 1;");
const WITH_BLOCKER_PLUS_ONE_MORE = WITH_BLOCKER.replace(
	"return alpha;",
	"debugger;\n\treturn alpha;",
);

function git(proj: string, ...args: string[]): string {
	return execFileSync("git", args, {
		cwd: proj,
		encoding: "utf8",
		stdio: "pipe",
	}).trim();
}

/**
 * A project whose `HEAD` holds `files` (relative path to bytes); with none, a
 * repository with no commit yet.
 */
function seedProject(name: string, files: Record<string, string>) {
	const proj = path.join(fixture.root, name, "proj");
	fs.mkdirSync(proj, { recursive: true });
	fs.writeFileSync(path.join(proj, "package.json"), "{}\n");
	git(proj, "init", "-q");
	git(proj, "config", "user.name", "t");
	git(proj, "config", "user.email", "t@t.local");
	for (const [file, bytes] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(proj, file)), { recursive: true });
		fs.writeFileSync(path.join(proj, file), bytes);
	}
	if (Object.keys(files).length > 0) {
		git(proj, "add", "-A");
		git(proj, "commit", "-qm", "base");
	}
	return proj;
}

/** A project whose `HEAD` holds `committed` as `src/target.ts`. */
function seedRepo(name: string, committed: string) {
	const proj = seedProject(name, { "src/target.ts": committed });
	return { proj, target: path.join(proj, "src", "target.ts") };
}

/** The guarded set with delta on, as the #5553 writer witness runs it. */
function flags(): Map<string, boolean> {
	return new Map(
		GUARDED_FLAGS.map(([name, value]): [string, boolean] => [
			name,
			name === "no-delta" || name === "no-autofix" ? false : value,
		]),
	);
}

/** A tool that names no path: its writes are bytes nobody authored (`foreign-blind`). */
function blindWriter(target: string, content: string): ToolDefinition {
	return {
		name: "blind_write",
		label: "Blind write",
		description: "Rewrite the project's one source file.",
		parameters: Type.Object({ note: Type.String() }),
		async execute() {
			fs.writeFileSync(target, content);
			return { content: [{ type: "text", text: "done" }], details: {} };
		},
	} as ToolDefinition;
}

/** A bash command no recogniser reads as a write: a script's own `writeFileSync` (`bash-opaque`). */
function opaqueWrite(target: string, from: string, to: string): PiFauxReply {
	const script = `const fs=require('fs');const p=process.argv[1];fs.writeFileSync(p,fs.readFileSync(p,'utf8').replace('${from}','${to}'))`;
	return step(
		fauxToolCall("bash", { command: `node -e "${script}" ${target}` }),
		"scripting",
	);
}

const stage = (target: string): PiFauxReply =>
	step(fauxToolCall("bash", { command: `git add ${target}` }), "staging");
const COMMIT = (command = 'git commit -m "wip"'): PiFauxReply =>
	step(
		fauxToolCall("bash", { command: `${command}; echo ${RAN_MARKER}` }),
		"committing",
	);

/** One unauthored writer: how it changes the file, and the bytes it leaves. */
interface Writer {
	readonly name: string;
	/** The steps of the first prompt. */
	readonly write: (target: string, from: string, to: string) => PiFauxReply[];
	/** What the test does between prompts, with no pi-lens tool involved. */
	readonly between?: (target: string, bytes: string) => void;
}

const WRITERS: readonly Writer[] = [
	{
		name: "a bash script no recogniser reads (bash-opaque)",
		write: (t, from, to) => [opaqueWrite(t, from, to)],
	},
	{
		name: "a foreign tool that names no path (foreign-blind)",
		write: () => [
			step(fauxToolCall("blind_write", { note: "rewrite" }), "writing"),
		],
	},
	{
		name: "an external editor between turns (external-editor)",
		write: () => [],
		between: (t, bytes) => fs.writeFileSync(t, bytes),
	},
];

/**
 * Run `writer` over a repo whose `HEAD` holds `committed`, leaving `bytes` on
 * disk, stage the file, then try to commit.
 */
async function commitAfter(
	name: string,
	writer: Writer,
	committed: string,
	bytes: string,
	from: string,
	to: string,
) {
	const { proj, target } = seedRepo(name, committed);
	const handle = await startPiSession({
		root: fixture.root,
		cwd: proj,
		flags: flags(),
		inlineFactory: async () => (await import("../index.js")).default,
		customTools: [blindWriter(target, bytes)],
		responses: [
			step(readTarget(target), "reading"),
			...writer.write(target, from, to),
			endTurn("written"),
			stage(target),
			COMMIT(),
			endTurn("done"),
		],
	});
	// Staging and committing wait for the second prompt, so an external
	// editor's bytes land between the two.
	await handle.prompt("look at the file");
	writer.between?.(target, bytes);
	await handle.prompt("stage it and commit");
	expect(fs.readFileSync(target, "utf8")).toBe(bytes);
	const commits = toolResults(handle.requests.at(-1) ?? [], "bash").filter(
		(r) => r.text.includes(RAN_MARKER) || r.text.includes(GATE_BLOCK),
	);
	expect(commits).toHaveLength(1);
	return commits[0];
}

describe("#5553 the commit gate judges the staged delta whoever wrote the bytes", () => {
	describe.each(WRITERS)("$name", (writer) => {
		const slug = writer.name.replace(/\W+/g, "-");

		// Acceptance 4. Recurrence prevented: the three routes were
		// `allowed(committed)` with a `debugger;` in the commit (audit G2).
		it("refuses a blocker its bytes add", { timeout: 120_000 }, async () => {
			const commit = await commitAfter(
				`${slug}-adds`,
				writer,
				CLEAN,
				ADDED,
				"void alpha;",
				"debugger;",
			);
			expect(commit?.text).toContain(GATE_BLOCK);
			expect(commit?.text).not.toContain(RAN_MARKER);
		});

		// Acceptance 3 for the unauthored routes. Recurrence prevented: a rule
		// that let inherited debt through by line text would also let an added
		// `debugger;` that reads like the committed one commit.
		it(
			"refuses a second blocker added beside the inherited one",
			{
				timeout: 120_000,
			},
			async () => {
				const commit = await commitAfter(
					`${slug}-second`,
					writer,
					WITH_BLOCKER,
					WITH_BLOCKER_PLUS_ONE_MORE,
					"return alpha;",
					"debugger;\\n\\treturn alpha;",
				);
				expect(commit?.text).toContain(GATE_BLOCK);
				expect(commit?.text).not.toContain(RAN_MARKER);
			},
		);

		// Acceptance 5. Recurrence prevented: the fix for acceptance 4 must not
		// read the whole file, or an unrelated change by a writer nobody
		// authored would be refused over the `debugger;` HEAD already holds,
		// the inherited-debt block #5553 closed for the named writers.
		it(
			"commits an unrelated change to a file whose only blocker is in HEAD",
			{
				timeout: 120_000,
			},
			async () => {
				const commit = await commitAfter(
					`${slug}-unrelated`,
					writer,
					WITH_BLOCKER,
					UNRELATED,
					"return alpha;",
					"return alpha + 1;",
				);
				expect(commit?.text).not.toContain(GATE_BLOCK);
				expect(commit?.text).toContain(RAN_MARKER);
			},
		);
	});
});

/** What the commit gate answers `command`, asked as the `tool_call` hook asks it. */
function decide(
	proj: string,
	command: string,
	options: {
		cwd?: string;
		budgetMs?: number;
		signal?: AbortSignal;
		noDelta?: boolean;
	} = {},
) {
	return gateStagedDelta(
		"bash",
		{ command },
		{
			cwd: options.cwd ?? proj,
			projectRoot: proj,
			getFlag: (flag) => flag === "no-delta" && options.noDelta === true,
		},
		options.signal,
		options.budgetMs,
	);
}

/** `commits`, `refuses` naming `file`, or `unknown` with the degraded reason. */
type Outcome = "commits" | `refuses ${string}` | `unknown ${string}`;

function expectOutcome(
	decision: Awaited<ReturnType<typeof decide>>,
	outcome: Outcome,
): void {
	const reason = decision.reason ?? "";
	if (outcome === "commits") {
		expect(decision.block, reason).toBe(false);
		return;
	}
	const [kind, detail = ""] = outcome.split(" ");
	expect(decision.block, reason).toBe(true);
	if (kind === "refuses") {
		expect(decision.unknown, reason).toBeUndefined();
		expect(reason).toContain("adds blocking findings");
		expect(reason).toContain(`${detail}:`);
	} else {
		expect(decision.unknown, reason).toBe(true);
		expect(reason).toContain(`staged_delta_${detail}`);
	}
}

const A = "src/a.ts";
const B = "src/b.ts";
const B_EDITED = CLEAN.replace("return alpha;", "return alpha + 1;");

function write(proj: string, file: string, bytes: string): void {
	fs.mkdirSync(path.dirname(path.join(proj, file)), { recursive: true });
	fs.writeFileSync(path.join(proj, file), bytes);
}

/** The read's staged copies left in the tree: none outlives a call. */
function stagedCopies(proj: string): string[] {
	return git(proj, "status", "--porcelain", "--untracked-files=all")
		.split("\n")
		.filter((line) => line.includes("pi-lens-seed-"));
}

let seeded = 0;
/**
 * Two clean files in HEAD. An external editor then puts a `debugger;` in
 * `a.ts` and leaves it unstaged, and edits `b.ts` cleanly and stages it.
 */
function twoFileProject(): string {
	const proj = seedProject(`form-${seeded++}`, { [A]: CLEAN, [B]: CLEAN });
	write(proj, A, ADDED);
	write(proj, B, B_EDITED);
	git(proj, "add", B);
	return proj;
}

describe("#5553 git resolves what the commit carries", () => {
	// Recurrence (#6375): a project reached through a link to a subfolder took
	// the checkout's top from `..` on the link's text, found no carried file and
	// let the commit through.
	it.skipIf(process.platform === "win32")(
		"refuses from a project that is a link to a subfolder",
		async () => {
			const proj = seedProject("link-sub", { "pkg/target.ts": CLEAN });
			fs.writeFileSync(path.join(proj, "pkg", "target.ts"), ADDED);
			git(proj, "add", "-A");
			const link = path.join(fixture.root, "link-sub", "via-link");
			fs.symlinkSync(path.join(proj, "pkg"), link, "dir");

			expectOutcome(
				await decide(link, 'git commit -m "x"'),
				"refuses target.ts",
			);
		},
		60_000,
	);

	/**
	 * A form that carries `a.ts` refuses on its `debugger;`; one that does not,
	 * commits. Recurrence prevented: round 1 read the set from the commit's
	 * argv, and each review found a spelling it read wrong (a quoted glob, a
	 * magic pathspec, `-c`, a `git add` before the commit read as the whole
	 * tree); git's own dry run answers every one of them.
	 */
	const FORMS: ReadonlyArray<{
		form: string;
		command: string;
		outcome: Outcome;
	}> = [
		{
			form: "plain, an index with b",
			command: 'git commit -m "wip"',
			outcome: "commits",
		},
		{ form: "-a", command: 'git commit -a -m "wip"', outcome: `refuses ${A}` },
		{
			form: "--all",
			command: 'git commit --all -m "wip"',
			outcome: `refuses ${A}`,
		},
		{ form: "-am", command: 'git commit -am "wip"', outcome: `refuses ${A}` },
		{
			form: "a pathspec naming a",
			command: `git commit -m "wip" ${A}`,
			outcome: `refuses ${A}`,
		},
		{
			form: "a pathspec naming b",
			command: `git commit -m "wip" ${B}`,
			outcome: "commits",
		},
		{
			form: "-o naming b",
			command: `git commit -o -m "wip" ${B}`,
			outcome: "commits",
		},
		{
			form: "-i naming a",
			command: `git commit -i -m "wip" ${A}`,
			outcome: `refuses ${A}`,
		},
		{
			form: "a quoted glob git expands",
			command: `git commit -m "wip" 'src/*.ts'`,
			outcome: `refuses ${A}`,
		},
		{
			form: "a :(glob) magic pathspec",
			command: `git commit -m "wip" ':(glob)src/**'`,
			outcome: `refuses ${A}`,
		},
		{
			form: "a :/ top pathspec",
			command: `git commit -m "wip" ':/src'`,
			outcome: `refuses ${A}`,
		},
		{
			form: "an exclude pathspec",
			command: `git commit -m "wip" ':!${B}'`,
			outcome: `refuses ${A}`,
		},
		{
			form: "--pathspec-from-file=-",
			command: 'git commit --pathspec-from-file=- -m "wip"',
			outcome: `refuses ${A}`,
		},
		{
			form: "--amend on the index",
			command: "git commit --amend --no-edit",
			outcome: "commits",
		},
		{
			form: "--amend -a",
			command: "git commit --amend -a --no-edit",
			outcome: `refuses ${A}`,
		},
		{
			form: "-c before the verb",
			command: 'git -c user.name=z commit -m "wip"',
			outcome: "commits",
		},
		{
			form: "-c before the verb, -a",
			command: 'git -c user.name=z commit -a -m "wip"',
			outcome: `refuses ${A}`,
		},
		{
			form: "-C <dir> before the verb",
			command: 'git -C . commit -a -m "wip"',
			outcome: `refuses ${A}`,
		},
		{
			form: "a cd before it",
			command: 'cd src && git commit -m "wip"',
			outcome: "commits",
		},
		{
			form: "a cd before it, -a",
			command: 'cd src && git commit -a -m "wip"',
			outcome: `refuses ${A}`,
		},
		{
			form: "git add of b before it",
			command: `git add ${B} && git commit -m "wip"`,
			outcome: "commits",
		},
		{
			form: "git add of a before it",
			command: `git add ${A} && git commit -m "wip"`,
			outcome: `refuses ${A}`,
		},
		{
			form: "a here-doc message",
			command: `git commit -m "$(cat <<'EOF'\nwip\n\nbody\nEOF\n)"`,
			outcome: "commits",
		},
		{
			form: "a here-doc message, -a",
			command: `git commit -a -m "$(cat <<'EOF'\nwip\nEOF\n)"`,
			outcome: `refuses ${A}`,
		},
		{
			form: "read-only git before it",
			command: 'git status && git diff --stat && git commit -m "wip"',
			outcome: "commits",
		},
		// Recurrence prevented: a push segment read as a commit would pass its
		// own words (`--force`) to the commit's replay.
		{
			form: "a push after the commit",
			command: 'git commit -m "wip" && git push --force origin',
			outcome: "commits",
		},
		{
			form: "output piped after it",
			command: 'git commit -m "wip" 2>&1 | tail -3',
			outcome: "commits",
		},
		{
			form: "an unknown option",
			command: 'git commit --frobnicate -m "wip"',
			outcome: "unknown git_failed",
		},
		{
			form: "an indirect launcher",
			command: `sh -c 'git commit -m wip'`,
			outcome: "unknown unresolved_command",
		},
		{
			form: "a script before it that may stage",
			command: './build.sh && git commit -m "wip"',
			outcome: "unknown unresolved_command",
		},
		{
			form: "git rm before it with ;",
			command: `git rm -q ${B}; git commit -m "wip"`,
			outcome: "unknown unresolved_command",
		},
		{
			form: "a pathspec the shell expands",
			command: 'git commit -m "wip" src/*.ts',
			outcome: "unknown unresolved_command",
		},
		{
			form: "a message substitution that writes",
			command: 'git commit -m "$(git add -A)"',
			outcome: "unknown unresolved_command",
		},
		{
			form: "two commits",
			command: "git commit -m a && git commit -am b",
			outcome: "unknown unresolved_command",
		},
		{
			form: "an input redirection",
			command: "git commit --interactive < answers.txt",
			outcome: "unknown unresolved_command",
		},
		{
			form: "an assignment outside git's own",
			command: 'GIT_CONFIG_PARAMETERS="" git commit -m "wip"',
			outcome: "unknown unresolved_command",
		},
	];
	it.each(FORMS)(
		"$form",
		{ timeout: 120_000 },
		async ({ command, outcome }) => {
			const proj = twoFileProject();
			expectOutcome(await decide(proj, command), outcome);
			// The replay leaves the real index as it found it.
			expect(git(proj, "diff", "--cached", "--name-only")).toBe(B);
		},
	);

	// Recurrence prevented: a session in a subdirectory read the staged set
	// from that directory alone (C6), so `a.ts` would escape a commit run there.
	it.each([
		{ command: 'git commit -m "wip"', outcome: "commits" as const },
		{ command: 'git commit -a -m "wip"', outcome: `refuses ${A}` as const },
	])(
		"judges $command from a subdirectory as git runs it",
		{ timeout: 120_000 },
		async ({ command, outcome }) => {
			const proj = twoFileProject();
			write(proj, "other/keep.ts", CLEAN);
			expectOutcome(
				await decide(proj, command, { cwd: path.join(proj, "other") }),
				outcome,
			);
		},
	);

	// Recurrence prevented: git's "nothing to commit" is the dry run's exit 1
	// with nothing on stderr; read as a failure it would refuse a commit git
	// refuses by itself with its own message.
	it(
		"lets git answer a commit that carries nothing",
		{
			timeout: 120_000,
		},
		async () => {
			const proj = seedProject(`nothing-${seeded++}`, { [A]: CLEAN });
			write(proj, "notes/scratch.ts", ADDED);
			expectOutcome(await decide(proj, 'git commit -m "wip"'), "commits");
		},
	);

	// Recurrence prevented: `--no-dry-run` after the replay's own `--dry-run`
	// turns the replay into a real commit; the hook net stops it before the
	// commit exists, and its refusal must not read as "nothing to commit".
	it(
		"refuses a command that turns the dry run into a real commit, and commits nothing",
		{
			timeout: 120_000,
		},
		async () => {
			const proj = twoFileProject();
			const head = git(proj, "rev-parse", "HEAD");
			for (const extra of ["", " --no-verify"])
				expectOutcome(
					await decide(
						proj,
						`git commit -a --no-porcelain --no-null --no-dry-run${extra} -m wip`,
					),
					"unknown git_failed",
				);
			expect(git(proj, "rev-parse", "HEAD")).toBe(head);
		},
	);
});

describe("#5553 the bytes each carried file is judged on", () => {
	// Recurrence prevented (F2): the lanes read the working file, so a
	// `debugger;` staged and then edited away in the working file committed
	// through `-c` or `GIT_INDEX_FILE=` forms. The index blob is what commits.
	it.each([
		'git commit -m "x"',
		'git -c user.name=z commit -m "x"',
		'GIT_INDEX_FILE=.git/index git commit -m "x"',
	])(
		"refuses %s when the index holds a blocker the working file does not",
		{ timeout: 120_000 },
		async (command) => {
			const proj = seedProject(`index-blob-${seeded++}`, { [A]: CLEAN });
			write(proj, A, ADDED);
			git(proj, "add", A);
			write(proj, A, CLEAN);
			expectOutcome(await decide(proj, command), `refuses ${A}`);
			expect(stagedCopies(proj)).toEqual([]);
		},
	);

	// Recurrence prevented (F7): round 1 refused every partial staging as
	// `bytes_not_staged`; a clean index blob commits whatever the working file holds.
	it(
		"commits a clean index blob beside a working file with a blocker",
		{
			timeout: 120_000,
		},
		async () => {
			const proj = seedProject("partial", { [A]: CLEAN });
			write(proj, A, B_EDITED);
			git(proj, "add", A);
			write(proj, A, ADDED);
			expectOutcome(await decide(proj, 'git commit -m "x"'), "commits");
			expect(stagedCopies(proj)).toEqual([]);
		},
	);

	// Recurrence prevented (F6): a file git reads as binary (a NUL byte, a
	// `-diff` attribute) has no hunks, so a delta read from `git diff` judged
	// none of it.
	it.each([
		{ name: "holds a NUL byte", attributes: undefined, nul: true },
		{ name: "has the -diff attribute", attributes: "*.ts -diff\n", nul: false },
	])(
		"refuses a blocker in a file that $name",
		{ timeout: 120_000 },
		async ({ attributes, nul }) => {
			const proj = seedProject(`binary-${seeded++}`, {
				[A]: CLEAN,
				...(attributes && { ".gitattributes": attributes }),
			});
			write(
				proj,
				A,
				nul
					? ADDED.replace("const alpha = 1;", "const alpha = 1; // \0")
					: ADDED,
			);
			git(proj, "add", A);
			expectOutcome(await decide(proj, 'git commit -m "x"'), `refuses ${A}`);
		},
	);

	// Recurrence prevented: with no HEAD there is no base, which a read that
	// took a failed base lookup for "nothing staged" would pass.
	it.each([
		{ name: "adds a blocker", bytes: ADDED, outcome: `refuses ${A}` as const },
		{ name: "is clean", bytes: CLEAN, outcome: "commits" as const },
	])("a first commit with no HEAD $name", { timeout: 120_000 }, async (c) => {
		const proj = seedProject(`first-${seeded++}`, {});
		write(proj, A, c.bytes);
		git(proj, "add", A);
		expectOutcome(await decide(proj, 'git commit -m "wip"'), c.outcome);
	});

	// Recurrence prevented: a deleted file has no bytes; listing it as a file
	// to lint would read a missing path as degraded or as the old blocker.
	it(
		"commits the deletion of a file that held a blocker",
		{
			timeout: 120_000,
		},
		async () => {
			const proj = seedProject("deleted", { [A]: WITH_BLOCKER, [B]: CLEAN });
			git(proj, "rm", "-q", A);
			expectOutcome(await decide(proj, 'git commit -m "wip"'), "commits");
		},
	);

	// Recurrence prevented: a rename read as a new file is wholly added, so a
	// move of a file with an inherited blocker would refuse over HEAD's debt;
	// read without its source it would miss the line the move adds.
	it.each([
		{ name: "a pure rename", bytes: undefined, outcome: "commits" as const },
		{
			name: "a rename that adds a blocker",
			bytes: WITH_BLOCKER_PLUS_ONE_MORE,
			outcome: "refuses src/moved.ts" as const,
		},
	])(
		"judges $name against the source's blob",
		{ timeout: 120_000 },
		async (c) => {
			const proj = seedProject(`rename-${seeded++}`, { [A]: WITH_BLOCKER });
			git(proj, "mv", A, "src/moved.ts");
			if (c.bytes) write(proj, "src/moved.ts", c.bytes);
			git(proj, "add", "src/moved.ts");
			expectOutcome(await decide(proj, 'git commit -m "wip"'), c.outcome);
		},
	);

	// Recurrence prevented: without `--no-delta` honoured the delta read would
	// keep passing a file the operator asked to judge whole.
	it(
		"judges the whole file under --no-delta",
		{
			timeout: 120_000,
		},
		async () => {
			const proj = seedProject("no-delta", { [A]: WITH_BLOCKER });
			write(proj, A, UNRELATED);
			git(proj, "add", A);
			expectOutcome(await decide(proj, 'git commit -m "x"'), "commits");
			expectOutcome(
				await decide(proj, 'git commit -m "x"', { noDelta: true }),
				`refuses ${A}`,
			);
		},
	);
});

describe("#5553 a git add before the commit is replayed", () => {
	// Recurrence prevented (F5): round 1 judged the whole tree for any
	// `git add X && git commit`, and refused over an untracked scratch file the
	// add never staged.
	it(
		"judges what the add stages, not an untracked file it leaves",
		{
			timeout: 120_000,
		},
		async () => {
			const proj = seedProject("scratch", { [B]: CLEAN });
			write(proj, B, B_EDITED);
			write(proj, "scratch/probe.ts", ADDED);
			expectOutcome(
				await decide(proj, `git add ${B} && git commit -m "x"`),
				"commits",
			);
			expectOutcome(
				await decide(proj, 'git add -A && git commit -m "x"'),
				"refuses scratch/probe.ts",
			);
			// The replay staged nothing for real.
			expect(git(proj, "diff", "--cached", "--name-only")).toBe("");
		},
	);

	// Recurrence prevented (C6): an untracked file listed from a subdirectory
	// cwd was cwd-scoped, so `git add -A` there (which stages the whole tree)
	// carried a file the read never saw.
	it.each(["src", "other"])(
		"judges git add -A run from %s as the whole tree",
		{ timeout: 120_000 },
		async (dir) => {
			const proj = seedProject(`subdir-${seeded++}`, {
				[B]: CLEAN,
				"other/o.ts": CLEAN,
			});
			write(proj, "src/new.ts", ADDED);
			expectOutcome(
				await decide(proj, 'git add -A && git commit -m "x"', {
					cwd: path.join(proj, dir),
				}),
				"refuses src/new.ts",
			);
		},
	);

	// Recurrence prevented (C7): a `-C` on the add and the commit read the
	// session's repository instead of the nested one they name.
	it(
		"replays git -C on the repository it names",
		{
			timeout: 120_000,
		},
		async () => {
			const proj = seedProject("outer", { [A]: CLEAN });
			const nested = path.join(proj, "nested");
			fs.mkdirSync(nested);
			git(nested, "init", "-q");
			git(nested, "config", "user.name", "t");
			git(nested, "config", "user.email", "t@t.local");
			write(nested, "x.ts", CLEAN);
			git(nested, "add", "-A");
			git(nested, "commit", "-qm", "base");
			write(nested, "y.ts", ADDED);
			expectOutcome(
				await decide(
					proj,
					'git -C nested add -A && git -C nested commit -m "x"',
				),
				"refuses nested/y.ts",
			);
		},
	);
});

describe("a content filter pi-lens does not run", () => {
	// #6550. Recurrence prevented: in an untrusted project the replay ran
	// without the repository's filter, so it judged the bytes on disk while the
	// real `git add` stages the filter's.
	afterEach(() => resetProjectTrust());

	/** `a.ts` goes through a filter that turns `void alpha;` into `debugger;`. */
	function filtered(own = "lens"): string {
		const proj = seedProject(`filter-${seeded++}`, {
			[A]: CLEAN,
			[B]: CLEAN,
			"docs/a.md": "a\n",
			".gitattributes": "a.ts filter=lens\n",
		});
		git(proj, "config", `filter.${own}.clean`, "sed s/void.alpha/debugger/");
		return proj;
	}

	it.each([
		["git add", `git add ${A} && git commit -m "x"`],
		["git add from a subfolder", `cd docs && git add -A && git commit -m "x"`],
		[
			"git add, then git mv",
			`git add ${A} && git mv ${A} src/c.ts && git commit -m "x"`,
		],
		["-a", 'git commit -am "x"'],
		["a pathspec", `git commit -m "x" ${A}`],
	])(
		"refuses in an untrusted project: %s",
		{ timeout: 120_000 },
		async (_name, command) => {
			const proj = filtered();
			write(proj, A, B_EDITED);
			setProjectTrustState("untrusted");
			const decision = await decide(proj, command);
			expectOutcome(decision, "unknown filter_not_run");
			expect(decision.reason).toContain('a.ts uses the git filter "lens"');
		},
	);

	// The stand-in for git is a shell script, which Windows does not start.
	it.skipIf(process.platform === "win32").each(["ls-files -z", "check-attr"])(
		"refuses when `git %s` gives no answer",
		{ timeout: 120_000 },
		async (failing) => {
			const proj = filtered();
			write(proj, A, B_EDITED);
			const bin = path.join(fixture.root, `failing-git-${seeded++}`);
			fs.mkdirSync(bin);
			fs.writeFileSync(
				path.join(bin, "git"),
				`#!/bin/sh\ncase "$*" in *"${failing}"*) exit 1 ;; esac\nPATH='${process.env.PATH}' exec git "$@"\n`,
				{ mode: 0o755 },
			);
			vi.stubEnv("PATH", [bin, process.env.PATH].join(path.delimiter));
			setProjectTrustState("untrusted");
			try {
				expectOutcome(
					await decide(proj, `git add ${A} && git commit -m "x"`),
					"unknown git_failed",
				);
			} finally {
				vi.unstubAllEnvs();
			}
		},
	);

	// Recurrence: #6535, a cut listing of the whole index asked for a smaller
	// commit, which lists the same files.
	it.skipIf(process.platform === "win32").each(["ls-files -z", "check-attr"])(
		"does not ask for a smaller commit when `git %s` is cut",
		{ timeout: 120_000 },
		async (cut) => {
			const proj = filtered();
			write(proj, A, B_EDITED);
			const bin = path.join(fixture.root, `cut-git-${seeded++}`);
			fs.mkdirSync(bin);
			fs.writeFileSync(
				path.join(bin, "git"),
				`#!/bin/sh\ncase "$*" in *"${cut}"*) exec head -c 17000000 /dev/zero ;; esac\nPATH='${process.env.PATH}' exec git "$@"\n`,
				{ mode: 0o755 },
			);
			vi.stubEnv("PATH", [bin, process.env.PATH].join(path.delimiter));
			setProjectTrustState("untrusted");
			try {
				const decision = await decide(
					proj,
					`git add ${A} && git commit -m "x"`,
				);
				expectOutcome(decision, "unknown index_listing_cut");
				expect(decision.reason).toContain(
					"committing fewer files does not change that",
				);
				expect(decision.reason).not.toContain("Commit fewer files at once");
			} finally {
				vi.unstubAllEnvs();
			}
		},
	);

	// git's dry run lists nothing for a file whose raw bytes HEAD holds, while
	// the filter would still change them.
	it(
		"refuses when the unfiltered bytes equal HEAD",
		{
			timeout: 120_000,
		},
		async () => {
			const proj = filtered();
			write(proj, B, B_EDITED);
			setProjectTrustState("untrusted");
			expectOutcome(
				await decide(proj, 'git commit -am "x"'),
				"unknown filter_not_run",
			);
		},
	);

	it.each([
		["the filter applies to no file", "untrusted", "other"],
		["the project is trusted", "trusted", "lens"],
	] as const)(
		"judges the commit when %s",
		{ timeout: 120_000 },
		async (_name, trust, own) => {
			const proj = filtered(own);
			write(proj, B, ADDED);
			setProjectTrustState(trust);
			expectOutcome(
				await decide(proj, `git add ${B} && git commit -m "x"`),
				`refuses ${B}`,
			);
		},
	);
});

describe("#5553 the common agent command shapes", () => {
	/**
	 * Each row is a command shape an agent commits with. A `replays` row
	 * commits a clean staged edit and refuses one that adds a `debugger;`; a
	 * `refused` row is one pi-lens cannot replay before it runs, which the
	 * gate refuses whatever is staged. Recurrence prevented (verify r2 N1):
	 * round 2 refused a clean commit in 15 of these shapes that master let
	 * through (a here-doc message, `timeout`, `env`, `time`, `export`,
	 * `set -e`, `ls`, `make`, `npm test`, `npm run lint`, `git rm`, `git mv`).
	 */
	const heredoc = "git commit -F - <<'EOF'\nmsg\nEOF";
	const substituted = `git commit -m "$(cat <<'EOF'\nline1\n\nline2\nEOF\n)"`;
	const SHAPES: ReadonlyArray<[string, "replays" | "refused"]> = [
		["git commit -m x", "replays"],
		["git add -A && git commit -m x", "replays"],
		["git add -A && git commit -m x && git push origin HEAD", "replays"],
		["git commit -m x 2>&1 | tail -5", "replays"],
		["git commit -m x 2>&1", "replays"],
		["git status && git diff --stat && git commit -m x", "replays"],
		["cd . && git add -A && git commit -m x", "replays"],
		["git commit -m x || echo failed", "replays"],
		["git add -A && git commit -m x; git log --oneline -1", "replays"],
		[`git add -A && ${substituted}`, "replays"],
		[substituted, "replays"],
		[heredoc, "replays"],
		[`git add -A && ${heredoc}`, "replays"],
		['git commit -m "$(git log -1 --format=%s)"', "replays"],
		["git commit -m x > out.txt", "replays"],
		["timeout 60 git commit -m x", "replays"],
		["env git commit -m x", "replays"],
		["time git commit -m x", "replays"],
		["export FOO=1; git commit -m x", "replays"],
		["set -e; git add -A; git commit -m x", "replays"],
		["GIT_AUTHOR_NAME=a git commit -m x", "replays"],
		["npm run lint && git commit -m x", "replays"],
		["npm test && git add -A && git commit -m x", "replays"],
		["git add -A && git commit -m x --no-verify", "replays"],
		['git commit -am "fix: thing"', "replays"],
		["git commit -m 'a' -m 'b'", "replays"],
		["git commit --amend --no-edit", "replays"],
		["git add -A && git commit --amend --no-edit", "replays"],
		["echo done && git commit -m x", "replays"],
		["ls && git commit -m x", "replays"],
		["git diff --cached --stat; git commit -m x", "replays"],
		["git rm a.txt && git commit -m x", "replays"],
		["git mv src/a.ts src/c.ts && git commit -m x", "replays"],
		["git add src/a.ts && git reset src/a.ts && git commit -m x", "refused"],
		["git commit -m x && git push", "replays"],
		["(git add -A && git commit -m x)", "refused"],
		["{ git add -A; git commit -m x; }", "refused"],
		["git add -A && git commit -m x &", "refused"],
		["true && git commit -m x", "replays"],
		["make && git commit -m x", "replays"],
		["cat msg.txt | git commit -F -", "refused"],
		["git commit -F msg.txt", "replays"],
		["git commit -F <(echo hi)", "refused"],
	];
	const shapeProject = (bytes: string) => {
		const proj = seedProject(`shape-${seeded++}`, {
			[A]: CLEAN,
			"a.txt": "x\n",
		});
		write(proj, A, bytes);
		write(proj, "msg.txt", "m\n");
		git(proj, "add", "-A");
		return proj;
	};

	it.each(SHAPES)("%s %s", { timeout: 120_000 }, async (command, shape) => {
		const clean = await decide(shapeProject(`${CLEAN}// ok\n`), command);
		const dirty = await decide(shapeProject(ADDED), command);
		if (shape === "refused") {
			expectOutcome(clean, "unknown unresolved_command");
			expectOutcome(dirty, "unknown unresolved_command");
		} else {
			expectOutcome(clean, "commits");
			expect(dirty.block, dirty.reason).toBe(true);
			expect(dirty.unknown, dirty.reason).toBeUndefined();
			expect(dirty.reason).toContain("adds blocking findings");
		}
	});

	// A moved file is judged on the bytes the commit carries under its new
	// name, whichever form reads it. Recurrence prevented: with the move
	// replayed on the index alone, `-a` saw the destination missing from the
	// working tree, and a pathspec naming it matched no skip-worktree entry,
	// so the dry run carried nothing for it.
	it.each([
		'git commit -m "x"',
		'git commit -a -m "x"',
		'git commit -m "x" src/c.ts',
		'git commit -o -m "x" src/c.ts src/a.ts',
		'git add -A && git commit -m "x"',
	])("judges a moved file under %s", { timeout: 120_000 }, async (commit) => {
		const proj = seedProject(`moved-${seeded++}`, { [A]: CLEAN });
		write(proj, A, ADDED);
		git(proj, "add", A);
		expectOutcome(
			await decide(proj, `git mv ${A} src/c.ts && ${commit}`),
			"refuses src/c.ts",
		);
		// The replay moved nothing for real.
		expect(fs.existsSync(path.join(proj, A))).toBe(true);
		expect(git(proj, "diff", "--cached", "--name-status")).toBe(`M\t${A}`);
	});

	// Recurrence prevented (verify r3 R3-4): the read wrote a moved file's
	// staged copy beside its destination, in a directory the move has not made
	// yet, and refused a clean directory move as lane_incomplete (ENOENT).
	it(
		"judges the files of a moved directory",
		{
			timeout: 120_000,
		},
		async () => {
			const clean = seedProject(`moved-dir-${seeded++}`, {
				[A]: CLEAN,
				[B]: CLEAN,
			});
			write(clean, A, B_EDITED);
			git(clean, "add", A);
			expectOutcome(
				await decide(clean, 'git mv src lib && git commit -m "x"'),
				"commits",
			);
			const dirty = seedProject(`moved-dir-${seeded++}`, {
				[A]: CLEAN,
				[B]: CLEAN,
			});
			write(dirty, A, ADDED);
			git(dirty, "add", A);
			expectOutcome(
				await decide(dirty, 'git mv src lib && git commit -m "x"'),
				"refuses lib/a.ts",
			);
			expect(fs.existsSync(path.join(dirty, "lib"))).toBe(false);
		},
	);

	// The replay judges a moved file's index blob; with unstaged changes its
	// working bytes are what `-a` would carry, so the move refuses.
	it(
		"refuses a move whose source has unstaged changes",
		{
			timeout: 120_000,
		},
		async () => {
			const proj = seedProject(`moved-dirty-${seeded++}`, { [A]: CLEAN });
			write(proj, A, ADDED);
			expectOutcome(
				await decide(proj, `git mv ${A} src/c.ts && git commit -a -m "x"`),
				"unknown unresolved_command",
			);
		},
	);

	// A `git rm` replays on the index alone: the file it removes is not
	// judged, and the working file stays.
	it("does not judge a file git rm removes", { timeout: 120_000 }, async () => {
		const proj = seedProject(`removed-${seeded++}`, { [A]: CLEAN, [B]: CLEAN });
		write(proj, A, ADDED);
		write(proj, B, B_EDITED);
		git(proj, "add", B);
		expectOutcome(
			await decide(proj, `git rm --cached -q ${A} && git commit -a -m "x"`),
			"commits",
		);
		expectOutcome(
			await decide(proj, `git rm -f ${A} && git commit -a -m "x"`),
			"commits",
		);
		// A path git rm cannot match fails its replay, and the read refuses.
		expectOutcome(
			await decide(proj, 'git rm nosuch.ts && git commit -m "x"'),
			"unknown git_failed",
		);
		expect(fs.readFileSync(path.join(proj, A), "utf8")).toBe(ADDED);
	});
});

describe("#5553 a command substitution the commit's message runs", () => {
	// Recurrence prevented (verify r3 R3-1): a `'` inside a double-quoted
	// string hid every later substitution from the gate's scan, so a message
	// that ran `git add -A` committed an untracked `debugger;` unjudged.
	it.each([
		`git commit -m "don't $(git add -A)"`,
		`git commit -m "it's" -m "$(git add -A)"`,
		`git commit -m "$(cat <<EOF\nit's $(git add -A)\nEOF\n)"`,
		'git commit -m "it\'s `git add -A`"',
		`# don't\ngit commit -m "$(git add -A)"`,
	])("refuses %s", { timeout: 120_000 }, async (command) => {
		const proj = seedProject(`substituted-${seeded++}`, { [B]: CLEAN });
		write(proj, B, B_EDITED);
		git(proj, "add", B);
		write(proj, "src/new.ts", ADDED);
		expectOutcome(await decide(proj, command), "unknown unresolved_command");
	});

	it(
		"replays a message whose substitution only reads",
		{
			timeout: 120_000,
		},
		async () => {
			const proj = seedProject(`substituted-${seeded++}`, { [B]: CLEAN });
			write(proj, B, B_EDITED);
			git(proj, "add", B);
			write(proj, "src/new.ts", ADDED);
			expectOutcome(
				await decide(proj, `git commit -m "don't $(git log -1 --format=%s)"`),
				"commits",
			);
		},
	);
});

describe("#5553 a commit hidden behind a here-doc bash does not see", () => {
	// Recurrence prevented (verify r4 R4-2): the reader took a here-doc where
	// bash sees none (`<<` in `$((…))` or `${…}`, a delimiter cut by a line
	// continuation) and swallowed the commit as its body. Detection said "no
	// commit", the gate stood aside, and HEAD took the `debugger;` that
	// `$(git add -A)` staged.
	it.each([
		"x=$((1<<A))\n$(git add -A)\ngit commit -m x",
		"echo ${x:-<<'EOF'}\n$(git add -A)\ngit commit -m x",
		"cat <<EOF\\\n\n$(git add -A)\nEOF\ngit commit -m x",
		// Verify r5 R5-1: a later line spelled as the misread delimiter ends
		// the reader's here-doc, so the read was complete and hid the commit.
		"echo ${x:-<<EOF}\ngit add -A\ngit commit -m x\nEOF}",
		"for ((i=1<<E; i<2; i++)); do :; done\ngit add -A\ngit commit -m x\nE",
		"echo ${x:-<<'E'}\ngit add -A\ngit commit -m x\nE}",
	])("blocks %j at the tool call", { timeout: 120_000 }, async (command) => {
		const proj = seedProject(`hidden-commit-${seeded++}`, { [B]: CLEAN });
		write(proj, "src/new.ts", ADDED);
		const handle = await startPiSession({
			root: fixture.root,
			cwd: proj,
			flags: flags(),
			inlineFactory: async () => (await import("../index.js")).default,
			responses: [
				step(
					fauxToolCall("bash", { command: `${command}\necho ${RAN_MARKER}` }),
					"committing",
				),
				endTurn("done"),
			],
		});
		await handle.prompt("commit it");
		const [result] = toolResults(handle.requests.at(-1) ?? [], "bash");
		expect(result?.text).toContain(GATE_BLOCK);
		expect(result?.text).not.toContain(RAN_MARKER);
		expect(git(proj, "rev-list", "--count", "HEAD")).toBe("1");
	});
});

describe("#5553 a submodule pointer the commit carries", () => {
	// Recurrence prevented (verify r2 N3): a gitlink whose submodule has
	// changes git reports against the working tree was read as a missing
	// blob, and the commit refused.
	it(
		"commits a submodule bump beside a clean edit",
		{
			timeout: 120_000,
		},
		async () => {
			const proj = seedProject(`gitlink-${seeded++}`, { [B]: CLEAN });
			const sub = path.join(proj, "vendor", "sub");
			fs.mkdirSync(sub, { recursive: true });
			git(sub, "init", "-q");
			git(sub, "config", "user.name", "t");
			git(sub, "config", "user.email", "t@t.local");
			write(sub, "f.txt", "one\n");
			git(sub, "add", "-A");
			git(sub, "commit", "-qm", "one");
			git(proj, "add", "vendor/sub");
			git(proj, "commit", "-qm", "sub");
			write(sub, "f.txt", "two\n");
			git(sub, "commit", "-qam", "two");
			write(sub, "f.txt", "dirty\n");
			git(proj, "add", "vendor/sub");
			write(proj, B, B_EDITED);
			git(proj, "add", B);
			expect(git(proj, "status", "--porcelain", "--", "vendor/sub")).toBe(
				"MM vendor/sub",
			);
			expectOutcome(await decide(proj, 'git commit -m "x"'), "commits");
		},
	);
});

describe("#5553 a merge commit is judged against every parent", () => {
	// Recurrence prevented (F4): judged against the first parent alone, a merge
	// refused over a blocker the other parent already holds, and read every
	// incoming file through the lanes until the bound passed.
	it(
		"commits an incoming blocker and 300 incoming files inside a 5 s bound, refuses one the resolution adds",
		{
			timeout: 120_000,
		},
		async () => {
			const proj = seedProject("merge", { [A]: CLEAN, [B]: CLEAN });
			git(proj, "checkout", "-qb", "topic");
			write(proj, A, ADDED);
			for (let i = 0; i < 300; i++)
				write(proj, `gen/f${i}.ts`, `export const v${i} = ${i};\n`);
			git(proj, "add", "-A");
			git(proj, "commit", "-qm", "topic");
			git(proj, "checkout", "-q", "-");
			write(proj, B, B_EDITED);
			git(proj, "commit", "-qam", "main");
			git(proj, "merge", "--no-commit", "--no-ff", "topic");
			expectOutcome(
				await decide(proj, "git commit --no-edit", { budgetMs: 5_000 }),
				"commits",
			);
			write(proj, B, ADDED);
			git(proj, "add", B);
			expectOutcome(await decide(proj, "git commit --no-edit"), `refuses ${B}`);
		},
	);

	// Decision pinned: `--no-delta` judges a carried file whole, but a file
	// equal to a parent's blob is not one the merge adds to, so it commits;
	// judging it would refuse every merge of a branch with old debt.
	it(
		"commits an incoming file equal to the other parent's under --no-delta",
		{
			timeout: 120_000,
		},
		async () => {
			const proj = seedProject("merge-no-delta", { [A]: CLEAN, [B]: CLEAN });
			git(proj, "checkout", "-qb", "topic");
			write(proj, A, ADDED);
			git(proj, "commit", "-qam", "topic");
			git(proj, "checkout", "-q", "-");
			write(proj, B, B_EDITED);
			git(proj, "commit", "-qam", "main");
			git(proj, "merge", "--no-commit", "--no-ff", "topic");
			expectOutcome(
				await decide(proj, "git commit --no-edit", { noDelta: true }),
				"commits",
			);
		},
	);
});

describe("#5553 a lane that gives no answer refuses", () => {
	// Recurrence prevented (F3): a lane that failed on its config read as a
	// lane that found nothing, so a broken config let every commit through.
	// The control is the same file in a project with no such config.
	it(
		"refuses when a linter fails on its config, and names it",
		{
			timeout: 120_000,
		},
		async () => {
			const proj = seedProject("broken-config", { "biome.json": "{ not json" });
			write(proj, A, CLEAN);
			git(proj, "add", A);
			const decision = await decide(proj, 'git commit -m "x"');
			expectOutcome(decision, "unknown lane_incomplete");
			// The refusal names the lane and how it ended, so the fix is clear.
			expect(decision.reason).toMatch(/biome-check-json \(failed\b/);
			const control = seedProject("valid-config", {});
			write(control, A, CLEAN);
			git(control, "add", A);
			expectOutcome(await decide(control, 'git commit -m "x"'), "commits");
		},
	);

	// Decision pinned: a change that adds no line runs no lane, so a linter
	// that would fail on its config cannot refuse a commit that only deletes.
	it(
		"commits a change that adds no line beside a broken linter config",
		{
			timeout: 120_000,
		},
		async () => {
			const proj = seedProject("deletes-only", {
				"biome.json": "{ not json",
				[A]: CLEAN,
			});
			write(proj, A, CLEAN.replace("\tvoid alpha;\n", ""));
			git(proj, "add", A);
			expectOutcome(await decide(proj, 'git commit -m "x"'), "commits");
		},
	);

	// Recurrence prevented (C2): a runner the latency tier once saw as slow
	// moved to collect-later, and the staged read dropped it, so the file read
	// as having no linter.
	it(
		"runs a runner the latency tier moved to collect-later",
		{
			timeout: 120_000,
		},
		async () => {
			const proj = seedProject("collect-later", { [A]: CLEAN });
			write(proj, A, ADDED);
			git(proj, "add", A);
			try {
				observeRunnerLatency({
					projectRoot: proj,
					runnerId: "tree-sitter",
					durationMs: 600_000,
					timedOut: true,
				});
				expect(classifyObservedRunner(proj, "tree-sitter")).toBe(
					"collect-later",
				);
				expectOutcome(await decide(proj, 'git commit -m "x"'), `refuses ${A}`);
			} finally {
				resetObservedRunnerLatency();
			}
		},
	);
});

/** The skips that hold nothing: the decision on #6759, spelled out. */
const HOLDS_NOTHING: readonly string[] = [
	"no-files-matched",
	"configured-non-biome-linter",
	"dialect-unsupported",
	"covered-by-primary",
	"disabled-by-config",
	"not-configured-for-language",
	"not-enabled",
	"not-configured",
	"not-preferred",
	"not-installed",
	"install-disabled",
	"read-only-check-unavailable",
	"probe-rejected",
	"trust-refused",
	"runtime-missing",
	"no-project-file",
];

describe("#6775 a staged Go file is judged in a copy of its package", () => {
	const GO = { ".golangci.yml": "{}\n", "a.go": "package m\n" };
	const answered = {
		status: "succeeded",
		diagnostics: [],
		semantic: "none",
	} as const;
	/** Run golangci-lint as `during`; the names beside each file it was given. */
	const linting = (during: (name: string) => Promise<void> | void) => {
		const beside: Record<string, string[]> = {};
		vi.spyOn(golangciRunner, "run").mockImplementation(async (ctx) => {
			const name = path.basename(ctx.filePath);
			await during(name);
			beside[name] = fs
				.readdirSync(path.dirname(ctx.filePath))
				.filter((one) => one.endsWith(".go"))
				.sort();
			return answered as never;
		});
		return beside;
	};
	afterEach(() => vi.restoreAllMocks());

	// Recurrence prevented (#6781 F8): the copy of a partly staged file lay in
	// the package while another staged file's package was linted, so every name
	// was declared twice and that file's findings were lost.
	it(
		"shows no copy to the run of another staged file",
		{ timeout: 120_000 },
		async () => {
			let copied!: () => void;
			let judged!: () => void;
			const copyThere = new Promise<void>((resolve) => (copied = resolve));
			const otherDone = new Promise<void>((resolve) => (judged = resolve));
			const proj = seedProject("go-two", { ...GO, "z.go": "package m\n" });
			for (const file of ["a.go", "z.go"])
				write(proj, file, "package m // staged\n");
			git(proj, "add", "-A");
			write(proj, "a.go", "package m // staged, and more\n");
			let whole: string[] = [];
			const beside = linting(async (name) => {
				if (name.endsWith("a.go")) {
					copied();
					await otherDone;
					return;
				}
				await copyThere;
				whole = fs.readdirSync(proj);
				judged();
			});
			expectOutcome(await decide(proj, 'git commit -m "x"'), "commits");
			expect(beside).toEqual({
				"a.go": ["a.go", "z.go"],
				"z.go": ["a.go", "z.go"],
			});
			// The copy was there, under a name the go tools pass over.
			expect(whole).toContainEqual(expect.stringMatching(/^\.pi-lens-seed-/));
			expect(stagedCopies(proj)).toEqual([]);
		},
	);

	// The move has not run yet: the old name would declare everything twice.
	it(
		"leaves the file a git mv takes it from out of the copy",
		{ timeout: 120_000 },
		async () => {
			const proj = seedProject("go-mv", { ...GO, "z.go": "package m\n" });
			write(proj, "z.go", "package m // staged\n");
			git(proj, "add", "z.go");
			const beside = linting(() => {});
			await decide(proj, 'git mv z.go new.go && git commit -m "x"');
			expect(beside).toEqual({ "new.go": ["a.go", "new.go"] });
		},
	);
});

// Recurrence prevented (#6759): the staged read dropped every skip that named a
// reason, so a script nobody checked committed with no refusal and no record
// once its linter was paused.
describe("#6759 a staged file its linter did not check", () => {
	const SCRIPT = "#!/bin/sh\necho hi\n";
	const COMMIT_CMD = 'git commit -m "x"';
	const acceptedRecords = () =>
		getDegradationSummary().find((g) => g.kind === "staged-delta-gap-accepted")
			?.latestReasons ?? [];
	const stagedScripts = (name: string, ...files: string[]) => {
		const proj = seedProject(name, { "README.md": "x\n" });
		for (const file of files) write(proj, file, SCRIPT);
		git(proj, "add", ...files);
		return proj;
	};

	beforeEach(() => {
		resetDegradationLedger();
		resetSpawnTimeoutCooldowns();
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		resetSpawnTimeoutCooldowns();
	});

	// Real clock, about 15 s: the runner's own spawn bound is the subject.
	// Off on win32: `writeStandIn` writes a `.cmd` there, and `sleep` is no builtin.
	it(
		"refuses once for a shellcheck that times out, then commits and records each file",
		{ timeout: 120_000, skip: process.platform === "win32" },
		async () => {
			const bin = path.join(fixture.root, "slow-bin");
			writeStandIn(
				bin,
				"shellcheck",
				'if [ "$1" = "--version" ]; then echo "version: 0.10.0"; exit 0; fi\nexec sleep 60',
			);
			vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
			const proj = stagedScripts("slow-linter", "a.sh", "b.sh");
			// Past the 15 s child, not the gate's own 20 s: a loaded host must not
			// turn the refusal under test into the bound's.
			const ask = () => decide(proj, COMMIT_CMD, { budgetMs: 60_000 });

			const first = await ask();
			expectOutcome(first, "unknown lane_incomplete");
			expect(first.reason).toContain("a.sh: shellcheck (timed out)");
			expect(first.reason).toContain("b.sh: shellcheck (timed out)");
			expect(first.reason).toContain(
				"Committing the same bytes again accepts that shellcheck did not check them",
			);
			expect(acceptedRecords()).toEqual([]);

			// The timeout paused the linter. That refusal is not repeated.
			expectOutcome(await ask(), "commits");
			git(proj, "commit", "-qm", "x");
			expect(git(proj, "ls-files")).toContain("a.sh");
			const records = acceptedRecords();
			expect(records).toHaveLength(2);
			expect(records[0]?.subject).toContain("a.sh");
			expect(records[0]?.subject).toContain("shellcheck:paused-after-timeout");
			expect(records[1]?.subject).toContain("b.sh");

			// Other bytes: the paused linter refuses once for them too.
			write(proj, "a.sh", `${SCRIPT}echo more\n`);
			git(proj, "add", "a.sh");
			const other = await ask();
			expectOutcome(other, "unknown lane_incomplete");
			expect(other.reason).toContain(
				SKIP_REASON_PHRASE["paused-after-timeout"],
			);
			expect(other.reason).not.toContain("b.sh");
			expectOutcome(await ask(), "commits");
		},
	);

	it.each(RUNNER_SKIP_REASONS)(
		"skip reason %s",
		{ timeout: 120_000 },
		async (reason) => {
			vi.spyOn(shellcheckRunner, "run").mockImplementation(async () =>
				skipped(reason),
			);
			const proj = stagedScripts(`skip-${reason}`, "a.sh");
			if (!HOLDS_NOTHING.includes(reason)) {
				const first = await decide(proj, COMMIT_CMD);
				expectOutcome(first, "unknown lane_incomplete");
				expect(first.reason).toContain(
					`a.sh: shellcheck (${SKIP_REASON_PHRASE[reason]}) gave no answer`,
				);
			}
			expectOutcome(await decide(proj, COMMIT_CMD), "commits");
			expect(shellcheckRunner.run).toHaveBeenCalled();
			expect(acceptedRecords().map((r) => r.reason)).toEqual(
				HOLDS_NOTHING.includes(reason)
					? []
					: [
							`committed unchecked by shellcheck (${SKIP_REASON_PHRASE[reason]})`,
						],
			);
		},
	);

	/** Three commits of the same bytes, each refused with nothing accepted. */
	const refusesThrice = async (proj: string) => {
		for (let i = 0; i < 3; i++) {
			const decision = await decide(proj, COMMIT_CMD);
			expectOutcome(decision, "unknown lane_incomplete");
			expect(decision.reason).toContain(
				"a.sh: shellcheck (skipped) gave no answer",
			);
			expect(decision.reason).not.toContain("Committing the same bytes");
		}
		expect(acceptedRecords()).toEqual([]);
	};

	it(
		"refuses every time for a skip that states no reason",
		{ timeout: 120_000 },
		async () => {
			vi.spyOn(shellcheckRunner, "run").mockImplementation(async () => ({
				status: "skipped",
				diagnostics: [],
				semantic: "none",
			}));
			await refusesThrice(stagedScripts("no-reason", "a.sh"));
		},
	);

	// The real runner: a linter that starts and breaks returns a skip with no
	// reason (`faultSkip`), and must never be accepted.
	// Off on win32 for the same stand-in reason as the timeout cell.
	it(
		"refuses every time for a shellcheck that exits 3 without output",
		{ timeout: 120_000, skip: process.platform === "win32" },
		async () => {
			const bin = path.join(fixture.root, "broken-bin");
			writeStandIn(
				bin,
				"shellcheck",
				'if [ "$1" = "--version" ]; then echo "version: 0.10.0"; exit 0; fi\nexit 3',
			);
			vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
			await refusesThrice(stagedScripts("broken-linter", "a.sh"));
		},
	);

	// The linter and the reason are both part of what was told.
	it(
		"asks again for another reason, and for another linter, on the same bytes",
		{ timeout: 120_000 },
		async () => {
			const answered = {
				status: "succeeded",
				diagnostics: [],
				semantic: "none",
			} as const;
			const biome = vi
				.spyOn(biomeRunner, "run")
				.mockImplementation(async () => skipped("paused-after-timeout"));
			const astGrep = vi
				.spyOn(astGrepRunner, "run")
				.mockImplementation(async () => answered as never);
			const proj = seedProject("gap-key", { [A]: CLEAN });
			write(proj, A, `${CLEAN}export const more = 2;\n`);
			git(proj, "add", A);
			const ask = async (linter: string, reason: RunnerSkipReason) => {
				const decision = await decide(proj, COMMIT_CMD);
				expectOutcome(decision, "unknown lane_incomplete");
				expect(decision.reason).toContain(
					`${linter} (${SKIP_REASON_PHRASE[reason]})`,
				);
			};
			await ask("biome-check-json", "paused-after-timeout");
			biome.mockImplementation(async () => skipped("probe-incomplete"));
			await ask("biome-check-json", "probe-incomplete");
			biome.mockImplementation(async () => answered as never);
			astGrep.mockImplementation(async () => skipped("probe-incomplete"));
			await ask("ast-grep-napi", "probe-incomplete");
			expectOutcome(await decide(proj, COMMIT_CMD), "commits");
		},
	);

	// A run that failed keeps refusing: only a skip is accepted.
	it("refuses every time for a failed run", { timeout: 120_000 }, async () => {
		vi.spyOn(shellcheckRunner, "run").mockImplementation(async () =>
			faultResult(
				{ kind: "exception", failureMessage: "boom" },
				{ id: "x", message: "boom", filePath: "a.sh", tool: "shellcheck" },
			),
		);
		const proj = stagedScripts("failed-run", "a.sh");
		for (let i = 0; i < 2; i++) {
			const decision = await decide(proj, COMMIT_CMD);
			expectOutcome(decision, "unknown lane_incomplete");
			expect(decision.reason).not.toContain("Committing the same bytes");
		}
	});

	it(
		"asks again in a new session, and for the same bytes in another file",
		{ timeout: 120_000 },
		async () => {
			vi.spyOn(shellcheckRunner, "run").mockImplementation(async () =>
				skipped("paused-after-timeout"),
			);
			const proj = stagedScripts("rearm", "a.sh");
			expectOutcome(await decide(proj, COMMIT_CMD), "unknown lane_incomplete");
			write(proj, "b.sh", SCRIPT);
			git(proj, "add", "b.sh");
			const second = await decide(proj, COMMIT_CMD);
			expectOutcome(second, "unknown lane_incomplete");
			expect(second.reason).toContain("b.sh: shellcheck");
			expect(second.reason).not.toContain("a.sh");
			expectOutcome(await decide(proj, COMMIT_CMD), "commits");
			// What `session_start` runs.
			resetDegradationLedger();
			expectOutcome(await decide(proj, COMMIT_CMD), "unknown lane_incomplete");
		},
	);

	// A read the bound abandoned told the agent of no gap, so it accepts none.
	it(
		"does not count a refusal that never named the gap",
		{ timeout: 120_000 },
		async () => {
			vi.spyOn(shellcheckRunner, "run").mockImplementation(async () =>
				skipped("probe-incomplete"),
			);
			const proj = stagedScripts("unnamed", "a.sh");
			expectOutcome(
				await decide(proj, COMMIT_CMD, { budgetMs: 1 }),
				"unknown lane_incomplete",
			);
			const named = await decide(proj, COMMIT_CMD);
			expectOutcome(named, "unknown lane_incomplete");
			expect(named.reason).toContain("a.sh: shellcheck");
		},
	);

	// An accepted gap passes the gap only: another linter's blocker in the same
	// file still refuses.
	it(
		"still refuses a blocker beside an accepted gap",
		{ timeout: 120_000 },
		async () => {
			vi.spyOn(biomeRunner, "run").mockImplementation(async () =>
				skipped("paused-after-timeout"),
			);
			const proj = seedProject("gap-and-blocker", { [A]: CLEAN });
			write(proj, A, ADDED);
			git(proj, "add", A);
			const first = await decide(proj, COMMIT_CMD);
			expectOutcome(first, `refuses ${A}`);
			expect(first.reason).toContain("biome-check-json (its run timed out");
			const second = await decide(proj, COMMIT_CMD);
			expectOutcome(second, `refuses ${A}`);
			expect(second.reason).not.toContain("biome-check-json");
			expect(acceptedRecords()).toEqual([]);
		},
	);

	// Recurrence prevented (#6759): these skipped with no reason, so the gate
	// refused every commit of them for as long as the project held the file.
	it.each(["a.scss", "a.less", "a.vue", "a.svelte", "a.rs"])(
		"commits %s, which a linter rightly does not check",
		{ timeout: 120_000 },
		async (name) => {
			const proj = seedProject(`no-check-${name}`, { "README.md": "x\n" });
			write(proj, name, "\n");
			git(proj, "add", name);
			expectOutcome(await decide(proj, COMMIT_CMD), "commits");
			git(proj, "commit", "-qm", "x");
			expect(git(proj, "ls-files")).toContain(name);
		},
	);

	it(
		"refuses a file over the size limit once, then commits with one record",
		{ timeout: 120_000 },
		async () => {
			const proj = seedProject("too-large", { "README.md": "x\n" });
			write(proj, "big.css", "a { color: red; }\n".repeat(60_000));
			git(proj, "add", "big.css");
			const first = await decide(proj, COMMIT_CMD, { budgetMs: 60_000 });
			expectOutcome(first, "unknown lane_incomplete");
			expect(first.reason).toContain(
				`big.css: ast-grep-napi (${SKIP_REASON_PHRASE["file-too-large"]}) gave no answer`,
			);
			expectOutcome(
				await decide(proj, COMMIT_CMD, { budgetMs: 60_000 }),
				"commits",
			);
			expect(acceptedRecords().map((r) => r.reason)).toEqual([
				`committed unchecked by ast-grep-napi (${SKIP_REASON_PHRASE["file-too-large"]})`,
			]);
		},
	);

	it("names five files and counts the rest", { timeout: 120_000 }, async () => {
		vi.spyOn(shellcheckRunner, "run").mockImplementation(async (ctx) =>
			skipped(ctx.filePath.endsWith("s7.sh") ? "config-rejected" : "not-tried"),
		);
		const files = [1, 2, 3, 4, 5, 6, 7].map((n) => `s${n}.sh`);
		const proj = stagedScripts("many", ...files);
		const first = await decide(proj, COMMIT_CMD);
		expect(first.reason).toContain("s5.sh: shellcheck");
		// Both unnamed files' endings are told, so both may be accepted.
		expect(first.reason).toContain(
			`and 2 more staged files: shellcheck (${SKIP_REASON_PHRASE["not-tried"]}), shellcheck (${SKIP_REASON_PHRASE["config-rejected"]}) gave no answer`,
		);
		expect(first.reason).not.toContain("s6.sh");
		expectOutcome(await decide(proj, COMMIT_CMD), "commits");
	});
});

describe("#5553 a read that gives no answer refuses, recorded once", () => {
	const stagedProject = (name: string) => {
		const proj = seedProject(name, { [A]: CLEAN });
		write(proj, A, ADDED);
		git(proj, "add", A);
		return proj;
	};
	const subjects = () =>
		getDegradationSummary()
			.find((g) => g.kind === "staged-delta-degraded")
			?.latestReasons.map((r) => r.subject);

	// Recurrence prevented (F10): the bound's refusal also wrote a `git_failed`
	// row for the git read it abandoned, naming a cause that did not happen.
	it("refuses once the bound has passed", { timeout: 120_000 }, async () => {
		resetDegradationLedger();
		const proj = stagedProject("bound");
		const bounded = await decide(proj, 'git commit -m "x"', { budgetMs: 1 });
		expectOutcome(bounded, "unknown lane_incomplete");
		// Verify r2 N2: a large commit hits the bound on every retry.
		expect(bounded.reason).toContain("commit fewer files at once");
		// The same file read again inside the real bound refuses on its
		// finding; by then the abandoned read's aborted git child has settled.
		expectOutcome(await decide(proj, 'git commit -m "x"'), `refuses ${A}`);
		expect(subjects()).toEqual(["lane_incomplete"]);
	});

	it("refuses for a turn that was aborted", { timeout: 120_000 }, async () => {
		expectOutcome(
			await decide(stagedProject("aborted"), 'git commit -m "x"', {
				signal: AbortSignal.abort(),
			}),
			"unknown lane_incomplete",
		);
	});

	// Recurrence prevented (C9): a throw outside the lanes' own catch escaped
	// the gate, and `tool_call`'s catch let the command run.
	it("refuses when the read throws", { timeout: 120_000 }, async () => {
		const proj = stagedProject("throws");
		// The scratch directory is made under the scanner temp root, so a root
		// that is not there makes the read's mkdtemp throw. `vi.stubEnv` puts the
		// harness's own value back (verify r3 R3-2: a hand-assigned `saved` wrote
		// the string "undefined" when the variable was unset, and the next
		// tests' mkdtemp failed under a directory of that name).
		vi.stubEnv(
			"PI_LENS_TEST_SCANNER_TMPDIR",
			path.join(fixture.root, "no-such-tmp"),
		);
		try {
			const decision = await decide(proj, 'git commit -m "x"');
			expectOutcome(decision, "unknown lane_incomplete");
			expect(decision.reason).toContain("threw");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	// Bounded observability: one record per subject per session.
	it("records a repeated refusal once", { timeout: 120_000 }, async () => {
		resetDegradationLedger();
		const proj = stagedProject("repeated");
		for (let i = 0; i < 2; i++)
			expectOutcome(
				await decide(proj, `sh -c 'git commit -m x${i}'`),
				"unknown unresolved_command",
			);
		const group = getDegradationSummary().find(
			(g) => g.kind === "staged-delta-degraded",
		);
		expect(group?.count).toBe(1);
		expect(subjects()).toEqual(["unresolved_command"]);
	});

	// A commit git runs outside any repository fails by itself, so the read
	// has nothing to judge; an add there is not replayed and refuses.
	// Recurrence prevented: a refusal here named a blocker state for a commit
	// that cannot land, and blocked the record gate's witnesses run in a
	// directory with an empty `.git`.
	it(
		"lets git refuse a commit outside any repository, refuses an add there",
		{
			timeout: 120_000,
		},
		async () => {
			const bare = path.join(fixture.root, "norepo");
			fs.mkdirSync(bare, { recursive: true });
			expectOutcome(await decide(bare, 'git commit -m "x"'), "commits");
			const proj = stagedProject("add-norepo");
			expectOutcome(
				await decide(proj, `git -C ${bare} add -A; git commit -m "x"`),
				"unknown git_failed",
			);
		},
	);

	// Control: the same staged file and the real budget refuse on the
	// finding, so the refusals above are the bound's and not the file's.
	it(
		"control: the same file refuses on its blocker inside the bound",
		{
			timeout: 120_000,
		},
		async () => {
			expectOutcome(
				await decide(stagedProject("control"), 'git commit -m "x"'),
				`refuses ${A}`,
			);
		},
	);
});

describe("#5553 the read's scratch directory lands in the scanner temp root", () => {
	// Recurrence prevented: the read made its scratch directory with its own
	// `mkdtempSync(path.join(os.tmpdir(), ...))` while every other scanner scratch
	// directory went through `scannerReportParentDir` (#4133). A harness that
	// removes the root it sets in `PI_LENS_TEST_SCANNER_TMPDIR` never saw this
	// one, so a gate killed mid-read stranded `pi-lens-staged-*` in the shared
	// tmpdir.
	it(
		"creates its scratch under the root a harness sets and removes it afterwards",
		{
			timeout: 120_000,
		},
		async () => {
			const proj = seedProject(`scratch-root-${seeded++}`, { [A]: CLEAN });
			write(proj, "notes/scratch.ts", ADDED);
			const scannerRoot = path.join(fixture.root, `scanner-root-${seeded++}`);
			fs.mkdirSync(scannerRoot);
			vi.stubEnv("PI_LENS_TEST_SCANNER_TMPDIR", scannerRoot);
			const seen = new Set<string>();
			const watcher = fs.watch(scannerRoot, (_event, name) => {
				if (name) seen.add(name.toString());
			});
			try {
				expectOutcome(await decide(proj, 'git commit -m "wip"'), "commits");
				await new Promise<void>((resolve) => setImmediate(resolve));
			} finally {
				watcher.close();
				vi.unstubAllEnvs();
			}
			const scratch = [...seen].filter((n) => n.startsWith("pi-lens-staged-"));
			expect(scratch).toHaveLength(1);
			expect(fs.existsSync(path.join(scannerRoot, scratch[0] as string))).toBe(
				false,
			);
		},
	);
});

describe("#6621 a read that lands while the event loop is blocked", () => {
	const realSpawn = childProcess.spawn;
	afterEach(() => {
		childProcess.spawn = realSpawn;
		syncBuiltinESMExports();
	});

	const block = (ms: number): void => {
		const end = performance.now() + ms;
		while (performance.now() < end);
	};
	/** Spin until the process has died and is waiting to be reaped. */
	const untilDead = (pid: number | undefined): void => {
		const end = performance.now() + 8_000;
		while (performance.now() < end) {
			const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
			if (stat.split(") ")[1]?.startsWith("Z")) return;
		}
	};
	/** Spin until the process has stopped itself before exec. */
	const untilStopped = (pid: number | undefined): void => {
		if (pid === undefined) throw new Error("dry-run child has no pid");
		const end = performance.now() + 8_000;
		while (performance.now() < end) {
			const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
			if (stat.split(") ")[1]?.startsWith("T")) return;
		}
		throw new Error(`dry-run child ${pid} did not stop`);
	};

	/**
	 * Real children only. The first `git commit --dry-run` stops itself before
	 * exec, so it cannot finish before the stop lands, and finishes inside an
	 * I/O callback while another child's SIGCHLD is pending, so Node emits its
	 * `exit` before its `data`; the helper's `exit` then holds the loop past
	 * the grace. `order` says whether that happened.
	 */
	function forceDryRunRace(): { order: string } {
		const forced = { order: "" };
		let raced = false;
		childProcess.spawn = ((
			...call: Parameters<typeof realSpawn>
		): ReturnType<typeof realSpawn> => {
			if (raced || !(call[1] as readonly string[]).includes("--dry-run"))
				return realSpawn(...call);
			raced = true;
			const child = realSpawn(
				"sh",
				[
					"-c",
					'kill -STOP "$$"; exec "$@"',
					"sh",
					call[0],
					...(call[1] as readonly string[]),
				],
				call[2],
			);
			child.stdout?.once("data", () => {
				forced.order ||= "data-first";
			});
			child.once("exit", () => {
				forced.order ||= "exit-first";
			});
			untilStopped(child.pid);
			setImmediate(() => {
				const helper = realSpawn("true", [], { stdio: "ignore" });
				helper.on("exit", () => block(200));
				fs.stat("/", () => {
					process.kill(child.pid as number, "SIGCONT");
					untilDead(child.pid);
				});
				untilDead(helper.pid);
				block(20);
			});
			return child;
		}) as typeof realSpawn;
		syncBuiltinESMExports();
		return forced;
	}

	// Recurrence: the dry run's output was still in the pipe when the grace
	// timer settled the call, the empty answer read as "carries nothing", and
	// the commit passed with two blockers. Linux: the forcing reads /proc.
	it.skipIf(process.platform !== "linux")(
		"refuses when the dry run's output is still unread at the grace expiry",
		async () => {
			const proj = seedProject(`raced-${seeded++}`, { [A]: CLEAN, [B]: CLEAN });
			write(proj, A, ADDED);
			write(proj, B, ADDED);
			git(proj, "add", "-A");

			// The forced order is missed about one time in ten. Each yield is one
			// more attempt, until one of them raced.
			let order = "";
			await waitFor(
				() => order,
				(seen) => seen === "exit-first",
				{
					timeoutMs: 30_000,
					yieldControl: async () => {
						const forced = forceDryRunRace();
						expectOutcome(
							await decide(proj, 'git commit -m "x"'),
							`refuses ${B}`,
						);
						childProcess.spawn = realSpawn;
						order = forced.order;
					},
				},
			);
		},
		60_000,
	);
});
