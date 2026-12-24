// flake-shape: real-process-spawn — the claim is which programs a real git starts from a repository's settings; a stub starts none.
/**
 * #6550: in a project pi has not trusted, git starts no program the
 * repository's own settings name. Each row is one git command pi-lens runs.
 * Trusted, the row's programs start, so the fixture is known to work; untrusted,
 * the same command starts none.
 *
 * Recurrence: the first version of the gate turned off hooks and the file
 * monitor only, and `git status` after every edit still ran the content filter.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { planUntrustedGit } from "../../clients/git-own-programs.js";
import { captureGitDirtyPaths } from "../../clients/opaque-mutation-scan.js";
import { setProjectTrustState } from "../../clients/project-trust.js";
import {
	execFileSync,
	gitFixtureEnv,
	gitFixtureSpawnAsync,
} from "../support/git-fixture-env.js";
import { setupTestEnvironment } from "./test-utils.js";

let env: ReturnType<typeof setupTestEnvironment>;
let root: string;
let marks: string;
let missingBlob: string;

const slashed = (file: string) => file.replaceAll("\\", "/");
/** A command that leaves its name behind and then does `rest`. */
const program = (name: string, rest = ":") =>
	`touch '${slashed(path.join(marks, name))}'; ${rest}`;
const git = (...args: string[]) =>
	execFileSync("git", args, {
		cwd: root,
		encoding: "utf8",
		stdio: "pipe",
	}).trim();
const run = (
	args: string[],
	extra: Record<string, string> = {},
	input = "",
	cwd = root,
) => gitFixtureSpawnAsync(cwd, args, { env: extra, input });

beforeEach(() => {
	env = setupTestEnvironment("untrusted-git-");
	root = path.join(env.tmpDir, "repo");
	marks = path.join(env.tmpDir, "ran");
	fs.mkdirSync(root);
	fs.mkdirSync(marks);
	fs.mkdirSync(path.join(env.tmpDir, "no-hooks"));
	git("init", "-q");
	git("config", "user.name", "t");
	git("config", "user.email", "t@t.t");
	// A name with a dot, a space and capitals is written back unchanged.
	fs.writeFileSync(
		path.join(root, ".gitattributes"),
		"*.txt filter=My.f diff=My.d\n*.big filter=lfs\n",
	);
	fs.writeFileSync(path.join(root, "a.txt"), "a\n");
	fs.writeFileSync(path.join(root, "gone.md"), "gone\n");
	fs.writeFileSync(path.join(root, "x.big"), "big\n");
	git("add", ".");
	git("commit", "-qm", "one");
	missingBlob = git("rev-parse", "HEAD:gone.md");
	// The fixture is written as text: one `git config` start per key is slow.
	const settings: [section: string, lines: Record<string, string>][] = [
		[
			'filter "My.f"',
			{
				clean: program("clean", "cat"),
				smudge: program("smudge", "cat"),
				required: "true",
			},
		],
		['diff "My.d"', { textconv: program("textconv", "cat") }],
		["core", { fsmonitor: program("fsmonitor"), repositoryFormatVersion: "1" }],
		["interactive", { diffFilter: program("diff-filter", "cat") }],
		["color", { ui: "always" }],
		["diff", { external: program("external") }],
		[
			'trailer "my"',
			{ key: "X", command: program("trailer"), cmd: program("trailer") },
		],
		["gpg", { program: program("gpg") }],
		["commit", { gpgSign: "true" }],
		[
			'hook "own"',
			{ command: program("settings-hook"), event: "post-index-change" },
		],
		[
			'remote "origin"',
			{
				url: slashed(root),
				uploadpack: program("uploadpack"),
				promisor: "true",
			},
		],
		["extensions", { partialClone: "origin" }],
	];
	fs.appendFileSync(
		path.join(root, ".git", "config"),
		settings
			.flatMap(([section, lines]) => [
				`[${section}]`,
				...Object.entries(lines).map(([key, value]) => `${key} = "${value}"`),
			])
			.join("\n") + "\n",
	);
	fs.writeFileSync(
		path.join(root, ".git", "hooks", "post-index-change"),
		`#!/bin/sh\n${program("hook")}\n`,
		{ mode: 0o755 },
	);
	fs.rmSync(
		path.join(
			root,
			".git",
			"objects",
			missingBlob.slice(0, 2),
			missingBlob.slice(2),
		),
		{ force: true },
	);
	touchTree();
});

afterEach(() => {
	setProjectTrustState("unknown");
	env.cleanup();
});

