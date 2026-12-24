/**
 * What git may start in a project pi has not trusted: nothing the repository's
 * own git settings name.
 *
 * git runs programs for its settings: a content filter when it hashes a changed
 * file, a diff driver, a hook, the transport that fetches a missing object. The
 * spawn seam (`admitSpawn`, `clients/safe-spawn.ts`) asks this module about
 * every git start in such a project. It answers with the arguments and the
 * settings to add, or with a refusal: a command nobody classified, settings
 * that could not be read, and a name that cannot be written back all refuse.
 *
 * Only the repository's own names are turned off, so the filters a user
 * installed for every repository (git-lfs) keep working. Checked with git
 * 2.53.0 and 2.56.1, with the program settings of `git help --config` set at
 * once; `tests/clients/untrusted-git-programs.test.ts` repeats that on the git
 * it finds. It imports nothing: `safe-spawn.ts` and `git-guard.ts` both use it.
 */

/** Git global options that consume the following token as their value. */
export const GIT_GLOBAL_OPTIONS_WITH_VALUE = new Set([
	"-C",
	"-c",
	"--config-env",
	"--git-dir",
	"--work-tree",
	"--exec-path",
	"--namespace",
]);

export const GIT_GLOBAL_OPTIONS_WITH_INLINE_VALUE = [
	"--config-env",
	"--git-dir",
	"--work-tree",
	"--exec-path",
	"--namespace",
];

/**
 * Index of git's subcommand token in `gitTokens` (which starts at the `git`
 * executable), after skipping global options and their values. Returns
 * `undefined` when the invocation has no subcommand at all — `git --help`,
 * `git --version`, or a trailing option with no verb behind it.
 *
 * Shared by the direct and indirect paths so both ask the same question about
 * the same position (#2007).
 */
export function gitVerbIndex(gitTokens: string[]): number | undefined {
	let i = 1;
	while (i < gitTokens.length && gitTokens[i].startsWith("-")) {
		const option = gitTokens[i];
		if (["--help", "-h", "--version", "-v", "-V"].includes(option)) {
			return undefined;
		}
		if (option === "--") return i + 1 < gitTokens.length ? i + 1 : undefined;
		if (
			["-C", "-c"].some(
				(prefix) => option.startsWith(prefix) && option.length > prefix.length,
			)
		) {
			i += 1;
			continue;
		}
		if (
			GIT_GLOBAL_OPTIONS_WITH_INLINE_VALUE.some((prefix) =>
				option.startsWith(`${prefix}=`),
			)
		) {
			i += 1;
			continue;
		}
		i += GIT_GLOBAL_OPTIONS_WITH_VALUE.has(option) ? 2 : 1;
	}
	return i < gitTokens.length ? i : undefined;
}

/** How one git command starts in an untrusted project. */
interface GitCommandRule {
	/** It can start a program the settings name, so their names are read first. */
	readonly readsNames?: true;
	/** Options that go right behind the command. */
	readonly options?: readonly string[];
	/**
	 * git asks a submodule for its state with a git of its own, which reads the
	 * submodule's settings and not the ones added here, and this command has no
	 * option against it. So it does not start when the index holds a submodule.
	 */
	readonly noSubmodules?: true;
}

const STARTS_NOTHING: GitCommandRule = {};
const STAGES: GitCommandRule = { readsNames: true, noSubmodules: true };

/** The commands pi-lens runs. Any other one is refused. */
const GIT_COMMANDS: ReadonlyMap<string, GitCommandRule> = new Map([
	["cat-file", STARTS_NOTHING],
	["check-attr", STARTS_NOTHING],
	["config", STARTS_NOTHING],
	["for-each-ref", STARTS_NOTHING],
	["ls-files", STARTS_NOTHING],
	["rev-parse", STARTS_NOTHING],
	["hash-object", { readsNames: true }],
	["status", { readsNames: true, options: ["--ignore-submodules=dirty"] }],
	[
		"diff",
		{
			readsNames: true,
			options: ["--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty"],
		},
	],
	["add", STAGES],
	["commit", STAGES],
	["mv", STAGES],
	["rm", STAGES],
	["update-index", STAGES],
]);

/** For every start in an untrusted project: a tool can start git itself. */
export const NO_GIT_HOOKS = ["core.hooksPath", "/dev/null"] as const;
/** For every start too: a missing object is an error, not a fetch. */
export const NO_GIT_TRANSPORT = { GIT_ALLOW_PROTOCOL: "none" } as const;

type GitSetting = readonly [key: string, value: string];

interface GitStart {
	readonly args: string[];
	readonly settings: readonly GitSetting[];
	/** The filters `settings` turns off, by name. */
	readonly filtersOff: readonly string[];
}

function commandOf(args: readonly string[]) {
	const index = gitVerbIndex(["git", ...args]);
	const at = index === undefined ? -1 : index - 1;
	return { at, rule: GIT_COMMANDS.get(args[at] ?? "") };
}