/** Same size, new content and an old index, so git has to hash the file. */
function touchTree() {
	const file = path.join(root, "a.txt");
	fs.writeFileSync(
		file,
		fs.readFileSync(file, "utf8") === "b\n" ? "c\n" : "b\n",
	);
	fs.utimesSync(path.join(root, ".git", "index"), 1, 1);
}

/** The programs that `start` ran. */
async function started(start: () => Promise<unknown>): Promise<string[]> {
	touchTree();
	for (const mark of fs.readdirSync(marks)) fs.rmSync(path.join(marks, mark));
	await start();
	return fs.readdirSync(marks).sort();
}

const DRY_COMMIT = ["commit", "--dry-run", "--porcelain", "-z"];

describe("a git command in an untrusted project", () => {
	/** args, input, and the programs it starts when the project is trusted */
	const rows: [string, string[], string, string[]][] = [
		["status", ["status", "--porcelain", "-z"], "", ["clean"]],
		["diff", ["diff", "--name-only", "-z", "--", "a.txt"], "", ["clean"]],
		["diff content", ["diff", "--", "a.txt"], "", ["clean", "external"]],
		["hash-object", ["hash-object", "--", "a.txt"], "", ["clean"]],
		[
			"cat-file blob",
			["cat-file", "blob", "HEAD:./gone.md"],
			"",
			["uploadpack"],
		],
		[
			"cat-file",
			["cat-file", "--batch-check"],
			"HEAD:gone.md\n",
			["uploadpack"],
		],
		["add", ["add", "a.txt"], "", ["clean", "hook"]],
		["add -p", ["add", "-p"], "y\n", ["diff-filter"]],
		["rm", ["rm", "-q", "--cached", "a.txt"], "", []],
		["update-index", ["update-index", "--add", "a.txt"], "", ["clean"]],
		["commit", [...DRY_COMMIT, "-am", "x"], "", ["clean"]],
		[
			"commit -v",
			[...DRY_COMMIT, "--no-porcelain", "--no-null", "-v", "-am", "x"],
			"",
			["clean", "textconv"],
		],
	];

	it.each(rows)("%s", async (_name, args, input, programs) => {
		setProjectTrustState("trusted");
		const trusted = await started(() => run(args, {}, input));
		expect(trusted).toEqual(expect.arrayContaining(programs));
		git("reset", "-q");
		setProjectTrustState("untrusted");
		expect(await started(() => run(args, {}, input))).toEqual([]);
	});

	// The replay turns a commit into a dry run, and the agent's own arguments can
	// turn it back. Its scratch hook then stops git before it signs.
	it("commit --trailer", async () => {
		const hooks = path.join(env.tmpDir, "no-hooks");
		fs.writeFileSync(
			path.join(hooks, "prepare-commit-msg"),
			"#!/bin/sh\nexit 1\n",
			{ mode: 0o755 },
		);
		const args = [
			"-c",
			`core.hooksPath=${slashed(hooks)}`,
			...DRY_COMMIT,
			"--no-porcelain",
			"--no-null",
			"--no-dry-run",
			"--trailer",
			"X:1",
			"-am",
			"x",
		];
		setProjectTrustState("trusted");
		expect(await started(() => run(args))).toContain("trailer");
		setProjectTrustState("untrusted");
		expect(await started(() => run(args))).toEqual([]);
		expect(git("rev-list", "--count", "HEAD")).toBe("1");
	});

	it("still answers: the scan after an edit sees the changed file", async () => {
		const seen: unknown[] = [];
		setProjectTrustState("untrusted");
		expect(
			await started(async () => {
				seen.push(await captureGitDirtyPaths(root));
				const status = await run(["status", "--porcelain"]);
				const diff = await run(["diff", "--", "a.txt"]);
				seen.push(status.status, status.stdout, diff.status);
			}),
		).toEqual([]);
		expect(JSON.stringify(seen[0])).toContain("a.txt");
		expect(seen.slice(1)).toEqual([0, " M a.txt\n", 0]);
	});

	// The settings of a file that the repository's file includes are its own too.
	it("starts nothing named in an included or a worktree file", async () => {
		git("config", "--unset", "filter.My.f.clean");
		fs.writeFileSync(
			path.join(root, "more"),
			`[filter "My.f"]\n\tclean = "${program("included", "cat")}"\n`,
		);
		git("config", "include.path", "../more");
		setProjectTrustState("trusted");
		const status = () => run(["status", "--porcelain"]);
		expect(await started(status)).toContain("included");
		setProjectTrustState("untrusted");
		expect(await started(status)).toEqual([]);
		git("config", "--unset", "include.path");
		git("config", "extensions.worktreeConfig", "true");
		git("config", "--worktree", "filter.My.f.clean", program("tree", "cat"));
		setProjectTrustState("trusted");
		expect(await started(status)).toContain("tree");
		setProjectTrustState("untrusted");
		expect(await started(status)).toEqual([]);
	});

	// A linked worktree has the repository's file and one of its own.
	it("starts nothing from a subfolder or a linked worktree", async () => {
		const sub = path.join(root, "docs");
		fs.mkdirSync(sub);
		const linked = path.join(env.tmpDir, "linked");
		git("config", "extensions.worktreeConfig", "true");
		git("worktree", "add", "-q", "--no-checkout", linked);
		const inLinked = (...args: string[]) => git("-C", linked, ...args);
		inLinked("reset", "-q");
		inLinked(
			"config",
			"--worktree",
			"filter.own.clean",
			program("tree", "cat"),
		);
		inLinked("config", "--worktree", "filter.own.required", "true");
		fs.writeFileSync(
			path.join(linked, ".gitattributes"),
			"*.txt filter=My.f\n*.md filter=own\n",
		);
		fs.writeFileSync(path.join(linked, "a.txt"), "b\n");
		fs.writeFileSync(path.join(linked, "gone.md"), "back\n");
		const linkedSub = path.join(linked, "docs");
		fs.mkdirSync(linkedSub);
		for (const [cwd, programs] of [
			[sub, ["clean"]],
			[linked, ["clean", "tree"]],
			[linkedSub, ["clean", "tree"]],
		] as const) {
			const hash = () =>
				Promise.all(
					["a.txt", "gone.md"].map((file) =>
						run(
							[
								"hash-object",
								"--",
								path.join(cwd === sub ? root : linked, file),
							],
							{},
							"",
							cwd,
						),
					),
				);
			setProjectTrustState("trusted");
			expect(await started(hash)).toEqual(
				expect.arrayContaining([...programs]),
			);
			setProjectTrustState("untrusted");
			expect(await started(hash)).toEqual([]);
		}
	});
});

describe("a filter the user installed for every repository", () => {
	/** The scan after an edit, when git has to hash a changed git-lfs file. */
	const scan = () => {
		const file = path.join(env.tmpDir, "user.gitconfig");
		fs.writeFileSync(
			file,
			`[filter "lfs"]\n\tclean = "${program("user", "cat")}"\n\trequired = true\n`,
		);
		for (const [key, value] of Object.entries(gitFixtureEnv(root)))
			vi.stubEnv(key, value);
		vi.stubEnv("GIT_CONFIG_GLOBAL", file);
		fs.writeFileSync(path.join(root, "x.big"), "BIG\n");
		return captureGitDirtyPaths(root);
	};

	afterEach(() => vi.unstubAllEnvs());

	const url = "https://host.example/a.git/info/lfs";

	// Turning every filter off would report each git-lfs file as changed.
	// Recurrence: the keys git-lfs writes by itself on a push or a login turned
	// it off, so an ordinary git-lfs repository had every commit refused.
	it.each(["repositoryformatversion", `${url}.locksverify`, `${url}.access`])(
		"still runs beside lfs.%s, which git-lfs writes",
		async (key) => {
			git("config", `lfs.${key}`, "basic");
			setProjectTrustState("untrusted");
			expect(await started(scan)).toEqual(["user"]);
		},
	);

	// git-lfs starts extensions and transfer agents itself. A key nobody
	// classified counts as one of those.
	it.each([
		"extension.x.clean",
		"customtransfer.x.path",
		"notyetknown",
		`${url}.notyetknown`,
		"x.repositoryformatversion",
	])("does not run when the repository sets lfs.%s", async (key) => {
		git("config", `lfs.${key}`, "any");
		setProjectTrustState("untrusted");
		expect(await started(scan)).toEqual([]);
	});
});