/** The middle of `section.<name>.variable`; a name may hold dots or be empty. */
function nameIn(key: string, section: string): string | undefined {
	const end = key.lastIndexOf(".");
	return key.startsWith(`${section}.`) && end > section.length
		? key.slice(section.length + 1, end)
		: undefined;
}

/**
 * The settings git-lfs writes into a repository by itself: its format version,
 * and per server whether it checks locks and how it logs in. Read in the source
 * of git-lfs 3.8.1: none of them names a program. Any other `lfs.` key may.
 */
function isLfsRecord(key: string): boolean {
	return (
		key === "lfs.repositoryformatversion" ||
		key.endsWith(".locksverify") ||
		key.endsWith(".access")
	);
}

/** What turns off the programs `keys` can name. */
function settingsAgainst(
	keys: readonly string[],
): Pick<GitStart, "settings" | "filtersOff"> {
	const filters = new Set<string>();
	const settings = new Map<string, string>();
	for (const key of keys) {
		const filter = nameIn(key, "filter");
		if (filter !== undefined) filters.add(filter);
		// The user's own git-lfs starts the extensions a repository names.
		if (key.startsWith("lfs.") && !isLfsRecord(key)) filters.add("lfs");
		// The user's arguments of a replayed `git add` or `git commit` reach these:
		// `-p`, `--trailer`, and `-v`, which has no option against a diff driver.
		// An empty command cannot start, so git reports an error instead.
		if (key === "interactive.difffilter") settings.set(key, "");
		const trailer = nameIn(key, "trailer");
		if (trailer !== undefined) {
			settings.set(`trailer.${trailer}.command`, "");
			settings.set(`trailer.${trailer}.cmd`, "");
		}
		const driver = nameIn(key, "diff");
		if (driver !== undefined) settings.set(`diff.${driver}.textconv`, "");
		// git 2.54 reads hooks from the settings too. An empty event clears them.
		const hook = nameIn(key, "hook");
		if (hook !== undefined) settings.set(`hook.${hook}.event`, "");
	}
	for (const filter of filters) {
		for (const program of ["clean", "smudge", "process"])
			settings.set(`filter.${filter}.${program}`, "");
		settings.set(`filter.${filter}.required`, "false");
	}
	return { settings: [...settings], filtersOff: [...filters] };
}

/**
 * How `git <args>` starts in an untrusted project, or `undefined` when it does
 * not. `ownKeys` is {@link readOwnGitKeys}'s answer; without one, a command
 * that needs it is refused.
 */
export function planUntrustedGit(
	args: readonly string[],
	ownKeys: readonly string[] | undefined,
): GitStart | undefined {
	const { at, rule } = commandOf(args);
	if (!rule || (rule.readsNames && !ownKeys)) return undefined;
	return {
		args: [
			...args.slice(0, at + 1),
			...(rule.options ?? []),
			...args.slice(at + 1),
		],
		...settingsAgainst(ownKeys ?? []),
	};
}

/** Settings the repository does not hold: the machine's, the user's, ours. */
const SHARED_SCOPES: ReadonlySet<string> = new Set([
	"system",
	"global",
	"command",
]);

/**
 * The names of the repository's own settings, for a command that can start a
 * program they name. `undefined` when the command needs none, and when they
 * could not be read, which refuses the start. `read` runs one git command in
 * the same repository and answers `undefined` unless its output is complete.
 * Both reads start nothing.
 *
 * Not kept between starts: the settings span the repository's file, the
 * worktree's file and every file they include, so nothing cheaper than this
 * read says that they are unchanged.
 */
export async function readOwnGitKeys(
	args: readonly string[],
	read: (args: string[]) => Promise<string | undefined>,
): Promise<readonly string[] | undefined> {
	const { at, rule } = commandOf(args);
	if (!rule?.readsNames) return undefined;
	// The options before the command choose the repository.
	const globals = args.slice(0, at);
	if (rule.noSubmodules) {
		// `ls-files` lists the working folder unless told the top; the command's
		// own `--literal-pathspecs` would take `:/` for a file name.
		const index = await read([
			...globals,
			"--no-literal-pathspecs",
			"ls-files",
			"--stage",
			"-z",
			"--",
			":/",
		]);
		if (
			index === undefined ||
			index.split("\0").some((entry) => entry.startsWith("160000 "))
		)
			return undefined;
	}
	const listed = await read([
		...globals,
		"config",
		"--list",
		"--includes",
		"--show-scope",
		"--name-only",
		"-z",
	]);
	// A name that is not UTF-8 cannot be written back.
	if (listed === undefined || listed.includes("\uFFFD")) return undefined;
	const fields = listed.split("\0");
	const keys: string[] = [];
	for (let i = 0; i + 1 < fields.length; i += 2)
		if (!SHARED_SCOPES.has(fields[i] ?? "")) keys.push(fields[i + 1] ?? "");
	return keys;
}