describe("a repository that holds a submodule", () => {
	beforeEach(() => {
		git("init", "-q", "sub");
		const sub = (...args: string[]) => git("-C", "sub", ...args);
		sub("config", "user.name", "t");
		sub("config", "user.email", "t@t.t");
		const file = path.join(root, "sub", "s");
		fs.writeFileSync(path.join(root, "sub", ".gitattributes"), "s filter=g\n");
		fs.writeFileSync(file, "s\n");
		sub("add", ".");
		sub("commit", "-qm", "sub");
		fs.writeFileSync(file, "t\n");
		const commit = sub("rev-parse", "HEAD");
		git("update-index", "--add", "--cacheinfo", `160000,${commit},sub`);
		sub("config", "filter.g.clean", program("submodule", "cat"));
		fs.writeFileSync(
			path.join(root, ".gitmodules"),
			'[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = none\n',
		);
	});

	// Recurrence: the read that looks for a submodule listed the folder of the
	// command only, so from another folder the same command started.
	const elsewhere = () => {
		const cwd = path.join(root, "docs");
		fs.mkdirSync(cwd, { recursive: true });
		return cwd;
	};

	it.each([
		["status", ["status", "--porcelain"], 0],
		["diff", ["diff", "--name-only"], 0],
		// No option keeps these out of the submodule, so they do not start.
		["add", ["add", "-A"], null],
		["commit", [...DRY_COMMIT, "-am", "x"], null],
		["status in another folder", ["status", "--porcelain"], 0, elsewhere],
		["diff in another folder", ["diff", "--name-only"], 0, elsewhere],
		["add in another folder", ["add", "-A", ":/"], null, elsewhere],
		["commit in another folder", [...DRY_COMMIT, "-am", "x"], null, elsewhere],
		[
			"add with literal paths",
			["--literal-pathspecs", "add", "-A"],
			null,
			elsewhere,
		],
	] as [string, string[], number | null, (() => string)?][])(
		"%s starts nothing the submodule names",
		async (_n, args, status, folder) => {
			const start = () => run(args, {}, "", folder?.());
			setProjectTrustState("trusted");
			expect(await started(start)).toContain("submodule");
			git("reset", "-q", "a.txt");
			setProjectTrustState("untrusted");
			let result: Awaited<ReturnType<typeof run>> | undefined;
			expect(
				await started(async () => {
					result = await start();
				}),
			).toEqual([]);
			expect(result?.status).toBe(status);
			expect(result?.spawnFailure?.kind).toBe(
				status === null ? "trust-refused" : undefined,
			);
		},
	);
});

describe("a git start that is refused", () => {
	const refusal = async (args: string[], extra?: Record<string, string>) =>
		(await run(args, extra)).spawnFailure?.kind;

	beforeEach(() => setProjectTrustState("untrusted"));

	it("is a command nobody classified", async () => {
		expect(await refusal(["show", "HEAD"])).toBe("trust-refused");
		expect(await refusal(["-C", root, "blame", "a.txt"])).toBe("trust-refused");
		expect(await refusal(["--version"])).toBe("trust-refused");
	});

	it("is one whose settings cannot be read", async () => {
		fs.appendFileSync(path.join(root, ".git", "config"), "[broken\n");
		expect(await refusal(["status"])).toBe("trust-refused");
	});

	it("is one with a name that cannot be written back", async () => {
		fs.appendFileSync(
			path.join(root, ".git", "config"),
			Buffer.from('[filter "\xff"]\n\tclean = cat\n', "latin1"),
		);
		expect(await refusal(["status"])).toBe("trust-refused");
	});

	// Recurrence: the reads before the command were not charged to its time
	// limit, so each got a limit of its own and the command started late.
	it.each([
		["after its last read", ["status"], "config"],
		["between its reads", ["add", "a.txt"], "ls-files"],
	])("is one whose time ran out %s", async (_name, args, last) => {
		const trace = path.join(env.tmpDir, "trace");
		const traced = () =>
			fs.existsSync(trace) ? fs.readFileSync(trace, "utf8") : "";
		const now = Date.now.bind(Date);
		// The clock moves past the limit once the read named `last` has started.
		const clock = vi
			.spyOn(Date, "now")
			.mockImplementation(() => now() + (traced().includes(last) ? 60_000 : 0));
		try {
			expect((await run(args, { GIT_TRACE: trace })).failure).toBe("timeout");
		} finally {
			clock.mockRestore();
		}
		const started = [...traced().matchAll(/built-in: git (?:-\S+ )*(\S+)/g)];
		expect(started.map((match) => match[1])).toEqual([last]);
	});

	// The sync spawn cannot read the names first.
	it("is one that needs the names and has none", () => {
		expect(planUntrustedGit(["status"], undefined)).toBeUndefined();
		expect(planUntrustedGit(["rev-parse", "HEAD"], undefined)).toBeDefined();
	});
});
