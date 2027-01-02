import type { DeliveryHold } from "./turn-end/delivery-holds.js";
import { type PathKey, pathKeyText } from "./path-types.js";
import * as nodeFs from "node:fs";
import * as path from "node:path";
import {
	DEFAULT_MAX_AGE_MS,
	type CacheInspection,
	type CacheInspectionDetail,
	type CacheManager,
} from "./cache-manager.js";
import type { RuntimeCoordinator } from "./runtime-coordinator.js";
import {
	displayProjectDataPath,
	isPathIgnoredByProject,
} from "./file-utils.js";
import {
	isOutsideProjectRoot,
	isUnderDir,
	normalizeEphemeralMapKey,
	pathsEqual,
	relativeInside,
	shellDriveToNativePath,
	toDisplayPath,
	toPosix,
	toProjectRelativePath,
} from "./path-utils.js";
import {
	resolveGitCheckout,
	sameCheckoutOtherRoot,
	type GitCheckout,
} from "./review-graph/git-identity.js";
import {
	decodeShellCommand,
	decodeShellWords,
	type DecodedShellWord,
	type DecodedSimpleCommand,
	type ShellSubstitution,
	shellSubstitutions,
} from "./bash-file-access.js";
import {
	incrementDegradationCount,
	recordDegradationOnce,
} from "./degradation-ledger.js";
import { absorbSettledRunnerBlockers } from "./deferred-runner-blockers.js";
import {
	GIT_GLOBAL_OPTIONS_WITH_INLINE_VALUE,
	GIT_GLOBAL_OPTIONS_WITH_VALUE,
	gitVerbIndex,
} from "./git-own-programs.js";
import { retireFromSlots, type StagedTurnEnd } from "./turn-end-deliveries.js";
import { gateCountedRecords, type RefusedBlocker } from "./blocker-ledger.js";
import type { Diagnostic } from "./dispatch/types.js";
import type { ToldBlocker, ToldRow } from "./transcript-delivery.js";
import { logLatency } from "./latency-logger.js";
import { resolveLensToolName, type LensToolHost } from "./tool-config.js";
import {
	canWriteAnalysisRoot,
	type AnalysisRootMode,
} from "./analysis-root.js";
import {
	advisoryFileHash,
	advisoryPathKey,
	MAX_ADVISORY_AFFECTED_FILES,
	snapshotAdvisoryProvenance,
	type AdvisoryProvenance,
} from "./advisory-provenance.js";

/** The structured, single-source turn record used by context and git-guard. */
export interface TurnEndFindingsCache {
	content: string;
	hasBlockers: boolean;
	affectedFiles: string[];
	sessionId: string;
	projectSeqStart: number;
	projectSeqEnd: number;
	fileSeqByPath: Record<string, number>;
	/** Content fingerprints catch edits made outside pi-lens between turns. */
	fileContentHashes: Record<string, string>;
	/** A capped record is never treated as complete/allowable. */
	affectedFilesTruncated?: boolean;
	/** Files represented by blockerContent, distinct from test failures. */
	blockingFiles?: string[] | undefined;
	/** Context has consumed the message, but the guard still owns the state. */
	consumed?: boolean;
	/**
	 * #5905: how `content` tells each inline blocker it carries within the
	 * turn-end cap, for the transcript entry; written by a pi turn end only.
	 * Absent on every record released before #5532, and without `id` on every one
	 * before #5905. A `collapsed` row of a record from before #6599 has no `still`
	 * and tells the entry nothing.
	 */
	blockerDeliveries?:
		| Array<
				{ filePath: string; shown: "full" | "collapsed" } & Partial<ToldBlocker>
		  >
		| undefined;
	/**
	 * #5905: names the transcript entry that will hold `content`; the slot's copy
	 * carries the same id. Absent on every record released before #5905.
	 */
	deliveryId?: string | undefined;
	/** #5905: files whose blocker `content` calls resolved. */
	resolvedFiles?: string[] | undefined;
	/**
	 * #6623: the late linter rows `content` prints whole, for the transcript
	 * entry. Absent on every record released before #6623.
	 */
	rows?: ToldRow[] | undefined;
	/**
	 * #6145 / #6368 T6: deferred-runner skip cause keys (`runnerId` NUL cause)
	 * the staged message rendered. The request that takes the message commits
	 * them to its session scope; an unread expiry or a peek commits nothing.
	 * Absent on every shape released before #6368.
	 */
	skipCauses?: string[] | undefined;
	testFailures?: boolean | undefined;
	testFailureContent?: string | undefined;
	testFailureFiles?: string[] | undefined;
	blockerContent?: string | undefined;
	provenance?: AdvisoryProvenance | undefined;
	/**
	 * Other sessions' blocker sections this record carries (#4738), one entry
	 * per owner, none of them `sessionId`. The top-level `blockerContent` and
	 * `blockingFiles` are `sessionId`'s own; a record without this field (every
	 * shape released before #4738) is one owner's.
	 */
	carriedBlockers?: BlockerPartition[] | undefined;
	/** When `sessionId` wrote the top-level sections (#4750, `BlockerPartition`). */
	blockerWrittenAt?: number | undefined;
	/** The top-level sections' hashes (#5968, `BlockerPartition.contentHashes`). */
	blockerContentHashes?: Record<string, string> | undefined;
	/**
	 * The session whose turn end composed `content` (#4943), the only session
	 * whose next request takes it. Absent, `content` is the owner's
	 * (`sessionId`): a commit-gate writer that rewrites `content` as the
	 * owner's blocker text leaves it out. Not a claim: the gate never reads it.
	 */
	deliverTo?: string | undefined;
}

/** One session's blocker sections in the record, with their owner (#4738). */
export interface BlockerPartition {
	sessionId: string;
	blockerContent: string;
	blockingFiles: string[];
	/**
	 * Epoch ms (#4750), written by two writers: the owner, when it writes these
	 * sections; and, for a partition a writer before #4750 wrote (no stamp), the
	 * first turn end of another session that carries it
	 * (`carriedTurnEndBlockers`' `?? now`, persisted by the composer's write or
	 * by the settled turn end's, #4762 r3), so such a record's window starts at
	 * that first carry. Text no file owns expires by it: the record's own
	 * timestamp moves with every writer's write, so it cannot tell how old one
	 * owner's text is.
	 */
	blockerWrittenAt?: number | undefined;
	/**
	 * Per file key, the hash of the bytes this owner's section is about (#5968):
	 * two sessions can hold verdicts of one file about different bytes. Only
	 * `writeGitGuardRecord` sets it. Absent in a record released before #5968,
	 * whose one hash per file (`fileContentHashes`) then answers.
	 */
	contentHashes?: Record<string, string> | undefined;
}

export type GuardDecision = {
	block: boolean;
	unknown?: boolean;
	reason?: string;
};

function resolveGuardPath(filePath: string, cwd: string): string {
	return path.resolve(cwd, filePath);
}

function guardPathKey(filePath: string, cwd: string): PathKey {
	return advisoryPathKey(filePath, cwd);
}

function fileFingerprint(filePath: string): string {
	return advisoryFileHash(filePath);
}

function currentFileFingerprint(filePath: string): string {
	try {
		nodeFs.statSync(filePath);
		return fileFingerprint(filePath);
	} catch (err) {
		return (err as { code?: string }).code === "ENOENT"
			? "missing"
			: `unreadable:${(err as { code?: string }).code ?? "unknown"}`;
	}
}

/**
 * True when `spelled` reaches its file through no link inside the project. A
 * link can be deleted while the file it named still has its error, and the
 * commit gate reads the listed path from disk.
 */
function namesFileItself(spelled: string, key: string, cwd: string): boolean {
	if (normalizeEphemeralMapKey(spelled) === key) return true;
	const inside = relativeInside(cwd, spelled);
	return (
		inside !== undefined &&
		normalizeEphemeralMapKey(inside) ===
			relativeInside(pathKeyText(guardPathKey(cwd, cwd)), key)
	);
}

/**
 * A record's file list: one spelling per file, then the cap. The first spelling
 * stays unless only a later one names the file itself.
 */
export function capAffectedFiles(
	files: string[],
	cwd: string,
): {
	files: string[];
	truncated: boolean;
} {
	const byKey = new Map<string, string>();
	for (const file of files) {
		const key = pathKeyText(guardPathKey(file, cwd));
		const spelled = resolveGuardPath(file, cwd);
		const kept = byKey.get(key);
		if (
			kept === undefined ||
			(kept !== spelled &&
				!namesFileItself(kept, key, cwd) &&
				namesFileItself(spelled, key, cwd))
		)
			byKey.set(key, spelled);
	}
	const unique = [...byKey.values()];
	return {
		files: unique.slice(0, MAX_ADVISORY_AFFECTED_FILES),
		truncated: unique.length > MAX_ADVISORY_AFFECTED_FILES,
	};
}

/**
 * The turn-end composer's per-file attribution line
 * (`clients/runtime-turn.ts:1085`). The optional suppression notice carries its
 * own `": "`, so this shape is tried BEFORE the per-edit one below — otherwise
 * everything up to `disposition` reads as the file name (#3282 F5).
 */
const TURN_END_BLOCKER_SECTION =
	/^Unresolved from this turn — ([^\s].*?)(?: \(suppressed by disposition: \d+ finding\(s\)\))?:$/;

/**
 * The file a line of `blockerContent` ATTRIBUTES a new blocker section to, or
 * `undefined` when the line is rendered body that attributes nothing.
 *
 * Exactly the two shapes the two writers emit, and nothing else:
 *
 * - `<path>: <text>` at column 0 — `syncGitGuardRecord`'s own join below;
 * - `Unresolved from this turn — <path>[ (suppressed by disposition: N
 *   finding(s))]:` — the turn-end composer's blocker section header.
 *
 * Both writers render the blocker BODY with `formatDiagnostics(…, "blocking")`
 * (`clients/dispatch/utils/format-utils.ts:29`), which indents every line it
 * emits — the `  L<n>: <message>` diagnostics, their `    💡 Fix:` lines, the
 * `  ... and N more` tail, and the two-space continuations of a multi-line
 * message. The leading-whitespace test is therefore what separates body from
 * attribution, and it is why #3282 happened: a line-by-line parse read
 * `  L1: alpha is unsafe` as a file named `L1`.
 */
function blockerSectionFile(line: string): string | undefined {
	const turnEndSection = TURN_END_BLOCKER_SECTION.exec(line);
	if (turnEndSection) return turnEndSection[1];
	if (/^\s/.test(line)) return undefined;
	const separator = line.indexOf(": ");
	if (separator <= 0) return undefined;
	return line.slice(0, separator);
}

/**
 * The path key of every blocker SECTION `blockerContent` attributes, or
 * `undefined` when the text cannot be attributed at all.
 *
 * `blockerContent` is a sequence of per-file blocker SECTIONS: an attribution
 * line, then the rendered body it owns, up to the next attribution line or the
 * composer's `"\n\n"` part separator (`clients/runtime-turn.ts:4291`). The one
 * consumer is `clearedLastKnownBlocker` below, which drops `blockerContent`
 * when the file that just dispatched clean was the last entry in
 * `blockingFiles` — sound only if `blockingFiles` accounts for the WHOLE of
 * that text.
 *
 * Named recurrences, both live:
 *
 * - #3282: the writers render MULTI-LINE blocker text and a line-by-line parse
 *   judged every such record untrusted, so the first blocker of a session
 *   latched `blocking_provenance_untrusted` and refused every later commit —
 *   including after the agent fixed it.
 * - #1561: a section for a file `blockingFiles` omits must keep the gate
 *   closed, and so must a section no file owns at all. the blocker tier is
 *   multi-lane — the trivy CRITICAL report (`clients/runtime-turn.ts:2141`),
 *   knip (`:2147`), the secrets lane (`:2099`) and cascade (`:1340`) each push
 *   sections belonging to no file — and clearing one of those on a clean
 *   dispatch of the file beside it would drop a live CVE or leaked secret out
 *   of the commit gate. That is the fail-closed direction, and the reason an
 *   unattributable line answers `unknown` rather than being swallowed.
 *
 * The rule is one-directional on purpose — every SECTION is owned, and
 * `blockingFiles` may name more. Demanding a bijection was #3282's second
 * cause: the composer writes `blockingFiles: affectedFiles`
 * (`clients/runtime-turn.ts:4292`), which carries every file the turn touched
 * plus every cascade neighbour with diagnostics, while only the files with a
 * surviving blocker get a section — so any turn that edited a second file was
 * judged untrusted for the rest of the session. The extra direction also
 * guarded nothing: the one consumer clears only when `blockingFiles` has
 * shrunk to the single file that just dispatched clean, and every section is
 * then that file's by this rule. For the same reason a duplicate section and a
 * duplicate `blockingFiles` entry need no clause of their own: neither can make
 * the clear drop a blocker some other file owns. An all-blank `blockerContent`
 * is NOT in that company — round 1 claimed it was, and the section-count guard
 * below is why (HIGH-3287-1).
 */
interface BlockerSection {
	/** The path key the section is attributed to. */
	key: PathKey;
	/** The attribution line's own path spelling, for display. */
	file: string;
	/** The section's lines: its attribution line, then its body. */
	lines: string[];
}

function blockingProvenance(
	blockerContent: unknown,
	blockingFiles: unknown,
	cwd: string,
): BlockerSection[] | undefined {
	// `Array.isArray` only: a non-empty `blockingFiles` is not a separate
	// requirement (MEDIUM-3287-2, mutation M11 — it stayed green across the whole
	// seam suite). With at least one section required below, an empty
	// `blockingFiles` cannot satisfy the ownership test either way, so the clause
	// decided nothing; the entry type check under it still does, and has its own
	// red (M8).
	if (!Array.isArray(blockingFiles)) return undefined;
	if (
		blockingFiles.some(
			(file) => typeof file !== "string" || file.trim().length === 0,
		)
	) {
		return undefined;
	}
	const { sections, unowned } = splitBlockerSections(
		blockerContent,
		blockingFiles,
		cwd,
	);
	// No line opened a section, so there is nothing for `blockingFiles` to be
	// checked against and nothing a per-file dispatch may claim authority over.
	// All-blank-but-non-empty text lands here (HIGH-3287-1, round 1's fail-open):
	// `[].every(…)` is vacuously true, so treating zero sections as "nothing left
	// to attribute" let a clean dispatch of an unrelated file DELETE a record
	// whose `blockingFiles` named a different file, and the gate then answered
	// `no_record`. Unattributed is not clean.
	if (unowned || sections.length === 0) return undefined;
	return sections;
}

/**
 * `blockerContent` split into the sections `blockingFiles` owns, and whether
 * any text is left that no entry owns: a body line with no section open, or a
 * section attributed to a file `blockingFiles` omits. `blockingProvenance`
 * trusts the text only when nothing is unowned; the turn-end composer keeps
 * another session's owned sections and replaces the rest (#4738).
 *
 * Both fields come from a stored record the shape check does not type, so a
 * damaged one is answered here, for every caller: content that is no text has
 * no section and is unowned, and an entry that is no path owns nothing.
 */
function splitBlockerSections(
	blockerContent: unknown,
	blockingFiles: unknown,
	cwd: string,
): { sections: BlockerSection[]; unowned: boolean } {
	if (typeof blockerContent !== "string")
		return { sections: [], unowned: true };
	const provenanceKeys = new Set(
		(Array.isArray(blockingFiles) ? blockingFiles : [])
			.filter(
				(file): file is string =>
					typeof file === "string" && file.trim().length > 0,
			)
			.map((file) => guardPathKey(file, cwd)),
	);
	const sections: BlockerSection[] = [];
	let unowned = false;
	let open: BlockerSection | undefined;
	for (const line of blockerContent.split("\n")) {
		// A ZERO-LENGTH line only: the composer's part separator. A
		// whitespace-only line is how `formatDiagnostics` renders a blank line
		// inside a multi-line diagnostic message, and it is body (#3282 F13).
		if (line.length === 0) {
			open = undefined;
			continue;
		}
		const file = blockerSectionFile(line);
		if (file === undefined) {
			// Body of the open section, or — with no section open — text that no
			// entry of `blockingFiles` can be held responsible for.
			if (open) open.lines.push(line);
			else unowned = true;
			continue;
		}
		open = { key: guardPathKey(file, cwd), file, lines: [line] };
		if (provenanceKeys.has(open.key)) sections.push(open);
		else unowned = true;
	}
	return { sections, unowned };
}

function getShellCommand(input: unknown): string {
	if (!input || typeof input !== "object") return "";
	const raw = input as { command?: unknown; cmd?: unknown };
	if (typeof raw.command === "string" && raw.command.trim()) return raw.command;
	if (typeof raw.cmd === "string" && raw.cmd.trim()) return raw.cmd;
	if (typeof raw.command === "string") return raw.command;
	return "";
}

function executableName(value: string): string {
	const normalized = toPosix(value);
	let name = (
		normalized.slice(normalized.lastIndexOf("/") + 1) ?? ""
	).toLowerCase();
	// Shell launchers are commonly supplied as resolved Windows paths or as
	// PATHEXT-qualified names. Guard classification must happen after the same
	// basename/extension normalization for every wrapper family.
	return name.replace(/\.(?:exe|com|bat|cmd)$/i, "");
}

function isShellWrapper(value: string): boolean {
	return new Set([
		"sh",
		"bash",
		"dash",
		"zsh",
		"ash",
		"cmd",
		"pwsh",
		"powershell",
	]).has(executableName(value));
}

function isGitExecutable(value: string): boolean {
	const names = new Set(["git", "git.exe", "git.cmd", "git.bat"]);
	// Two readings of a backslash before an ordinary character: the word model
	// keeps it for a native Windows path (`C:\tools\git.exe`), and bash removes
	// it (`g\it` is `git`, #4739). A command-position word is git under either.
	return [value, normalizeGuardVerbToken(value)].some((reading) =>
		names.has(executableName(reading)),
	);
}

const COMMAND_STRING_WRAPPERS = new Set(["busybox", "toybox", "nix-shell"]);

function isCommandStringWrapper(value: string): boolean {
	return COMMAND_STRING_WRAPPERS.has(executableName(value));
}

/**
 * True when the `'` at `index` opens an ANSI-C string (`$'…'`): an unescaped
 * `$` sits right before it. Inside one, a backslash escapes the next
 * character, a quote included (`$'\''` is one quote), so a scanner that ends
 * the string at the first `'` desyncs and reads what follows as quoted (#4739).
 */
function opensAnsiC(command: string, index: number): boolean {
	if (command[index - 1] !== "$") return false;
	let backslashes = 0;
	for (let i = index - 2; i >= 0 && command[i] === "\\"; i--) backslashes++;
	return backslashes % 2 === 0;
}

/**
 * Canonicalize shell parameter separators before command classification. The
 * quote-aware pass deliberately leaves literal arguments alone; the lexer
 * then supplies the command-position boundaries used by the guard.
 */
function canonicalizeGuardCommand(command: string): string {
	let result = "";
	let quote: "single" | "double" | undefined;
	let ansiC = false;
	let escaped = false;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (quote === "single") {
			result += ch;
			if (ansiC && ch === "\\") {
				result += command[i + 1] ?? "";
				i += 1;
			} else if (ch === "'") quote = undefined;
			continue;
		}
		if (quote === "double") {
			result += ch;
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') quote = undefined;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch === "'" ? "single" : "double";
			ansiC = ch === "'" && opensAnsiC(command, i);
			result += ch;
			continue;
		}
		if (ch === "\\") {
			// Outside quotes a backslash escapes the next character, a quote or
			// a `$` included: `echo \'; git${IFS}commit` still folds the second
			// word, and `\$IFS` is literal text (#5649).
			result += ch + (command[i + 1] ?? "");
			i += 1;
			continue;
		}
		const parameter = command.slice(i).match(/^\$\{IFS[^}]*\}/)?.[0];
		const positional = command.slice(i).match(/^\$IFS(?:\$[0-9]+)?/)?.[0];
		if (parameter || positional) {
			const length = (parameter ?? positional ?? "").length;
			// Bash removes each `\<newline>` before it reads words, so
			// `$IFS\<newline>#` is `$IFS#`: one word, no comment. The blank this
			// fold writes would make a comment; escape that `#` and drop the
			// pairs before it (#5649).
			let next = i + length;
			while (command[next] === "\\" && command[next + 1] === "\n") next += 2;
			if (command[next] === "#") {
				result += " \\";
				i = next - 1;
			} else {
				result += " ";
				i += length - 1;
			}
			continue;
		}
		result += ch;
	}
	return result;
}

/** Normalize only a command-position token; never apply this to path args. */
function normalizeGuardVerbToken(value: string): string {
	return value
		.replace(/\\(?=[A-Za-z0-9_])/g, "")
		.replace(/`(?=.)/g, "")
		.replace(/\^(?=.)/g, "");
}

function expandGuardVerbToken(value: string): string[] {
	return normalizeGuardVerbToken(value)
		.split(/[ \t\n]+/)
		.filter(Boolean);
}

/**
 * Which git verbs a guard cares about (#2007).
 *
 * The wrapper, substitution, `$IFS`, PATHEXT, and text-consumer analysis
 * below took several review rounds to get right. A second guard that needs
 * the same "is this an actual git invocation, and which verb" answer must
 * reuse that analysis rather than grow a parallel lexer, so the classifier
 * takes the verb question as a parameter and keeps everything else shared.
 */
export interface GitVerbMatcher {
	/** Stable id for telemetry and tests. */
	readonly id: string;
	/**
	 * True when `verb` in git command position, with `argsAfterVerb`
	 * following it, is an operation this guard governs.
	 */
	readonly matchesVerb: (
		verb: string,
		argsAfterVerb: readonly string[],
	) => boolean;
	/**
	 * True when ANY non-leading (indirect) `git` token matches unconditionally.
	 * The commit/push guard is a policy gate an agent may want to evade, so
	 * unknown launchers fail closed there. A guard that protects the agent
	 * from its own accident sets this false and falls back to "an indirect
	 * git whose argv also carries a governed verb" — see
	 * `clients/shared-checkout-guard.ts`.
	 */
	readonly indirectAlwaysMatches: boolean;
	/**
	 * True when a LEADING post-verb `--help`/`-h` means "print documentation"
	 * and the invocation should not match (#2007).
	 *
	 * FALSE for the commit gate, and that is a contract, not a tuning knob.
	 * `-h` is a legal option VALUE: `git commit -m -h` creates a commit whose
	 * message is `-h` (verified against git 2.55 — it exits 0 and the log
	 * subject reads `-h`), and `git push --repo -h` really pushes. A gate that
	 * fails closed must not be talked out of a match by a token that might be
	 * a value. `git commit --help` therefore still classifies as an attempt,
	 * exactly as it did before this seam existed.
	 */
	readonly suppressPostVerbHelp: boolean;
}

const COMMIT_PUSH_MATCHER: GitVerbMatcher = {
	id: "commit-push",
	matchesVerb: (verb) => verb === "commit" || verb === "push",
	indirectAlwaysMatches: true,
	suppressPostVerbHelp: false,
};

/**
 * Every command substitution `command` runs, each body put through the same
 * canonical pass as the command (the one parser: `shellSubstitutions`).
 */
function guardSubstitutions(command: string): {
	bodies: ShellSubstitution[];
	complete: boolean;
} {
	const found = shellSubstitutions(command);
	return {
		bodies: found.bodies.map(({ body, depth }) => ({
			body: canonicalizeGuardCommand(body),
			depth,
		})),
		complete: found.complete,
	};
}

/**
 * Whether a command substitution of `command` runs a verb `matcher` governs.
 * A read that does not finish (see `shellSubstitutions`) answers yes when the
 * text names such a verb anywhere: the part it could not read may run it, and
 * a here-doc misread swallowed a whole commit that way (#5553 R4-2). That
 * holds only where bash reads `command` (`lexer` "bash"): in other text a `'`
 * or a backtick is a character, and `--body "Don't push yet"` is no command
 * (#5652 r2).
 */
function containsGuardedSubstitution(
	command: string,
	matcher: GitVerbMatcher,
	lexer: "bash" | "text",
): boolean {
	const read = guardSubstitutions(command);
	if (lexer === "bash" && !read.complete && namesGuardedVerb(command, matcher))
		return true;
	return read.bodies.some((substitution) =>
		decodeShellWords(substitution.body).some((segment) =>
			containsGuardedGitVerb(segment.words, substitution.depth, matcher),
		),
	);
}

/** A word of `command`, quotes and backslashes dropped, that `matcher` governs. */
function namesGuardedVerb(command: string, matcher: GitVerbMatcher): boolean {
	const words = command.replace(/['"\\]/g, "").split(/[^\w-]+/);
	return words.some((word) => matcher.matchesVerb(word, words));
}

/** #5553: the commit half of {@link COMMIT_PUSH_MATCHER}, for the staged-delta read. */
const COMMIT_ONLY_MATCHER: GitVerbMatcher = {
	id: "commit",
	matchesVerb: (verb) => verb === "commit",
	indirectAlwaysMatches: true,
	suppressPostVerbHelp: false,
};

/**
 * #5553: whether the command may run `git commit`, in any form the gate's
 * matcher reads (indirect launchers included). A push alone stages and
 * commits nothing.
 */
export function mayRunGitCommit(toolName: string, input: unknown): boolean {
	return detectGuardedGitVerb(toolName, input, COMMIT_ONLY_MATCHER);
}

/**
 * True when the subcommand in git's command position is one the matcher
 * governs. `gitTokens[0]` is the `git` executable token.
 */
export function matchGitVerbAtCommandPosition(
	gitTokens: string[],
	matcher: GitVerbMatcher,
): boolean {
	const index = gitVerbIndex(gitTokens);
	if (index === undefined) return false;
	const argsAfterVerb = gitTokens.slice(index + 1);
	// `git checkout --help` prints documentation and touches nothing, and the
	// global-option walk above cannot see it, because it sits AFTER the verb.
	//
	// Only the FIRST argument counts, and only for matchers that opt in. `-h`
	// deeper in the argv may be an option VALUE rather than a help request —
	// `git commit -m -h` commits with the message `-h`, `git clean -e -h`
	// excludes a pattern named `-h`. Reading any position would need a
	// per-verb table of value-taking options for every governed verb, which is
	// exactly the hand-maintained parallel list this repo forbids, and every
	// gap in it would silently UNDER-block. Leading-position-only needs no
	// table, covers how help is actually invoked, and every other spelling
	// falls through to a match, which is the safe direction for a guard.
	if (
		matcher.suppressPostVerbHelp &&
		(argsAfterVerb[0] === "--help" || argsAfterVerb[0] === "-h")
	) {
		return false;
	}
	const verbs = expandGuardVerbToken(gitTokens[index] ?? "");
	return verbs.length === 1 && matcher.matchesVerb(verbs[0], argsAfterVerb);
}

/** Strip one layer of shell quoting the lexer preserved on a value token. */
function unquoteGuardValue(value: string): string {
	const trimmed = value.trim();
	if (trimmed.length >= 2) {
		const first = trimmed[0];
		const last = trimmed[trimmed.length - 1];
		if ((first === '"' || first === "'") && first === last) {
			return trimmed.slice(1, -1);
		}
	}
	return trimmed;
}

/**
 * The directory a git invocation actually targets (#2007).
 *
 * `git -C <dir>` and `--work-tree` retarget the command at a DIFFERENT
 * directory, so a guard that evaluates the caller's cwd would inspect the
 * wrong working tree and allow a destructive command against a shared one.
 * `-C` composes cumulatively, exactly as git applies it; `--work-tree` names
 * the working tree directly and therefore wins.
 *
 * Returns the resolved absolute directory, or `cwd` when the invocation
 * carries no retargeting option.
 */
export function resolveGitTargetDirectory(
	gitTokens: string[],
	cwd: string,
): string {
	let base = cwd;
	let workTree: string | undefined;
	let i = 1;
	while (i < gitTokens.length && gitTokens[i].startsWith("-")) {
		const option = gitTokens[i];
		if (["--help", "-h", "--version", "-v", "-V"].includes(option)) break;
		if (option === "--") break;
		if (option === "-C" && i + 1 < gitTokens.length) {
			base = resolveGitDirectoryWord(base, unquoteGuardValue(gitTokens[i + 1]));
			i += 2;
			continue;
		}
		if (option.startsWith("-C") && option.length > 2) {
			base = resolveGitDirectoryWord(base, unquoteGuardValue(option.slice(2)));
			i += 1;
			continue;
		}
		if (option === "--work-tree" && i + 1 < gitTokens.length) {
			workTree = unquoteGuardValue(gitTokens[i + 1]);
			i += 2;
			continue;
		}
		if (option.startsWith("--work-tree=")) {
			workTree = unquoteGuardValue(option.slice("--work-tree=".length));
			i += 1;
			continue;
		}
		if (
			option.startsWith("-c") &&
			option.length > 2 &&
			!option.startsWith("--")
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
	return workTree === undefined
		? base
		: resolveGitDirectoryWord(base, workTree);
}

/**
 * A directory word of a git option, under `base`. On win32 a Git Bash drive
 * spelling (`-C /c/repo`) is the native drive path: resolved as spelled it
 * names `C:\c\repo`, no worktree, and the shared-checkout guard allowed the
 * command (#5972).
 */
function resolveGitDirectoryWord(base: string, word: string): string {
	return shellDriveToNativePath(word) ?? path.resolve(base, word);
}

/**
 * Every git invocation the command contains, as token arrays starting at the
 * `git` executable. Used by callers that must know WHICH directory a matched
 * command targets, not merely that it matched (#2007).
 */
export function collectGitInvocations(
	toolName: string,
	input: unknown,
): string[][] {
	if (toolName !== "bash") return [];
	const command = getShellCommand(input);
	if (!command) return [];
	const invocations: string[][] = [];
	for (const segment of decodeShellWords(canonicalizeGuardCommand(command))) {
		const tokens = segment.words.map((word) => word.text);
		const gitIndex = tokens.findIndex((token) => isGitExecutable(token));
		if (gitIndex >= 0) invocations.push(tokens.slice(gitIndex));
	}
	return invocations;
}

/**
 * Who reads a command string (#5652 r2). `bash`: bash lexes all of it
 * (`eval`, `nix-shell --run`). `posix-c`: a POSIX shell's `-c`, which lexes
 * its first word; the words after it are its `$0` and positional parameters.
 * `text`: no grammar the gate knows (an unknown launcher's switch value, a
 * word after one the model cannot read). `windows-shell`: PowerShell or cmd.
 */
type CommandStringReader = "bash" | "posix-c" | "text" | "windows-shell";

/**
 * What a `text` command string costs of the depth a shell's string spends
 * whole (#5652 r3). A chain of launchers (`ssh -t h sudo -u u docker exec -ti
 * c sh -c '…'`) is ordinary and reads one `text` level per switch, so a whole
 * level each would end the read at the fourth launcher and refuse it. None at
 * all would read `find` with a thousand `-o` terms a thousand levels deep:
 * quadratic, and past the stack. An eighth ends the read after 24 launchers.
 */
const TEXT_LEVEL = 1 / 8;

/**
 * A command string is a shell's, so its words are lexed again as one (the
 * decoded text of each word, joined): `bash -c $'git\x20push'` reads
 * `git push` (#4739 round 5). `callerDepth` is the caller's level; the string
 * is read one shell level deeper, or {@link TEXT_LEVEL} deeper as `text`.
 */
function commandStringHasGuardedVerb(
	words: readonly DecodedShellWord[],
	callerDepth: number,
	matcher: GitVerbMatcher,
	reader: CommandStringReader,
): boolean {
	const depth = callerDepth + (reader === "text" ? TEXT_LEVEL : 1);
	// PowerShell and cmd read their own whitespace: Char.IsWhiteSpace, which
	// holds NBSP, U+0085, the Unicode spaces, CR, VT and FF
	// (CharTraits.IsWhitespace in the PowerShell parser). Bash's blanks apply
	// to the bash path only; `pwsh -Command "git<NBSP>commit"` is a commit (#5649).
	const canonical = (part: readonly DecodedShellWord[]) => {
		const joined = part.map((word) => word.text).join(" ");
		return canonicalizeGuardCommand(
			reader === "windows-shell" ? joined.replace(/[^\S\n]/g, " ") : joined,
		);
	};
	const command = canonical(words);
	// A substitution in the string runs, whatever the word before it
	// (`bash -c 'echo $(git commit)'`, #5652). In a `-c` only its body word is
	// lexed: `bash -c 'echo ok' '$(git commit)'` commits nothing, and a body
	// that reads its parameters (`"$@"`, `eval "$1"`) is the word walk's. An
	// option word after `-c` (`bash -c -e '…'`) leaves the body unknown.
	const lexed =
		reader === "posix-c" && !/^[-+]/.test(words[0]?.text ?? "")
			? canonical(words.slice(0, 1))
			: command;
	return (
		containsGuardedSubstitution(
			lexed,
			matcher,
			reader === "bash" || reader === "posix-c" ? "bash" : "text",
		) ||
		decodeShellWords(command).some((segment) =>
			containsGuardedGitVerb(segment.words, depth, matcher),
		)
	);
}

/**
 * Whether a word the model cannot read may start a guarded command (#4739). The
 * word model says what it cannot read (`DecodedShellWord.hidden`); this is the
 * gate's answer, and it fails closed: the word may be any word. As git, a
 * later word that is a governed verb guards the command (`$g push`), and so
 * does a later unread word when the first unread word is the command word
 * itself (`$g $v`). After a readable command word an unread word is an
 * argument, so `cp $SRC $DST` stays plain (round 6); `env $g $v` is the cost,
 * as on master. As `eval`, a launcher or its command-string switch, a later
 * word that holds a guarded command guards it (`bash $c 'git push'`,
 * `$e 'git push'`, round 4). Each later word is read alone, as `-c` takes one:
 * read joined, `$SHELL -c 'git status'` would put git at a non-leading index.
 * Git's own verb is the caller's case. An ANSI-C word is no such word: the
 * model decodes it (round 5). `docker push $IMAGE` reads nothing it cannot
 * see before its verb, and stays unguarded.
 *
 * Only a policy gate (`indirectAlwaysMatches`) answers this way: the guard that
 * protects an agent from its own accident would block commands it can read.
 */
function hidesGuardedVerb(
	words: readonly DecodedShellWord[],
	depth: number,
	matcher: GitVerbMatcher,
): boolean {
	if (!matcher.indirectAlwaysMatches) return false;
	const firstHidden = words.findIndex((word) => word.hidden);
	return (
		firstHidden >= 0 &&
		words
			.slice(firstHidden + 1)
			.some(
				(word) =>
					(firstHidden === 0 && word.hidden) ||
					matcher.matchesVerb(word.text, []) ||
					commandStringHasGuardedVerb([word], depth, matcher, "text"),
			)
	);
}

function containsGuardedGitVerb(
	words: readonly DecodedShellWord[],
	depth: number,
	matcher: GitVerbMatcher,
): boolean {
	if (words.length === 0) return false;
	// Past three levels the gate reads no further, so it answers as a read
	// that does not finish does: a word naming a governed verb may run it
	// (`echo $(echo $(eval "sh -c \"git commit\""))`, #5652 r2).
	if (depth > 3)
		return namesGuardedVerb(words.map((word) => word.text).join(" "), matcher);
	let commandWords = words;
	while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(commandWords[0]?.text ?? "")) {
		commandWords = commandWords.slice(1);
	}
	if (commandWords.length === 0) return false;
	const expandedHead = expandGuardVerbToken(commandWords[0]?.text ?? "");
	if (expandedHead.length > 1) {
		commandWords = [
			...expandedHead.map((text) => ({ text })),
			...commandWords.slice(1),
		];
	}
	const commandTokens = commandWords.map((word) => word.text);
	if (isCommandStringWrapper(commandTokens[0] ?? "")) {
		const lower = commandTokens.slice(1).map((token) => token.toLowerCase());
		// nix-shell documents `--command` as `--run` in an interactive shell (#4739 r4).
		const runIndex = lower.findIndex(
			(token) => token === "--run" || token === "--command",
		);
		if (runIndex >= 0 && runIndex + 1 < commandTokens.length) {
			return commandStringHasGuardedVerb(
				commandWords.slice(runIndex + 2),
				depth,
				matcher,
				"bash",
			);
		}
	}
	// These commands consume their following words as text/patterns; a bare
	// git token in their arguments is not an indirect executable invocation.
	// `$(git push)` is execution and must block; `"git push"` as literal text
	// is allowed. Substitutions are screened before this text-consumer escape.
	if (
		["echo", "printf", "grep"].includes(executableName(commandTokens[0] ?? ""))
	) {
		return false;
	}
	// `eval` joins its arguments and runs the result as a command string, as a
	// shell does for `-c`. A literal handed to it is read again, so
	// `eval "git push"` is the `git push` it runs (#4739 round 3). Like a
	// non-leading git, an `eval` after the first word is read too: `builtin eval`,
	// `command eval` and `if eval` run it (round 4). A string built by data flow
	// (`eval "$CMD"`) stays out of reach: it exists only at run time. Only a
	// leading `eval` is surely bash's; a later one may be an argument
	// (`npm run eval -- --note "it's a push"`), so its text is read as text.
	const evalIndex = commandTokens.findIndex(
		(token) => executableName(token) === "eval",
	);
	if (
		evalIndex >= 0 &&
		commandStringHasGuardedVerb(
			commandWords.slice(evalIndex + 1),
			depth,
			matcher,
			evalIndex === 0 ? "bash" : "text",
		)
	) {
		return true;
	}
	if (hidesGuardedVerb(commandWords, depth, matcher)) return true;
	const gitIndex = commandTokens.findIndex((token) => isGitExecutable(token));
	if (gitIndex >= 0) {
		// Any non-leading git invocation is indirect. Do not maintain a wrapper
		// or flag allowlist: unknown launchers are the security boundary here.
		if (gitIndex > 0 && matcher.indirectAlwaysMatches) return true;
		const gitTokens = commandTokens.slice(gitIndex);
		const verbAt = gitVerbIndex(gitTokens);
		// A verb the model cannot read (`git $sub`, `git {push,x}`) is not
		// a verb the matcher can refuse.
		if (
			matcher.indirectAlwaysMatches &&
			verbAt !== undefined &&
			commandWords[gitIndex + verbAt]?.hidden
		) {
			return true;
		}
		// #2007: a guard that protects the agent from its own accident must not
		// decline `xargs git status`, so the indirect path stays armed only when
		// a governed verb sits in git's real COMMAND POSITION. Scanning every
		// token instead would fire on `find . -name checkout | xargs git add`,
		// where `checkout` is a positional value and not a subcommand at all.
		return matchGitVerbAtCommandPosition(gitTokens, matcher);
	}
	const leadingExecutable = commandTokens[0] ?? "";
	const knownCommandStringWrapper =
		isShellWrapper(leadingExecutable) ||
		isCommandStringWrapper(leadingExecutable);
	if (!knownCommandStringWrapper) {
		// Unknown launchers are a fail-closed boundary only when they explicitly
		// accept a command string. Re-tokenizing the value keeps literal mentions
		// such as `myprog -c "echo git push"` out of the guarded-command path.
		const unknownSwitchIndex = commandTokens
			.slice(1)
			.findIndex(
				(token) =>
					(token.startsWith("-") || token.startsWith("/")) && token.length > 1,
			);
		if (unknownSwitchIndex < 0) return false;
		const commandIndex = unknownSwitchIndex + 2;
		if (commandIndex >= commandTokens.length) return false;
		return commandStringHasGuardedVerb(
			commandWords.slice(commandIndex),
			depth,
			matcher,
			"text",
		);
	}
	const windowsShell = ["pwsh", "powershell", "cmd"].includes(
		executableName(leadingExecutable),
	);
	// A POSIX shell takes `-c` anywhere in a flag cluster (`bash -ce`, `-eci`,
	// #5652 r3). PowerShell options hold a `c` too (`-noninteractive`), so
	// there only a cluster ending in `c` is the switch.
	const commandCluster = windowsShell ? /^-[^-]*c$/ : /^-[^-]*c[^-]*$/; // NOSONAR S8786: one flag token of the guarded command, bounded only by the command string; the POSIX arm is quadratic on a long `c` run, the Windows arm is linear (#6253)
	const lower = commandTokens.slice(1).map((token) => token.toLowerCase());
	const switchIndex = lower.findIndex(
		(token) =>
			token === "-c" ||
			token === "--run" ||
			token === "-lc" ||
			(commandCluster.test(token) && !token.startsWith("--")) ||
			token === "/c" ||
			token === "-command" ||
			token === "-command:" ||
			token === "-encodedcommand",
	);
	if (switchIndex < 0 || switchIndex + 1 >= commandTokens.length) return false;
	// Encoded PowerShell is intentionally unsupported: decoding it here would
	// be a second shell/parser and could turn an ambiguous command into a false
	// allow. Plain -Command/-c is safely handed back to the shared lexer.
	if (lower[switchIndex] === "-encodedcommand") return false;
	// switchIndex is relative to commandTokens.slice(1), so +2 addresses the
	// command token after the switch for both cmd and PowerShell. This also
	// handles cmd options preceding /C (for example `/S /C`).
	let commandIndex = switchIndex + 2;
	if (commandTokens[commandIndex] === "--") commandIndex += 1;
	return commandStringHasGuardedVerb(
		commandWords.slice(commandIndex),
		depth,
		matcher,
		windowsShell ? "windows-shell" : "posix-c",
	);
}

/**
 * Analyze actual executable invocations, not substrings in shell text.
 *
 * Shared entry point for every guard that needs "is this bash input really a
 * git invocation of a verb I govern" (#2007). The verb question is the only
 * parameter; wrapper, substitution, and text-consumer analysis are identical
 * for all callers by construction.
 */
export function detectGuardedGitVerb(
	toolName: string,
	input: unknown,
	matcher: GitVerbMatcher,
): boolean {
	if (toolName !== "bash") return false;
	const command = getShellCommand(input);
	if (!command) return false;
	const canonical = canonicalizeGuardCommand(command);
	if (containsGuardedSubstitution(canonical, matcher, "bash")) return true;
	return decodeShellWords(canonical).some((segment) =>
		containsGuardedGitVerb(segment.words, 0, matcher),
	);
}

/** The #1063 commit gate's own question. */
export function isGitCommitOrPushAttempt(
	toolName: string,
	input: unknown,
): boolean {
	return detectGuardedGitVerb(toolName, input, COMMIT_PUSH_MATCHER);
}

/**
 * The working trees one commit/push command writes to (#4941): what the gate
 * judges, instead of every blocker the process holds. `contains` answers
 * whether a path (a blocker's file, or the directory a latch is about) lies
 * in one of them. A tree is a git checkout, found by the one seam the review
 * graph and the analysis root use (`resolveGitCheckout`); a linked worktree is
 * a tree of its own.
 */
export interface CommitScope {
	contains(target: string): boolean;
}

/**
 * Commands that cannot move a later `git`'s directory or environment: the
 * only words besides `git` itself a scoped command may contain. `cd`,
 * `pushd`, `export`, an assignment, a function, a wrapper or anything else
 * not listed leaves the command unscoped, so a form nobody planned for is
 * judged by every blocker (AGENTS.md: gates fail closed).
 */
const SCOPE_NEUTRAL_COMMANDS: readonly string[] = [
	"echo",
	"printf",
	"tail",
	"head",
	"cat",
	"grep",
	"wc",
	"true",
];

/**
 * The words a scoped command may run as `git`: the bare name the shell finds
 * on PATH and the system locations a resolved path takes. Any other spelling
 * (`/tmp/evil/git`, `./git`, `git.cmd`) is a file the gate cannot vouch for,
 * which may retarget before it execs git, so the command goes unscoped
 * (#4941 r2 F4).
 */
const SCOPE_GIT_HEADS: readonly string[] = [
	"git",
	"/usr/bin/git",
	"/usr/local/bin/git",
	"/bin/git",
	"/opt/homebrew/bin/git",
];

/**
 * Variables git reads to find its repository or working tree before it looks
 * at the cwd. Set in the process, they retarget a command that names none of
 * them, so a scope read from the cwd would name the wrong tree (#4941 r2 F3).
 */
const GIT_RETARGETING_ENV: readonly string[] = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_COMMON_DIR",
];

/** A stat that fails any way but ENOENT leaves the target unreadable, not scoped. */
function isExistingDirectory(directory: string): boolean {
	try {
		return (
			nodeFs.statSync(directory, { throwIfNoEntry: false })?.isDirectory() ??
			false
		);
	} catch {
		// none: an unreadable `-C` target (EACCES, ELOOP) is not a tree the gate
		// can place, so the command goes unscoped and every blocker is judged.
		return false;
	}
}

/**
 * The trees a bash `git commit`/`git push` command targets, or `undefined`
 * when it is not a form this reads, in which case the gate judges every
 * blocker. Admitted: segments that are a plain `git` (no assignment,
 * wrapper or substitution that runs git, and only a {@link SCOPE_GIT_HEADS}
 * spelling of it) or a {@link SCOPE_NEUTRAL_COMMANDS} word, with at least one
 * commit/push segment whose only global options are `-C <readable existing
 * directory>` and whose directory is inside a git checkout, in a process
 * whose environment does not retarget git ({@link GIT_RETARGETING_ENV}).
 */
export function resolveCommitScope(
	toolName: string,
	input: unknown,
	cwd: string,
): CommitScope | undefined {
	if (toolName !== "bash") return undefined;
	if (GIT_RETARGETING_ENV.some((name) => process.env[name])) return undefined;
	const command = getShellCommand(input);
	if (!command) return undefined;
	const canonical = canonicalizeGuardCommand(command);
	if (containsGuardedSubstitution(canonical, COMMIT_PUSH_MATCHER, "bash")) {
		return undefined;
	}
	const trees: GitCheckout[] = [];
	for (const segment of decodeShellWords(canonical)) {
		const words = segment.words;
		const head = words[0]?.text;
		if (head === undefined) continue;
		if (!SCOPE_GIT_HEADS.includes(head)) {
			if (!SCOPE_NEUTRAL_COMMANDS.includes(head)) return undefined;
			continue;
		}
		const tokens = words.map((word) => word.text);
		if (!matchGitVerbAtCommandPosition(tokens, COMMIT_PUSH_MATCHER)) continue;
		const verbAt = gitVerbIndex(tokens);
		if (verbAt === undefined) return undefined;
		for (let i = 1; i < verbAt; i += 2) {
			const value = words[i + 1];
			if (
				tokens[i] !== "-C" ||
				value === undefined ||
				value.hidden ||
				value.tildeExpands
			) {
				return undefined;
			}
		}
		const directory = resolveGitTargetDirectory(tokens, cwd);
		if (!isExistingDirectory(directory)) return undefined;
		const checkout = resolveGitCheckout(directory);
		if (!checkout) return undefined;
		trees.push(checkout);
	}
	if (trees.length === 0) return undefined;
	return {
		// The target's own checkout, or one nested inside a committed tree: the
		// parent's commit stages a tracked file under it (#4941 r2 F2). A linked
		// worktree of the committed repository is a tree of its own, never the
		// parent's.
		contains: (target) => {
			const owner = resolveGitCheckout(target);
			if (!owner) return false;
			return trees.some((tree) => containsGitCheckout(tree, owner));
		},
	};
}

/** The one containment rule for a resolved checkout and a committed tree. */
function containsGitCheckout(tree: GitCheckout, owner: GitCheckout): boolean {
	return (
		pathsEqual(tree.root, owner.root) ||
		(isUnderDir(owner.root, tree.root) && !sameCheckoutOtherRoot(tree, owner))
	);
}

/**
 * #6430: the checkout scope of `cwd` for a persisted-record resync that has no
 * commit command to name its tree. Same containment rule as
 * {@link resolveCommitScope}; `undefined` outside a checkout, so the caller
 * counts every blocker (gates fail closed).
 */
export function checkoutInScopeAt(
	cwd: string,
): ((filePath: string) => boolean) | undefined {
	const tree = resolveGitCheckout(cwd);
	if (!tree) return undefined;
	return (filePath) => {
		const owner = resolveGitCheckout(resolveGuardPath(filePath, cwd));
		return owner !== null && containsGitCheckout(tree, owner);
	};
}

/**
 * #5553: one `git` command the staged-delta read replays, as bash would run
 * it: the directory, the variables git reads that the command sets (an
 * `export` before it, an assignment or `env` before `git`), the words between
 * `git` and its verb, and the words after the verb.
 */
export interface ReplayedGit {
	cwd: string;
	env: Readonly<Record<string, string>>;
	globals: readonly string[];
	args: readonly string[];
}

/** #5553: a `git add`, `git rm` or `git mv` the read replays before the commit. */
export interface ReplayedStep extends ReplayedGit {
	verb: "add" | "rm" | "mv";
}

/**
 * #5553: what the staged-delta read replays for a command that may commit:
 * the index steps that run before the commit, then the commit, or why the
 * command is not one it can replay.
 */
export type StagedCommitPlan =
	| { steps: readonly ReplayedStep[]; commit: ReplayedGit }
	| { unresolved: string };

/** Git verbs that read and never write the index or the working files. */
const READ_ONLY_GIT_VERBS: readonly string[] = [
	"status",
	"diff",
	"log",
	"show",
	"rev-parse",
	"ls-files",
];

/**
 * Variables git reads to find its repository, index, config or identity that
 * a replay carries with their value: git's own repository, index and identity
 * variables.
 */
const REPLAYED_ASSIGNMENTS: readonly string[] = [
	"GIT_INDEX_FILE",
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_AUTHOR_NAME",
	"GIT_AUTHOR_EMAIL",
	"GIT_AUTHOR_DATE",
	"GIT_COMMITTER_NAME",
	"GIT_COMMITTER_EMAIL",
	"GIT_COMMITTER_DATE",
];

/** Git variables that change how git talks, never what a commit carries. */
const UNREPLAYED_GIT_VARIABLES: readonly string[] = [
	"GIT_PAGER",
	"GIT_EDITOR",
	"GIT_TERMINAL_PROMPT",
];

/**
 * Variables outside `GIT_*` that git reads to find its binary or its config
 * (git(1), ENVIRONMENT VARIABLES and FILES): a command that sets one is not
 * replayed.
 */
const GIT_LOCATING_VARIABLES: readonly string[] = [
	"PATH",
	"HOME",
	"XDG_CONFIG_HOME",
];

/**
 * What a literal assignment does to a replayed git: `carried` into its env,
 * `ignored` because git does not read the name, or a reason it is not
 * replayed.
 */
function assignmentEffect(
	word: DecodedSimpleCommand["words"][number],
): { name: string; value: string; effect: "carried" | "ignored" } | string {
	const name = word.text.slice(0, word.text.indexOf("="));
	if (word.hidden || word.tildeExpands)
		return `the assignment ${name}= the shell expands`;
	const value = word.text.slice(name.length + 1);
	if (REPLAYED_ASSIGNMENTS.includes(name))
		return { name, value, effect: "carried" };
	if (
		UNREPLAYED_GIT_VARIABLES.includes(name) ||
		(!name.startsWith("GIT_") && !GIT_LOCATING_VARIABLES.includes(name))
	)
		return { name, value, effect: "ignored" };
	return `the assignment ${name}=, a variable git reads`;
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** `timeout` options before its duration, and whether each takes a value. */
const TIMEOUT_OPTIONS: ReadonlyMap<string, boolean> = new Map([
	["--preserve-status", false],
	["--foreground", false],
	["-k", true],
	["-s", true],
]);
const TIMEOUT_DURATION = /^\d+(\.\d+)?[smhd]?$/;

/**
 * The index of the first word past the wrappers that run their command
 * unchanged (`time [-p]`, `timeout [option] DURATION`, `env [NAME=value]`),
 * applying `env`'s assignments to `env`, or why a wrapper is not replayed.
 */
function skipWrappers(
	words: DecodedSimpleCommand["words"],
	start: number,
	env: Record<string, string>,
): number | { unresolved: string } {
	let at = start;
	for (;;) {
		const head = words[at];
		if (!head || head.hidden) return at;
		if (head.text === "time") {
			at += words[at + 1]?.text === "-p" ? 2 : 1;
			continue;
		}
		if (head.text === "timeout") {
			at += 1;
			for (;;) {
				const word = words[at];
				if (!word || word.hidden)
					return { unresolved: "`timeout` with a duration the shell expands" };
				const takesValue = TIMEOUT_OPTIONS.get(word.text);
				if (takesValue === undefined) break;
				const value = words[at + 1];
				if (takesValue && (!value || value.hidden))
					return { unresolved: `\`timeout ${word.text}\` with no value` };
				at += takesValue ? 2 : 1;
			}
			const duration = words[at];
			if (!duration || !TIMEOUT_DURATION.test(duration.text))
				return { unresolved: `\`timeout ${duration?.text ?? ""}\`` };
			at += 1;
			continue;
		}
		if (head.text === "env") {
			at += 1;
			for (; ; at++) {
				const word = words[at];
				if (!word) break;
				if (word.text.startsWith("-") && !word.hidden)
					return { unresolved: `\`env ${word.text}\`` };
				if (!ASSIGNMENT.test(word.text)) break;
				const assignment = assignmentEffect(word);
				if (typeof assignment === "string") return { unresolved: assignment };
				if (assignment.effect === "carried")
					env[assignment.name] = assignment.value;
			}
			continue;
		}
		return at;
	}
}

/** The commit options whose next word is the message. */
const MESSAGE_OPTIONS: readonly string[] = ["-m", "--message", "-am"];

/**
 * The literal a replay passes for a message the shell expands. If it is
 * really a pathspec (`--author -m "$x"`), git finds no file of that name and
 * the dry run fails, which refuses.
 */
export const REPLAYED_MESSAGE = "pi-lens staged-delta dry run";

/**
 * A simple command's `git` invocation, or `undefined` when it is not one.
 * `exported` holds the variables an earlier `export` carried.
 */
function readGitCommand(
	simple: DecodedSimpleCommand,
	cwd: string,
	expandedMessage: boolean,
	exported: Readonly<Record<string, string>> = {},
): { verb: string; replay: ReplayedGit } | { unresolved: string } | undefined {
	const words = simple.words;
	const env: Record<string, string> = { ...exported };
	let at = 0;
	for (; ASSIGNMENT.test(words[at]?.text ?? ""); at++) {
		const word = words[at];
		if (!word) break;
		const assignment = assignmentEffect(word);
		if (typeof assignment === "string") return { unresolved: assignment };
		if (assignment.effect === "carried")
			env[assignment.name] = assignment.value;
	}
	const past = skipWrappers(words, at, env);
	if (typeof past !== "number") return past;
	const head = words[past];
	if (!head || head.hidden || !SCOPE_GIT_HEADS.includes(head.text))
		return undefined;
	const command = words.slice(past);
	const verbAt = gitVerbIndex(command.map((word) => word.text));
	const verb = verbAt === undefined ? undefined : command[verbAt];
	if (verbAt === undefined || !verb || verb.hidden)
		return { unresolved: "a git command whose verb pi-lens cannot read" };
	const globals = command.slice(1, verbAt);
	if (globals.some((word) => word.hidden || word.tildeExpands))
		return { unresolved: "a git option the shell expands" };
	const args: string[] = [];
	for (const word of command.slice(verbAt + 1)) {
		if (!word.hidden && !word.tildeExpands) args.push(word.text);
		else if (
			expandedMessage &&
			word.singleField &&
			MESSAGE_OPTIONS.includes(args.at(-1) ?? "")
		)
			args.push(REPLAYED_MESSAGE);
		else return { unresolved: `the word ${word.text} the shell expands` };
	}
	return {
		verb: verb.text,
		replay: { cwd, env, globals: globals.map((word) => word.text), args },
	};
}

/** Why a command a substitution runs may write, or `undefined` when it only reads. */
function substitutionWrites(simple: DecodedSimpleCommand): string | undefined {
	const head = simple.words[0];
	if (!head) return undefined;
	// An input (a here-doc message) only reads; an output may write a file.
	if (simple.output) return `\`${head.text}\` with an output redirection`;
	if (!head.hidden && READ_ONLY_COMMANDS.includes(head.text)) return undefined;
	const git = readGitCommand(simple, "", false);
	if (git && "verb" in git && READ_ONLY_GIT_VERBS.includes(git.verb))
		return undefined;
	return `\`${head.text}\``;
}

/** One of the ways to write git's `--output=<file>`, cut short or not. */
const isOutputOption = (word: string) =>
	word.startsWith("--o") && "--output".startsWith(word.split("=")[0] ?? "");

/**
 * #4483: whether a bash command runs nothing but commands known to read. `false`
 * for all it cannot place: an output redirection, a word the shell expands, a
 * group or function body, a variable or git option before the verb but `-C`.
 */
export function commandOnlyReads(command: string): boolean {
	const canonical = canonicalizeGuardCommand(command);
	const { bodies, complete } = guardSubstitutions(canonical);
	const reads = ({ words, output, grouping }: DecodedSimpleCommand) => {
		const [head = "cd", ...rest] = words.map((word) => word.text);
		return (
			!output &&
			!grouping &&
			!words.some((word) => word.hidden || isOutputOption(word.text)) &&
			(head === "cd" ||
				READ_ONLY_COMMANDS.includes(head) ||
				(SCOPE_GIT_HEADS.includes(head) &&
					READ_ONLY_GIT_VERBS.includes(rest[rest[0] === "-C" ? 2 : 0] ?? "")))
		);
	};
	return (
		complete &&
		[canonical, ...bodies.map(({ body }) => body)]
			.flatMap(decodeShellCommand)
			.every(reads)
	);
}

/** Commands that only read: {@link SCOPE_NEUTRAL_COMMANDS}, `ls` and `pwd`. */
const READ_ONLY_COMMANDS: readonly string[] = [
	...SCOPE_NEUTRAL_COMMANDS,
	"ls",
	"pwd",
];

/**
 * Build, lint and test steps a replay skips: they do not stage (the
 * maintainer, 2026-11-14). `make` with any literal words; `npm` with one of
 * these verbs.
 */
const NPM_STEP_VERBS: readonly string[] = ["test", "t", "run", "run-script"];

function isBuildStep(words: DecodedSimpleCommand["words"]): boolean {
	const head = words[0]?.text;
	if (head === "make") return true;
	return head === "npm" && NPM_STEP_VERBS.includes(words[1]?.text ?? "");
}

/** `set` flags and `-o` names that only change when the shell stops. */
const SET_FLAGS = /^[-+][euxv]*o?$/;
const SET_OPTIONS: readonly string[] = [
	"errexit",
	"nounset",
	"pipefail",
	"xtrace",
	"verbose",
];

/** Why a `set` changes more than when the shell stops, or `undefined`. */
function setChanges(words: DecodedSimpleCommand["words"]): string | undefined {
	for (let at = 1; at < words.length; at++) {
		const word = words[at];
		if (
			!word ||
			word.hidden ||
			word.text.length < 2 ||
			!SET_FLAGS.test(word.text)
		)
			return `\`set ${word?.text ?? ""}\``;
		if (!word.text.endsWith("o")) continue;
		const option = words[++at];
		if (!option || !SET_OPTIONS.includes(option.text))
			return `\`set ${word.text} ${option?.text ?? ""}\``;
	}
	return undefined;
}

/**
 * Applies an `export` to `exported`, or says why it is not replayed: each
 * word a literal `NAME=value` (see {@link assignmentEffect}).
 */
function exportChanges(
	words: DecodedSimpleCommand["words"],
	exported: Record<string, string>,
): string | undefined {
	for (const word of words.slice(1)) {
		if (word.hidden || word.tildeExpands)
			return "`export` with a word the shell expands";
		if (!ASSIGNMENT.test(word.text)) return `\`export ${word.text}\``;
		const assignment = assignmentEffect(word);
		if (typeof assignment === "string")
			return `\`export ${word.text.slice(0, word.text.indexOf("="))}\`, a variable git reads`;
		if (assignment.effect === "carried")
			exported[assignment.name] = assignment.value;
	}
	return undefined;
}

/** The commit reads its message, and nothing else, from its standard input. */
function readsMessageFromInput(args: readonly string[]): boolean {
	return args.some(
		(arg, at) =>
			arg === "-F-" ||
			arg === "--file=-" ||
			(arg === "-" && (args[at - 1] === "-F" || args[at - 1] === "--file")),
	);
}

/**
 * #5553: the commit a bash command runs, as the staged-delta read replays it
 * with `git commit --dry-run`. Admitted, and nothing else (gates fail closed):
 * exactly one command that may commit, a plain `git commit` with literal words
 * (a double-quoted `-m` value is replaced by {@link REPLAYED_MESSAGE}), behind
 * `time`, `timeout` or `env` at most (see {@link skipWrappers}), reading a
 * redirection only as its `-F -` message. Before it, each finishing before the
 * next starts (`&&` or `;`) with no redirection or group: `cd <existing dir>`,
 * `export NAME=value`, a `set` of stop flags, a {@link READ_ONLY_COMMANDS}
 * word, a build step ({@link isBuildStep}), a read-only git verb, a `git add`,
 * and, before `&&` only, a `git rm` or `git mv`. Every command substitution,
 * here-doc ones included, runs only reading commands. Anything else is
 * `unresolved`, which the read refuses: an earlier command (a script,
 * `git reset`) may change what the commit carries after pi-lens looked.
 */
export function planStagedCommit(
	toolName: string,
	input: unknown,
	cwd: string,
): StagedCommitPlan {
	if (toolName !== "bash") return { unresolved: `the ${toolName} tool` };
	const canonical = canonicalizeGuardCommand(getShellCommand(input));
	const substitutions = guardSubstitutions(canonical);
	if (!substitutions.complete)
		return {
			unresolved:
				"a quote or command substitution that does not close, or substitutions nested past three levels",
		};
	// Every substitution, an unquoted here-doc's included, comes from the one
	// parser; the decoder's own here-doc commands are not steps of the chain.
	const commands: DecodedSimpleCommand[] = [];
	for (const simple of decodeShellCommand(canonical))
		if (!simple.heredocSubstitution) commands.push(simple);
	const substituted = substitutions.bodies.flatMap(({ body }) =>
		decodeShellCommand(body),
	);
	for (const simple of substituted) {
		const writes = substitutionWrites(simple);
		if (writes) return { unresolved: `a command substitution runs ${writes}` };
	}
	const mayCommit = decodeShellWords(canonical).filter((segment) =>
		containsGuardedGitVerb(segment.words, 0, COMMIT_ONLY_MATCHER),
	);
	if (mayCommit.length > 1)
		return { unresolved: "more than one command that may commit" };
	const commitAt = commands.findIndex((simple) =>
		containsGuardedGitVerb(simple.words, 0, COMMIT_ONLY_MATCHER),
	);
	if (commitAt < 0)
		return { unresolved: "git commit run through another command" };
	let dir = cwd;
	const exported: Record<string, string> = {};
	const steps: ReplayedStep[] = [];
	for (const simple of commands.slice(0, commitAt)) {
		const words = simple.words;
		const head = words[0];
		const name =
			head?.text === "npm" || head?.text === "export" || head?.text === "set"
				? words
						.slice(0, 2)
						.map((word) => word.text)
						.join(" ")
				: (head?.text ?? "");
		if (simple.exit !== "and" && simple.exit !== "seq")
			return { unresolved: `\`${name}\` running alongside the commit` };
		if (simple.grouping || simple.redirected)
			return { unresolved: `\`${name}\` with a group or a redirection` };
		if (!head || head.hidden) return { unresolved: `\`${name}\`` };
		if (head.text === "cd") {
			const target = words[1];
			const next =
				words.length === 2 &&
				target &&
				!target.hidden &&
				!target.tildeExpands &&
				!target.text.startsWith("-")
					? path.resolve(dir, target.text)
					: undefined;
			if (!next || !isExistingDirectory(next))
				return { unresolved: "a `cd` pi-lens cannot follow" };
			dir = next;
			continue;
		}
		if (head.text === "export") {
			const why = exportChanges(words, exported);
			if (why) return { unresolved: why };
			continue;
		}
		if (head.text === "set") {
			const why = setChanges(words);
			if (why) return { unresolved: why };
			continue;
		}
		if (READ_ONLY_COMMANDS.includes(head.text)) continue;
		if (isBuildStep(words)) {
			if (words.some((word) => word.hidden))
				return { unresolved: `\`${name}\` with a word the shell expands` };
			continue;
		}
		const git = readGitCommand(simple, dir, false, exported);
		if (git === undefined)
			return { unresolved: `\`${name}\`, which runs before the commit` };
		if ("unresolved" in git) return git;
		if (READ_ONLY_GIT_VERBS.includes(git.verb)) continue;
		if (git.verb === "add") {
			steps.push({ verb: "add", ...git.replay });
			continue;
		}
		// A failed `git rm` or `git mv` must stop the commit: the replay of
		// `git rm` checks less than the real one.
		if ((git.verb === "rm" || git.verb === "mv") && simple.exit === "and") {
			steps.push({ verb: git.verb, ...git.replay });
			continue;
		}
		return { unresolved: `git ${git.verb}, which runs before the commit` };
	}
	const simple = commands[commitAt];
	if (!simple || simple.grouping || simple.exit === "background")
		return { unresolved: "a commit in a group or the background" };
	const commit = readGitCommand(simple, dir, true, exported);
	if (!commit) return { unresolved: "git commit run through another command" };
	if ("unresolved" in commit) return commit;
	// The one command that may commit is a plain git of another verb
	// (`git $verb` reads as one that may): nothing to replay it as.
	if (commit.verb !== "commit")
		return { unresolved: `git ${commit.verb} that may commit` };
	// The dry run reads its own input. A redirection that feeds the commit
	// its message changes nothing it carries; one that feeds anything else
	// (an answer to `--interactive`, a path list) is not replayed.
	if (simple.input && !readsMessageFromInput(commit.replay.args))
		return { unresolved: "a commit that reads a redirection as input" };
	return { steps, commit: commit.replay };
}

function isTurnEndFindingsCache(value: unknown): value is TurnEndFindingsCache {
	if (!value || typeof value !== "object") return false;
	const record = value as Partial<TurnEndFindingsCache>;
	const skipCauses = (value as Partial<TurnEndFindingsCache>).skipCauses;
	return (
		typeof record.content === "string" &&
		typeof record.hasBlockers === "boolean" &&
		Array.isArray(record.affectedFiles) &&
		record.affectedFiles.every((file) => typeof file === "string") &&
		typeof record.sessionId === "string" &&
		typeof record.projectSeqStart === "number" &&
		typeof record.projectSeqEnd === "number" &&
		Number.isFinite(record.projectSeqStart) &&
		Number.isFinite(record.projectSeqEnd) &&
		!!record.fileSeqByPath &&
		typeof record.fileSeqByPath === "object" &&
		Object.values(record.fileSeqByPath).every(
			(seq) => typeof seq === "number" && Number.isFinite(seq),
		) &&
		!!record.fileContentHashes &&
		wellFormedHashes(record.fileContentHashes) &&
		(record.blockerContentHashes === undefined ||
			wellFormedHashes(record.blockerContentHashes)) &&
		(record.affectedFilesTruncated === undefined ||
			typeof record.affectedFilesTruncated === "boolean") &&
		(record.blockingFiles === undefined ||
			Array.isArray(record.blockingFiles)) &&
		(skipCauses === undefined ||
			(Array.isArray(skipCauses) &&
				skipCauses.every((key) => typeof key === "string"))) &&
		wellFormedStamp(record.blockerWrittenAt) &&
		carriesWellFormedBlockers(record)
	);
}

/**
 * The only `carriedBlockers` a record may hold (#4738): absent, or a list of
 * non-empty partitions, each with a string owner other than the record's own
 * and every owner distinct, beside a non-empty top-level `blockerContent` (a
 * writer keeps a carried partition only under a top-level one). Any other form
 * is not a record, so the gate refuses it.
 */
function carriesWellFormedBlockers(
	record: Partial<TurnEndFindingsCache>,
): boolean {
	const carried = record.carriedBlockers;
	if (carried === undefined) return true;
	if (!Array.isArray(carried) || carried.length === 0) return false;
	if (typeof record.blockerContent !== "string" || !record.blockerContent)
		return false;
	const owners = new Set<string>([String(record.sessionId)]);
	return carried.every((partition) => {
		const ok =
			!!partition &&
			typeof partition.sessionId === "string" &&
			!owners.has(partition.sessionId) &&
			typeof partition.blockerContent === "string" &&
			partition.blockerContent.length > 0 &&
			Array.isArray(partition.blockingFiles) &&
			partition.blockingFiles.every((file) => typeof file === "string") &&
			wellFormedStamp(partition.blockerWrittenAt) &&
			(partition.contentHashes === undefined ||
				wellFormedHashes(partition.contentHashes));
		if (ok) owners.add(partition.sessionId);
		return ok;
	});
}

/**
 * A partition's write stamp (#4750): absent (a released writer's record) or an
 * epoch-ms number. Any other value is not a record, so the gate refuses it
 * rather than read an age it cannot compute as never expiring.
 */
function wellFormedStamp(stamp: unknown): boolean {
	return stamp === undefined || Number.isFinite(stamp);
}

/** A hash per file key. Any other value is not a record, so the gate refuses it. */
function wellFormedHashes(hashes: unknown): boolean {
	return (
		typeof hashes === "object" &&
		hashes !== null &&
		Object.values(hashes).every((hash) => typeof hash === "string")
	);
}

/** A stored record's fields as read, before any of them is trusted. */
type StoredRecord = Partial<TurnEndFindingsCache>;

/**
 * A stored value: its fields, or `undefined` fields for a value that is not an
 * object (#4733 r2). It is present, so the gate still refuses it, and it is
 * never read as a record that makes no claim.
 */
interface StoredValue {
	readonly fields: StoredRecord | undefined;
}

/**
 * The stored value WHATEVER ITS AGE (#4725), or `undefined` when there is none
 * or it cannot be read.
 *
 * The cache's freshness window is the gate's bound on TRUSTING a recorded
 * blocker, not a reason for the record's own writers to stop seeing it. Read
 * through the window, a stale record was invisible to every writer that could
 * carry or retire it: a clean write latched `cache_stale`, the turn end's
 * clean-up skipped it, and it refused every commit in every later session.
 */
function storedRecord(
	cacheManager: CacheManager,
	cwd: string,
): StoredValue | undefined {
	const read = cacheManager.readCache<unknown>(
		"turn-end-findings",
		cwd,
		Number.POSITIVE_INFINITY,
	);
	if (!read) return undefined;
	const { data } = read;
	// The parse that makes the type true, not a verdict: every claim predicate
	// already fails closed on a value with none of the record's fields.
	return {
		fields:
			data && typeof data === "object" ? (data as StoredRecord) : undefined,
	};
}

function cacheRecord(
	cacheManager: CacheManager,
	cwd: string,
): TurnEndFindingsCache | undefined {
	const fields = storedRecord(cacheManager, cwd)?.fields;
	return isTurnEndFindingsCache(fields) ? fields : undefined;
}

/**
 * True only for a record that states it carries no blocker (#4725): an explicit
 * `hasBlockers: false`, no test failures, and no blocker text. These are the
 * only fields a commit verdict reads to ALLOW, so a record that claims them
 * answers for nothing whichever session wrote it and however old it is. Every
 * other form (a blocker, a contradiction, a record with no claim at all) is
 * not admitted here and keeps failing closed.
 */
function claimsNoBlocker(fields: StoredRecord | undefined): boolean {
	if (!fields) return false;
	return (
		fields.hasBlockers === false &&
		(fields.testFailures === undefined || fields.testFailures === false) &&
		(fields.blockerContent === undefined || fields.blockerContent === "") &&
		// #4733 r1 F7: a test failure's text or files contradict the claim too.
		(fields.testFailureContent === undefined ||
			fields.testFailureContent === "") &&
		(fields.testFailureFiles === undefined ||
			(Array.isArray(fields.testFailureFiles) &&
				fields.testFailureFiles.length === 0)) &&
		// #4738: another session's carried blocker contradicts it too.
		fields.carriedBlockers === undefined
	);
}

/**
 * Every session's blocker sections in `record`, the top-level owner's first
 * (#4738). A record from before #4738 has no `carriedBlockers`, so it reads as
 * one partition owned by its `sessionId`.
 */
function recordPartitions(record: TurnEndFindingsCache): BlockerPartition[] {
	const top: BlockerPartition[] = record.blockerContent
		? [
				{
					sessionId: record.sessionId,
					blockerContent: record.blockerContent,
					blockingFiles: record.blockingFiles ?? [],
					blockerWrittenAt: record.blockerWrittenAt,
					contentHashes: record.blockerContentHashes,
				},
			]
		: [];
	return [...top, ...(record.carriedBlockers ?? [])];
}

/**
 * The record fields for `partitions`, the first at top level and the rest
 * carried (#4738). `owner` is the first partition's session, `undefined` when
 * none is left, so the caller names the owner of a record that holds no
 * blocker section.
 */
export function blockerPartitionFields(
	partitions: readonly BlockerPartition[],
): {
	owner: string | undefined;
	blockerContent: string | undefined;
	blockingFiles: string[] | undefined;
	carriedBlockers: BlockerPartition[] | undefined;
	blockerWrittenAt: number | undefined;
} {
	const [top, ...carried] = partitions;
	return {
		owner: top?.sessionId,
		blockerContent: top?.blockerContent,
		blockingFiles: top?.blockingFiles,
		carriedBlockers: carried.length > 0 ? carried : undefined,
		blockerWrittenAt: top?.blockerWrittenAt,
	};
}

/**
 * The gate's one rule for "this file is gone", for blocker sections and test
 * holds: the file system says nothing is at the path while the project folder
 * is there. Any other answer (no access, a folder that is unreachable) is no
 * proof, so what names the file stays. A stat, never a read.
 */
function fileGone(filePath: string, cwd: string): boolean {
	try {
		return (
			nodeFs.statSync(cwd).isDirectory() &&
			nodeFs.statSync(resolveGuardPath(filePath, cwd), {
				throwIfNoEntry: false,
			}) === undefined
		);
	} catch {
		// none: fail closed, the hold or section stays and the gate refuses on
		// it: the refusal is this failure's record.
		return false;
	}
}

/**
 * `partition` with the sections `leaves` admits removed, the files `dropKeys`
 * names gone from its `blockingFiles` (#4738). Text the parse cannot attribute
 * keeps the whole partition, byte for byte (fail closed, #1561); so does a
 * partition that loses no section.
 */
function trimPartition(
	partition: BlockerPartition,
	cwd: string,
	dropKeys: ReadonlySet<PathKey>,
	leaves: (section: BlockerSection) => boolean,
): { kept: BlockerPartition | undefined; dropped: number } {
	const sections = blockingProvenance(
		partition.blockerContent,
		partition.blockingFiles,
		cwd,
	);
	if (!sections) return { kept: partition, dropped: 0 };
	const blockingFiles = partition.blockingFiles.filter(
		(file) => !dropKeys.has(guardPathKey(file, cwd)),
	);
	const keptSections = sections.filter((section) => !leaves(section));
	const dropped = sections.length - keptSections.length;
	if (keptSections.length === 0) return { kept: undefined, dropped };
	return {
		kept: {
			sessionId: partition.sessionId,
			blockerContent:
				dropped > 0
					? keptSections.map((section) => section.lines.join("\n")).join("\n\n")
					: partition.blockerContent,
			blockingFiles,
			blockerWrittenAt: partition.blockerWrittenAt,
		},
		dropped,
	};
}

/** One row per write that drops another session's or a shared record's sections (#4738). */
function logSectionsDropped(
	cwd: string,
	by: "turn_end" | "write",
	basis: "own_session" | "file_gone" | "no_file",
): void {
	logLatency({
		type: "phase",
		toolName: "git-guard",
		filePath: cwd,
		phase: "sections_dropped",
		durationMs: 0,
		result: basis,
		metadata: { by, basis },
	});
}

/**
 * What a turn-end rewrite leaves out of the other sessions' partitions: a
 * section whose file is gone, and text no file owns once it expired (#4750).
 */
export interface CarriedDrops {
	gone: boolean;
	noFile: boolean;
}

/**
 * The `sections_dropped` rows for `dropped`, one per basis. The write that
 * leaves the sections out calls it, never the read that found them (#4750:
 * the read logged them, so a turn end that wrote nothing still logged drops).
 */
export function logCarriedDrops(cwd: string, dropped: CarriedDrops): void {
	if (dropped.noFile) logSectionsDropped(cwd, "turn_end", "no_file");
	if (dropped.gone) logSectionsDropped(cwd, "turn_end", "file_gone");
}

/**
 * True once `partition`'s owner wrote it longer ago than the gate trusts the
 * record (#4750). A partition with no stamp (a writer before #4750) has no age
 * yet, so it is not past the window: the carry stamps it with the time it
 * first read it, the turn end writes that stamp, and the window runs from
 * there.
 */
function pastFreshnessWindow(
	partition: BlockerPartition,
	now: number,
): boolean {
	const writtenAt = partition.blockerWrittenAt;
	return writtenAt !== undefined && now - writtenAt > DEFAULT_MAX_AGE_MS;
}

/**
 * The other sessions' blocker sections a turn-end rewrite carries (#4738).
 *
 * The composer's write is this session's whole evidence, so it replaces this
 * session's own partition, and only that. Another session's FILE section stays
 * until its file is re-checked whole and clean (`syncGitGuardRecord`) or is
 * gone (the gate's `affected_files_resolved` rule). Text of another session's
 * that names no file (a project lane's report: trivy, knip, secrets, cascade)
 * has no file to re-check, and this session's lanes may not have re-run (a
 * lane that is unavailable, or a report of the other session's own edits), so
 * it stays with its owner, whole, until the owner's next turn end replaces it
 * or the gate's freshness window has passed since the owner wrote it (#4750).
 * Before #4750 every turn end replaced it, so the gate allowed a commit
 * nothing had re-checked.
 *
 * @returns the stored value, read whatever its age (#4725: the composer read
 * it through the freshness window, so a day-old record was invisible to it and
 * its write replaced the record whole), the partitions to carry, and what the
 * write leaves out, for `logCarriedDrops` once it has written.
 *
 * #4921: `sessionId` is the composing turn's session, the one whose own
 * partition the write replaces; omitted, the coordinator's.
 */
export function readTurnEndGuardRecord(
	cacheManager: CacheManager,
	runtime: RuntimeCoordinator,
	cwd: string,
	sessionId?: string,
): {
	stored: Partial<TurnEndFindingsCache> | undefined;
	carried: BlockerPartition[];
	dropped: CarriedDrops;
} {
	const stored = storedRecord(cacheManager, cwd)?.fields;
	// The composer writes on every path that reads, so a stamp this read gave
	// a released partition reaches the record with that write.
	const { carried, dropped } = carriedTurnEndBlockers(
		stored,
		cwd,
		sessionId ?? runtime.telemetrySessionId,
	);
	return { stored, carried, dropped };
}

function carriedTurnEndBlockers(
	stored: StoredRecord | undefined,
	cwd: string,
	/** The session whose own partition is not carried. */
	me: string,
): { carried: BlockerPartition[]; dropped: CarriedDrops; stamped: boolean } {
	const dropped: CarriedDrops = { gone: false, noFile: false };
	if (!isTurnEndFindingsCache(stored))
		return { carried: [], dropped, stamped: false };
	const now = Date.now();
	const carried: BlockerPartition[] = [];
	// A released partition carried whole gets its first stamp here.
	let stamped = false;
	for (const partition of recordPartitions(stored)) {
		if (partition.sessionId === me) continue;
		if (
			!blockingProvenance(
				partition.blockerContent,
				partition.blockingFiles,
				cwd,
			) &&
			!pastFreshnessWindow(partition, now)
		) {
			if (partition.blockerWrittenAt === undefined) stamped = true;
			carried.push({
				...partition,
				blockerWrittenAt: partition.blockerWrittenAt ?? now,
			});
			continue;
		}
		const split = splitBlockerSections(
			partition.blockerContent,
			partition.blockingFiles,
			cwd,
		);
		if (split.unowned) dropped.noFile = true;
		const live = split.sections.filter(
			(section) => !fileGone(section.file, cwd),
		);
		if (live.length < split.sections.length) dropped.gone = true;
		if (live.length === 0) continue;
		carried.push({
			sessionId: partition.sessionId,
			blockerContent:
				live.length === split.sections.length && !split.unowned
					? partition.blockerContent
					: live.map((section) => section.lines.join("\n")).join("\n\n"),
			blockingFiles: partition.blockingFiles,
			blockerWrittenAt: partition.blockerWrittenAt,
		});
	}
	return { carried, dropped, stamped };
}

/**
 * The only fields a record that makes NO claim carries (#4733 r1 F3): what the
 * `--lens-guard`-off turn-end writer stores for delivery
 * (`clients/runtime-turn.ts`, the `else` branch), and 3.8.74's `{ content }`.
 * `deliverTo` (#4943) addresses the content, and `deliveryId`, `resolvedFiles`
 * (#5905), `blockerDeliveries`, `rows` and `skipCauses` (#6623) describe its
 * transcript entry; they claim nothing.
 */
const NO_CLAIM_FIELDS = [
	"content",
	"affectedFiles",
	"affectedFilesTruncated",
	"provenance",
	"deliverTo",
	"deliveryId",
	"resolvedFiles",
	"blockerDeliveries",
	"rows",
	"skipCauses",
] as const;

/**
 * True only for a record that holds no structured claim: an object with string
 * `content` and no field outside {@link NO_CLAIM_FIELDS}. Its `content` may
 * still be a blocker report the writer delivered (#4733 r2 F14), but no field
 * says so a check could answer, so it answers to no
 * file, so no re-check of one file clears it; the gate still refuses it, and a
 * settled turn end with no blocker retires it. Any other key (a claim, an
 * owner, a field no writer of these shapes stores) is not this form and keeps
 * failing closed.
 */
function makesNoClaim(fields: StoredRecord | undefined): boolean {
	return (
		!!fields &&
		typeof fields.content === "string" &&
		Object.keys(fields).every((key) =>
			NO_CLAIM_FIELDS.some((field) => field === key),
		)
	);
}

/**
 * The lines of a rendered blocker paragraph, each with the key of the file it
 * reports on, or `undefined` when the paragraph opens with no file: an
 * advisory, a heading, or a lane's report (trivy, knip, secrets, cascade).
 */
function attributedLines(
	paragraph: string,
	cwd: string,
): Array<{ line: string; key: PathKey }> | undefined {
	let key: PathKey | undefined;
	const lines: Array<{ line: string; key: PathKey }> = [];
	for (const line of paragraph.split("\n")) {
		const file = blockerSectionFile(line);
		if (file !== undefined) key = guardPathKey(file, cwd);
		if (key === undefined) return undefined;
		lines.push({ line, key });
	}
	return lines;
}

/** Blockers by the file they report on, and the text no file owns. */
interface ReportedBlockers {
	files: Set<PathKey>;
	text: Set<string>;
}

/** `content` is a stored field, so anything but text reports nothing. */
function reportedBlockers(content: unknown, cwd: string): ReportedBlockers {
	const found: ReportedBlockers = { files: new Set(), text: new Set() };
	if (typeof content !== "string" || !content) return found;
	for (const paragraph of content.split("\n\n")) {
		const lines = attributedLines(paragraph, cwd);
		if (lines) for (const { key } of lines) found.files.add(key);
		else found.text.add(paragraph);
	}
	return found;
}

/**
 * `message` without what is `gone`: the message itself when it reports none of
 * it, `undefined` when nothing else is left to tell.
 */
function withoutGone(
	message: StagedTurnEnd,
	gone: ReportedBlockers,
	cwd: string,
): StagedTurnEnd | undefined {
	const live = (content: string): string =>
		content
			.split("\n\n")
			.flatMap((paragraph) => {
				if (gone.text.has(paragraph)) return [];
				const kept = attributedLines(paragraph, cwd)?.filter(
					({ key }) => !gone.files.has(key),
				);
				if (!kept) return [paragraph];
				return kept.length > 0 ? [kept.map(({ line }) => line).join("\n")] : [];
			})
			.join("\n\n");
	const content = live(message.content);
	if (content === message.content) return message;
	if (!content) return undefined;
	return {
		...message,
		content,
		blockerDeliveries: message.blockerDeliveries?.filter(
			({ filePath }) => !gone.files.has(guardPathKey(filePath, cwd)),
		),
		// The new text no longer holds the old rows: claiming them would tell
		// the transcript rows the agent never received. At most one repeat.
		rows: undefined,
	};
}

/**
 * The one way a gate writer changes a record whose blockers it judged (#5999
 * S1): `after` replaces `before`, or nothing does. A blocker that leaves its
 * owner's part of the record also leaves the message its owner has not read
 * (`clients/turn-end-deliveries.ts`), and so does a test failure, which no
 * session owns. What `after` still carries stays in the slots, and a turn end
 * that replaces the record with its own message does not come through here: the
 * replaced message is still true. The slot goes first, so a process that dies
 * between the two leaves a record that still holds the blocker.
 */
function settleGuardRecord(
	runtime: RuntimeCoordinator,
	cacheManager: CacheManager,
	cwd: string,
	before: StoredRecord | undefined,
	after?: TurnEndFindingsCache,
): void {
	const retire = (
		owner: string | undefined,
		text: unknown,
		still: unknown,
	): void => {
		const gone = reportedBlockers(text, cwd);
		const left = reportedBlockers(still, cwd);
		for (const key of left.files) gone.files.delete(key);
		for (const paragraph of left.text) gone.text.delete(paragraph);
		if (gone.files.size > 0 || gone.text.size > 0)
			retireFromSlots(cwd, owner, (waiting) => withoutGone(waiting, gone, cwd));
	};
	if (isTurnEndFindingsCache(before)) {
		const left = after ? recordPartitions(after) : [];
		for (const { sessionId, blockerContent } of recordPartitions(before))
			retire(
				sessionId,
				blockerContent,
				left.find((partition) => partition.sessionId === sessionId)
					?.blockerContent,
			);
		retire(undefined, before.testFailureContent, after?.testFailureContent);
	}
	if (after) {
		writeGitGuardRecord(cacheManager, runtime, cwd, after);
		return;
	}
	cacheManager.clearCache("turn-end-findings", cwd);
	runtime.clearGitGuardCacheUnknown(cwd);
}

/** One row per retired record: a retire removes the record it describes. */
function logRecordRetired(
	cwd: string,
	by: "turn_end" | "write",
	basis:
		| "own_session"
		| "no_blocker"
		| "no_claim"
		| "rechecked"
		| "file_gone"
		| "no_file"
		| "damaged",
): void {
	logLatency({
		type: "phase",
		toolName: "git-guard",
		filePath: cwd,
		phase: "record_retired",
		durationMs: 0,
		result: basis,
		metadata: { by, basis },
	});
}

/**
 * The turn end's clean-up of the persisted record, once the turn settled with
 * no blocker in the runtime (the caller's guard). It retires the record when
 * it is this session's own and holds no test failure (the rule both turn-end
 * branches applied before #4725), when it claims no blocker at all, or when it
 * makes no claim (#4733 r1 F3: the `--lens-guard`-off writer's record, which
 * answers to no file) — read whatever its age, so a record the freshness
 * window hides is no longer kept for good. A record another session wrote
 * that still carries a blocker stays: this session's turn end did not
 * re-check it (`syncGitGuardRecord` clears it file by file as this session
 * re-checks the files it names). The latch that described the record goes
 * with it; a dispatch latch stays (`RecordLatchReason`).
 *
 * #4921: `sessionId` is the settling turn's session, whose own partition
 * leaves; omitted, the coordinator's.
 *
 * @returns true when the record was retired.
 */
export function retireSettledGitGuardRecord(
	runtime: RuntimeCoordinator,
	cacheManager: CacheManager,
	cwd: string,
	sessionId?: string,
): boolean {
	const stored = storedRecord(cacheManager, cwd)?.fields;
	if (!stored) return false;
	const me = sessionId ?? runtime.telemetrySessionId;
	const own =
		stored.sessionId === me &&
		stored.testFailures !== true &&
		stored.carriedBlockers === undefined;
	const basis = own
		? "own_session"
		: claimsNoBlocker(stored)
			? "no_blocker"
			: makesNoClaim(stored)
				? "no_claim"
				: undefined;
	if (basis) {
		settleGuardRecord(runtime, cacheManager, cwd, stored);
		logRecordRetired(cwd, "turn_end", basis);
		return true;
	}
	return retireOwnPartition(runtime, cacheManager, cwd, stored, me);
}

/**
 * The settled turn end's share of a record it does not own whole (#4738):
 * this session's own blocker sections leave (its runtime holds no blocker),
 * every other session's stay as the composer carries them (a section whose
 * file is gone leaves, and so does text no file owns once it expired, #4750),
 * and the record is deleted only when none is left.
 *
 * @returns true when the record was deleted.
 */
function retireOwnPartition(
	runtime: RuntimeCoordinator,
	cacheManager: CacheManager,
	cwd: string,
	stored: StoredRecord,
	me: string,
): boolean {
	if (!isTurnEndFindingsCache(stored)) return false;
	// A record this session owns whole: the rule above decided it.
	if (stored.sessionId === me && stored.carriedBlockers === undefined)
		return false;
	const ownDropped = recordPartitions(stored).some(
		(partition) => partition.sessionId === me,
	);
	const {
		carried: kept,
		dropped,
		stamped,
	} = carriedTurnEndBlockers(stored, cwd, me);
	if (!ownDropped && !dropped.gone && !dropped.noFile) {
		// #4762 r3: nothing dropped, so the partitions kept are the stored ones
		// in their order. A released one just got its first stamp, and only a
		// write keeps it: unwritten, every read-only turn end would restart its
		// window and the report would never expire.
		if (stamped) {
			const fields = blockerPartitionFields(kept);
			writeGitGuardRecord(cacheManager, runtime, cwd, {
				...stored,
				carriedBlockers: fields.carriedBlockers,
				blockerWrittenAt: fields.blockerWrittenAt,
			});
		}
		return false;
	}
	const testFailures = stored.testFailures === true;
	// Nothing is left only when every other session's section left with its
	// file or expired: a record shared with another session holds at least one
	// of theirs.
	if (kept.length === 0 && !testFailures) {
		settleGuardRecord(runtime, cacheManager, cwd, stored);
		logRecordRetired(cwd, "turn_end", dropped.noFile ? "no_file" : "file_gone");
		return true;
	}
	if (ownDropped) logSectionsDropped(cwd, "turn_end", "own_session");
	logCarriedDrops(cwd, dropped);
	const fields = blockerPartitionFields(kept);
	const owner = fields.owner ?? stored.sessionId;
	const content = [
		fields.blockerContent,
		testFailures ? stored.testFailureContent : undefined,
	]
		.filter((value): value is string => !!value)
		.join("\n\n");
	settleGuardRecord(runtime, cacheManager, cwd, stored, {
		...stored,
		content,
		// The rewritten text does not hold the old rows: claim only what it has.
		rows: undefined,
		blockerContent: fields.blockerContent,
		blockingFiles: fields.blockingFiles,
		carriedBlockers: fields.carriedBlockers,
		blockerWrittenAt: fields.blockerWrittenAt,
		hasBlockers: kept.length > 0 || testFailures,
		sessionId: owner,
		// Nothing new to deliver: the sections kept were already in the record.
		consumed: stored.consumed === true,
		// #4943: the content is now the owner's blocker text, not the message
		// the composer addressed.
		deliverTo: undefined,
	});
	return false;
}

/**
 * Every reason this module latches about the stored record itself (#4733 r1
 * F4), the only reasons the coordinator's latch slot holds. A dispatch that
 * never answered is latched per file instead
 * (`markGitGuardDispatchUnanswered`, #4733 r2 F12), so a writer that deletes
 * or rewrites the record clears this slot and leaves that latch alone.
 */
type RecordLatchReason =
	| "blocking_provenance_untrusted"
	| "cache_write_failed"
	| "cache_fresh"
	| "cache_stale"
	| "cache_malformed"
	| "cache_unreadable";

function markCacheUnknown(
	runtime: RuntimeCoordinator,
	reason: RecordLatchReason,
	cwd: string,
): void {
	runtime.markGitGuardCacheUnknown(reason, cwd);
}

/**
 * The session a rewritten record belongs to (#4733 r1 F1). The owner speaks
 * for the record's blocker sections, so a writer keeps the stored owner while
 * any stored section survives its write, and stamps this session only when it
 * writes none. Test failures carry no owner: only a passing run clears them.
 */
function recordOwner(
	existing: TurnEndFindingsCache | undefined,
	runtime: RuntimeCoordinator,
	storedSectionSurvives: boolean,
): string {
	return existing && storedSectionSurvives
		? existing.sessionId
		: runtime.telemetrySessionId;
}

/**
 * #5968: the hash of the bytes each file of `partition` was found blocked in.
 * Sampling the file again at a write about another file hid an outside fix from
 * every later session, and one hash per file gave a newer section the bytes of
 * another session's older one. So a section answers by its own owner alone:
 * that session's live record, then what the stored record holds of its section,
 * and only then the file as it is `now`.
 */
function sectionHashes(
	{ sessionId, blockerContent, blockingFiles }: BlockerPartition,
	earlier: TurnEndFindingsCache | undefined,
	now: Readonly<Record<string, string>>,
	runtime: RuntimeCoordinator,
	cwd: string,
): Record<string, string> {
	const hashes: Record<string, string> = {};
	// The sections, also beside text no file owns: that text expires alone.
	for (const { key, file } of splitBlockerSections(
		blockerContent,
		blockingFiles,
		cwd,
	).sections) {
		const text = pathKeyText(key);
		const filePath = resolveGuardPath(file, cwd);
		const hash =
			(runtime.blockers?.inlineBlockerOwner(filePath) === sessionId
				? runtime.blockers.inlineBlockerAt(filePath)?.recordedHash
				: earlier && sectionHashOf(earlier, sessionId, text)) ?? now[text];
		if (hash !== undefined) hashes[text] = hash;
	}
	return hashes;
}

/** The stored hash of `owner`'s section of a file, as it was written. */
function sectionHashOf(
	stored: TurnEndFindingsCache,
	owner: string,
	fileKey: string,
): string | undefined {
	const hashes = recordPartitions(stored).find(
		({ sessionId }) => sessionId === owner,
	)?.contentHashes;
	return (hashes ?? stored.fileContentHashes)[fileKey];
}

/** Persist a complete, bounded, content-bound guard record. */
export function writeGitGuardRecord(
	cacheManager: CacheManager,
	runtime: RuntimeCoordinator,
	cwd: string,
	record: TurnEndFindingsCache,
): boolean {
	const capped = capAffectedFiles(
		Array.isArray(record.affectedFiles) ? record.affectedFiles : [],
		cwd,
	);
	const fileSeqByPath = { ...record.fileSeqByPath };
	for (const file of capped.files) {
		const key = guardPathKey(file, cwd);
		if (fileSeqByPath[pathKeyText(key)] === undefined) {
			fileSeqByPath[pathKeyText(key)] = runtime.getFileSeq(
				resolveGuardPath(file, cwd),
			);
		}
	}
	const currentProvenance = snapshotAdvisoryProvenance({
		cwd,
		runtime,
		generation: 0,
		files: capped.files.map((file) => ({
			path: file,
			role: "affected" as const,
		})),
		truncated: capped.truncated,
	});
	const fileContentHashes = Object.fromEntries(
		currentProvenance.files.map((file) => [
			pathKeyText(guardPathKey(file.path, cwd)),
			file.sha256,
		]),
	);
	const earlier = storedRecord(cacheManager, cwd)?.fields;
	const sections = recordPartitions(record).map((partition) => ({
		...partition,
		contentHashes: sectionHashes(
			partition,
			isTurnEndFindingsCache(earlier) ? earlier : undefined,
			fileContentHashes,
			runtime,
			cwd,
		),
	}));
	// The record's one hash per file is its first section's.
	for (const { contentHashes } of [...sections].reverse())
		for (const [text, hash] of Object.entries(contentHashes))
			if (text in fileContentHashes) fileContentHashes[text] = hash;
	const hashesOf = (owner: string) =>
		sections.find(({ sessionId }) => sessionId === owner)?.contentHashes;
	const data: TurnEndFindingsCache = {
		...record,
		affectedFiles: capped.files,
		affectedFilesTruncated: capped.truncated,
		fileSeqByPath,
		blockingFiles: Array.isArray(record.blockingFiles)
			? capAffectedFiles(record.blockingFiles, cwd).files
			: undefined,
		fileContentHashes,
		blockerContentHashes: hashesOf(record.sessionId),
		carriedBlockers: record.carriedBlockers?.map((partition) => ({
			...partition,
			contentHashes: hashesOf(partition.sessionId),
		})),
		provenance: record.provenance ?? currentProvenance,
	};
	try {
		cacheManager.writeCache("turn-end-findings", data, cwd);
		runtime.clearGitGuardCacheUnknown(cwd);
		return true;
	} catch {
		markCacheUnknown(runtime, "cache_write_failed", cwd);
		return false;
	}
}

export function logDecision(
	cwd: string,
	decision: "blocked" | "allowed" | "unknown",
	reasonCategory: string,
	metadata: Record<string, unknown> = {},
): void {
	logLatency({
		type: "phase",
		toolName: "git-guard",
		filePath: cwd,
		phase: "decision",
		durationMs: 0,
		result: decision,
		metadata: { decision, reasonCategory, ...metadata },
	});
}

/**
 * What clears an unknown state this session's own evidence describes: a write
 * re-dispatches the file and rewrites (or clears) the record and the latch.
 * Never "start a fresh session": a fresh session reads the same record (#4725).
 */
const RECHECK_REMEDY =
	"Write the affected files again so pi-lens re-checks them, then retry.";

/**
 * The tail of the `own-store-unreadable` row a damaged record leaves (#5997):
 * what the gate does while it stays that way, and what clears it.
 */
const RECORD_FAULT_CONSEQUENCE =
	"the commit gate refuses; a clean write replaces a record with no readable content, and an unreadable file needs a repair";

/**
 * A damaged record whose data is not JSON, or has no content (#5997). It holds
 * no claim a gate could judge, so a clean write may replace it. A record that
 * fails to read (EACCES) or whose data parses stays, whatever its shape: the
 * gate cannot say it holds no blocker (#4725 keeps a non-record value refused).
 */
function holdsNoReadableRecord(detail: CacheInspectionDetail): boolean {
	return detail.dataFault === "unparseable";
}

/**
 * What clears a record `readCache` could not return (a damaged file), in the
 * words of its state (#5997). `RECHECK_REMEDY` named a write that did nothing
 * here; the repair states name the file because no write clears them.
 */
function damagedRecordRemedy(
	detail: CacheInspectionDetail,
	cwd: string,
): string {
	const file = displayProjectDataPath(cwd, "cache", "turn-end-findings.json");
	if (holdsNoReadableRecord(detail)) {
		return "The record holds nothing pi-lens can read. When this session holds no blocker, a clean check of a file you write replaces it: write a file again, then retry.";
	}
	if (detail.dataFault === "unreadable") {
		return `pi-lens cannot read its record ${file} or the .meta.json beside it, and does not replace a file it cannot read. Fix the permissions or encoding of the unreadable file or of its cache directory, or delete both files, then write a file again and retry.`;
	}
	return `pi-lens cannot use its record ${file} or the .meta.json beside it, and does not replace a record whose content it can read. Repair or delete both files, then write a file again and retry.`;
}

const MAX_REMEDY_FILES = 5;

/** How a dispatch latch's file is shown: an outside path is never printed. */
function shownLatchFile(filePath: string, cwd: string): string {
	const resolved = resolveGuardPath(filePath, cwd);
	return isOutsideProjectRoot(resolved, cwd)
		? "a file outside the project"
		: toDisplayPath(toProjectRelativePath(resolved, cwd));
}

/**
 * The blocked files of a stored record, as a refusal names them. #4733 r1 F6: a
 * file outside the project is counted, never printed: its spelling is not the
 * model's to see.
 */
function shownRecordFiles(files: readonly string[], cwd: string): string {
	const named = new Set<string>();
	const outsideKeys: Set<PathKey> = new Set();
	for (const file of files) {
		const resolved = resolveGuardPath(file, cwd);
		if (isOutsideProjectRoot(resolved, cwd))
			outsideKeys.add(guardPathKey(file, cwd));
		else named.add(toDisplayPath(toProjectRelativePath(resolved, cwd)));
	}
	const outside = outsideKeys.size;
	const listed = [...named].slice(0, MAX_REMEDY_FILES);
	const shownParts = listed.length > 0 ? [listed.join(", ")] : [];
	if (named.size > listed.length) {
		shownParts.push(`${named.size - listed.length} more`);
	}
	if (outside > 0) {
		shownParts.push(
			`${outside} file${outside === 1 ? "" : "s"} outside the project`,
		);
	}
	return shownParts.join(" and ");
}

/**
 * The action that clears a stored record this session cannot confirm: one
 * another session wrote, one older than the freshness window, or one no
 * writer of this version produces (#4725). `undefined` for a record that is
 * this session's own, fresh evidence, whose unknown states `RECHECK_REMEDY`
 * answers.
 *
 * Each sentence names an action `syncGitGuardRecord`,
 * `clearGitGuardTestFailure` or `retireSettledGitGuardRecord` honours for such
 * a record: a clean dispatch of a named file drops that file's sections, a
 * passing run retires its test failures, and a settled turn end retires a
 * record that makes no claim. A record whose blockers name no file has no
 * such action, and the text says what replaces it instead of inventing one:
 * its writer's next turn end, or, for another session's, the end of the
 * freshness window since that session wrote it (#4750).
 */
function unconfirmedRecordRemedy(
	stored: StoredValue | undefined,
	inspection: CacheInspection,
	/** #4921: the session attempting the commit. */
	me: string,
	cwd: string,
	/** The host's name for `lens_diagnostics`, when it has one. */
	diagnosticsTool?: string,
): string | undefined {
	if (stored === undefined) return undefined;
	const { fields } = stored;
	const record = isTurnEndFindingsCache(fields) ? fields : undefined;
	const testRemedy =
		record?.testFailures === true
			? "Run the failing tests again: a passing run clears them."
			: undefined;
	if (
		record &&
		inspection === "fresh" &&
		record.sessionId === me &&
		record.carriedBlockers === undefined
	) {
		// #5790 r3: text no file owns is not cleared by a write.
		const unattributed = unattributedRecordRemedy(record, cwd, diagnosticsTool);
		if (unattributed) {
			return [unattributed, testRemedy, "Then retry."]
				.flatMap((part) => (part ? [part] : []))
				.join(" ");
		}
		// #4733 r1 F5: a write re-checks this session's own files, and clears no
		// test failure, so a record that holds one names the passing run too.
		return testRemedy
			? `Write the affected files again so pi-lens re-checks them. ${testRemedy} Then retry.`
			: undefined;
	}
	// #4738: every owner's sections, each parsed against its own files.
	const parsed = record
		? recordPartitions(record).map((partition) =>
				blockingProvenance(
					partition.blockerContent,
					partition.blockingFiles,
					cwd,
				),
			)
		: [];
	const sections = parsed.flatMap((owned) => owned ?? []);
	const parts: string[] = [];
	if (sections.length > 0) {
		const shown = shownRecordFiles(
			sections.map((section) => section.file),
			cwd,
		);
		parts.push(
			`The record names blockers in ${shown} that pi-lens cannot confirm. Fix them and write each file again: a clean pi-lens check of a file clears its part of the record.`,
		);
	}
	if (makesNoClaim(fields)) {
		parts.push(
			"The record makes no blocker claim pi-lens can check, so no re-check of one file clears it; a turn that ends with no blocker clears it.",
		);
	} else if (!record) {
		parts.push(
			"The record holds blockers pi-lens cannot attribute to a file, so no re-check of one file clears them; this session's next turn-end findings replace it.",
		);
	} else if (parsed.some((owned) => owned === undefined)) {
		// #4750: a turn end carries another session's text no file owns until
		// that session replaces it or it expires (`carriedTurnEndBlockers`).
		parts.push(
			`The record holds blockers pi-lens cannot attribute to a file, so no re-check of one file clears them; the session that wrote them replaces them at its next turn end, and once ${DEFAULT_MAX_AGE_MS / 60_000} minutes pass without that session rewriting them, a turn end of any session drops them.`,
		);
	}
	if (testRemedy) parts.push(testRemedy);
	return parts.length > 0 ? `${parts.join(" ")} Then retry.` : undefined;
}

/**
 * #5790 r3: the steps that clear this session's own record when part of it is
 * text no file owns (a cascade, knip, trivy or secrets report), or
 * `undefined` when every part is a file's. `syncGitGuardRecord` refuses to
 * trim such a record, so no write clears it mid-turn; this session's next turn
 * end replaces its partition from fresh findings. A cascade neighbour's error
 * comes back at that turn end unless the neighbour was re-checked: a write of
 * it, or a confirmed clean `source=lsp` probe (`forgetCascadePendingNeighbor`).
 */
function unattributedRecordRemedy(
	findings: TurnEndFindingsCache,
	cwd: string,
	diagnosticsTool: string | undefined,
): string | undefined {
	const attributed = recordPartitions(findings).every(
		(partition) =>
			blockingProvenance(
				partition.blockerContent,
				partition.blockingFiles,
				cwd,
			) !== undefined,
	);
	if (attributed) return undefined;
	const probe = diagnosticsTool
		? `run ${diagnosticsTool} source=lsp on it`
		: "run the LSP diagnostics probe on it";
	return `The record holds blockers pi-lens cannot attribute to one file (a cascade, knip, trivy or secrets report), so no write of one file clears them now. Fix what they name, re-check each file (write it, or ${probe}), and end the turn: this session's next turn end replaces them.`;
}

export function unknown(
	cwd: string,
	reasonCategory: string,
	metadata = {},
	remedy = RECHECK_REMEDY,
): GuardDecision {
	logDecision(cwd, "unknown", reasonCategory, metadata);
	return {
		block: true,
		unknown: true,
		reason: `🔴 COMMIT BLOCKED (--lens-guard): blocker state is unknown (${reasonCategory}). ${remedy}`,
	};
}

/**
 * Reconcile the one persisted record after a per-file dispatch. This is called
 * on tool_result, never tool_call, and therefore does not add disk I/O to the
 * edit preflight path.
 */
/**
 * Retire one file's inline blocker on a confirmed-clean verdict, then bring the
 * commit gate back in line with the map (#1561 F2).
 *
 * Retiring the map entry alone is not enough: the gate also reads a PERSISTED
 * record. A retire that left it in place left the commit blocked and quoted
 * the retired blocker back as the reason. `syncGitGuardRecord` rewrites it
 * from the map; the gate's own view of the map is read at each ask (#5999),
 * so another file's live blocker still counts.
 *
 * Colocated with the gate rather than inlined at the wiring site so the claim
 * is testable without booting the extension.
 *
 * @returns true when the record was retired OR narrowed (at least one source
 * row left it; #4990 gap 1). Either way the caller records it — #1432 Gap 1 —
 * and the latch recompute below keeps a non-covered row gating the commit.
 */
export function retireInlineBlockerAndResyncGuard(args: {
	runtime: RuntimeCoordinator;
	cacheManager: CacheManager;
	cwd: string;
	filePath: string;
	writeIndex?: number;
	coveredSources: readonly string[];
	/** #6603: the check's rows: one may still state a held blocker's problem. */
	reported?: readonly Diagnostic[] | undefined;
	lensGuardEnabled: boolean;
}): boolean {
	// #4921: the retired record's section sits in its owner's partition, so
	// the resync speaks as that owner, whichever session ran the check.
	const owner = args.runtime.blockers.inlineBlockerOwner(args.filePath);
	const retired = args.runtime.blockers.retireInlineBlockerOnConfirmedClean(
		args.filePath,
		args.writeIndex,
		args.coveredSources,
		args.reported,
	);
	if (!retired) return false;
	resyncGitGuardAfterRetire({
		...args,
		owner,
		inCheckout: checkoutInScopeAt(args.cwd),
	});
	return true;
}

/**
 * The gate half of a retirement: the persisted record rewritten without
 * `filePath`'s section, speaking as the record's `owner`. Shared by every
 * retire that leaves the map (the confirmed clean above, and #5020's rows of
 * other files, whose cited file was fixed or deleted), so none of them can
 * retire a record and leave the persisted record quoting it. The gate's view
 * of the map needs nothing: it reads the store when it asks (#5999).
 */
export function resyncGitGuardAfterRetire(args: {
	runtime: RuntimeCoordinator;
	cacheManager: CacheManager;
	cwd: string;
	filePath: string;
	owner: string | undefined;
	lensGuardEnabled: boolean;
	analysisRootMode?: AnalysisRootMode;
	/** #5052 r2: the commit gate's checkout scope (see `syncGitGuardRecord`). */
	inCheckout?: ((filePath: string) => boolean) | undefined;
	/** See `syncGitGuardRecord`. */
	stagesNoMessage?: boolean;
}): void {
	if (args.lensGuardEnabled) {
		syncGitGuardRecord(
			args.runtime,
			args.cacheManager,
			args.cwd,
			args.filePath,
			args.analysisRootMode,
			undefined,
			args.owner,
			args.inCheckout,
			args.stagesNoMessage,
		);
	}
}

/**
 * `editedCleanVerdict` is true only when the dispatch of `editedFilePath`
 * reached a clean verdict over the whole file (#4733 r1 F2): every runner and
 * server answered, over all of it, and the observation holds no blocker. Only
 * such a write speaks for another session's section of that file. A run with
 * no verdict (failed, unanswered, in flight, edit-scoped) observes nothing
 * (AGENTS.md shape 10), and this session's map, which carries its own blockers
 * through such runs, holds nothing of another session's.
 *
 * #4921: `sessionId` is the writing turn's session (omitted: the
 * coordinator's). Its partition is built from its own inline-blocker records
 * only and carries its id; a concurrent in-process session's records are its
 * own partition's, written by its own writes.
 */
export function syncGitGuardRecord(
	runtime: RuntimeCoordinator,
	cacheManager: CacheManager,
	cwd: string,
	editedFilePath?: string,
	analysisRootMode: AnalysisRootMode = "session",
	editedCleanVerdict = false,
	sessionId?: string,
	/**
	 * #5048 (PR #5052 review): the commit gate's checkout scope. Its sync
	 * persists only the blockers in the committed tree, so another checkout's
	 * blocker is neither written into this cwd's cache nor judged by the
	 * commit. Omitted, every blocker of the session counts.
	 */
	inCheckout?: (filePath: string) => boolean,
	/**
	 * #6722: the caller tells these blockers itself, so this write updates the
	 * gate's state and queues no turn-end message. A message already waiting
	 * stays waiting; a blocker the caller left out is still owed by the
	 * open-blockers reminder.
	 */
	stagesNoMessage = false,
): void {
	if (!canWriteAnalysisRoot(analysisRootMode)) return;
	// #3248: a record the turn-end policy fully suppressed is not a blocker the
	// commit gate may persist — the agent was shown nothing for it. The entry
	// stays in the map so the next turn re-derives the verdict from current
	// bytes; it just stops speaking for the gate.
	const entries = (
		runtime.blockers?.getInlineBlockersSnapshot({ sessionId }) ?? []
	).filter(
		(entry) =>
			!entry.policySuppressed && (!inCheckout || inCheckout(entry.filePath)),
	);
	// #4725: the record is read whatever its age (`storedRecord`). Read through
	// the freshness window, a stale record latched `cache_stale` here on every
	// write, and no later session could clear it.
	const stored = storedRecord(cacheManager, cwd)?.fields;
	// A record that claims no blocker answers for nothing, whichever session
	// wrote it, so a write with no blocker of its own replaces it exactly as it
	// replaces a missing record (the clear branch below).
	if (entries.length === 0 && claimsNoBlocker(stored)) {
		settleGuardRecord(runtime, cacheManager, cwd, stored);
		logRecordRetired(cwd, "write", "no_blocker");
		return;
	}
	const existing = isTurnEndFindingsCache(stored) ? stored : undefined;
	const editedKey = editedFilePath
		? guardPathKey(editedFilePath, cwd)
		: undefined;
	const me = sessionId ?? runtime.telemetrySessionId;
	const blockerSections = existing?.blockerContent
		? blockingProvenance(
				existing.blockerContent,
				existing.blockingFiles ?? [],
				cwd,
			)
		: undefined;
	// #4738: every session's sections, each partition with its owner. A write
	// takes back only what it re-checked: this session's own section of the
	// edited file, another session's only with a whole-file clean verdict
	// (#4725, #4733 r1 F2), and another session's section whose file is gone
	// (the gate's `affected_files_resolved` rule). Every other section stays,
	// with its owner.
	const dropKey = new Set(editedKey ? [editedKey] : []);
	let droppedForeign = 0;
	let droppedOwn = 0;
	let goneForeign = 0;
	const trimmed: BlockerPartition[] = [];
	for (const partition of existing ? recordPartitions(existing) : []) {
		const own = partition.sessionId === me;
		const speaksForFile = !!editedKey && (own || editedCleanVerdict);
		const result = trimPartition(
			partition,
			cwd,
			speaksForFile ? dropKey : new Set(),
			(section) => {
				if (speaksForFile && section.key === editedKey) return true;
				if (own || !fileGone(section.file, cwd)) return false;
				goneForeign += 1;
				return true;
			},
		);
		if (own) droppedOwn += result.dropped;
		else droppedForeign += result.dropped;
		if (result.kept) trimmed.push(result.kept);
	}
	const foreign = !!existing && existing.sessionId !== me;
	// Another session's record, and this write took nothing back from it.
	if (
		foreign &&
		entries.length === 0 &&
		droppedForeign === 0 &&
		droppedOwn === 0
	) {
		// #5968: no latch. The gate reads the record itself, and judges each
		// section by its file, so a write of some other file says nothing.
		recordDegradationOnce({
			kind: "git-guard-non-owner-write",
			subject: me,
			reason:
				"a session's write left another session's commit-gate record untouched",
		});
		return;
	}
	if (!existing && entries.length === 0) {
		const detail = cacheManager.inspectCacheDetail(
			"turn-end-findings",
			cwd,
			undefined,
			RECORD_FAULT_CONSEQUENCE,
		);
		if (detail.inspection !== "missing") {
			// #5997: a clean write by a session with no blocker replaces a record
			// nothing can read, once. Any other write observes nothing about it,
			// and a record that may hold a blocker keeps refusing.
			if (editedCleanVerdict && holdsNoReadableRecord(detail)) {
				settleGuardRecord(runtime, cacheManager, cwd, stored);
				logRecordRetired(cwd, "write", "damaged");
				return;
			}
			markCacheUnknown(runtime, `cache_${detail.inspection}`, cwd);
			return;
		}
	}
	const fileSeqByPath: Record<string, number> = {};
	for (const [filePath, seq] of runtime.getFileSeqEntries?.() ?? []) {
		fileSeqByPath[pathKeyText(guardPathKey(filePath, cwd))] = seq;
	}
	const inlineFiles = entries.map((entry) =>
		resolveGuardPath(entry.filePath, cwd),
	);
	if (existing?.blockerContent && !blockerSections) {
		markCacheUnknown(runtime, "blocking_provenance_untrusted", cwd);
		return;
	}
	// This session's own new evidence replaces its own partition and leads the
	// record (#4733 r5 F21: the writer of new sections owns the record); a write
	// with none keeps the stored order, so the stored owner stays while its
	// sections survive (#4733 r1 F1). The partition holds file sections only, so
	// it bears no write stamp: only text no file owns expires by one (#4750).
	const partitions =
		entries.length > 0
			? [
					{
						sessionId: me,
						blockerContent: gateCountedRecords(entries)
							.map(
								(entry) => `${toDisplayPath(entry.filePath)}: ${entry.summary}`,
							)
							.join("\n"),
						blockingFiles: inlineFiles,
					},
					...trimmed.filter((partition) => partition.sessionId !== me),
				]
			: trimmed;
	const fields = blockerPartitionFields(partitions);
	const testFiles = existing?.testFailureFiles ?? [];
	let affectedFiles = [...(existing?.affectedFiles ?? []), ...inlineFiles];
	if (!entries.length && editedKey && existing) {
		const isStillTestFailure = testFiles.some(
			(file) => guardPathKey(file, cwd) === editedKey,
		);
		// Another session's section left for the edited file keeps it affected.
		// (A partition no file owns never reaches here: the provenance latch
		// above returns on it, and writers carry only owned sections.)
		const stillRecorded = partitions.some(
			(partition) =>
				!!blockingProvenance(
					partition.blockerContent,
					partition.blockingFiles,
					cwd,
				)?.some((section) => section.key === editedKey),
		);
		if (!isStillTestFailure && !stillRecorded) {
			affectedFiles = affectedFiles.filter(
				(file) => guardPathKey(file, cwd) !== editedKey,
			);
		}
	}
	const blockerContent = fields.blockerContent;
	const hasTestFailures = existing?.testFailures === true;
	const hasBlockers = partitions.length > 0 || hasTestFailures;
	const content = [
		blockerContent,
		hasTestFailures ? existing?.testFailureContent : undefined,
	]
		.filter((value): value is string => !!value)
		.join("\n\n");
	if (!hasBlockers && !content) {
		// #3282 acceptance 5: this branch is a COMPLETE recomputation of the
		// gate's state that happens to find nothing left to record, so it owns the
		// unknown reason exactly as `writeGitGuardRecord` does (`:800`). Without
		// this, a reason latched earlier in the session outlived the record it
		// described and refused every commit after it, with no re-run able to
		// clear it.
		settleGuardRecord(runtime, cacheManager, cwd, existing);
		if (droppedForeign > goneForeign)
			logRecordRetired(cwd, "write", "rechecked");
		else if (goneForeign > 0) logRecordRetired(cwd, "write", "file_gone");
		return;
	}
	if (goneForeign > 0) logSectionsDropped(cwd, "write", "file_gone");
	// #4725: what is left of another session's record is still that session's,
	// and so is its delivery state: this session re-checked one file, not the
	// rest. A record whose blocker sections are all gone keeps its owner for the
	// test failures it still holds. #4738: a record this session no longer
	// leads holds only sections already in it, so it keeps the stored delivery
	// state too, as the settled turn end's partition retire does.
	const owner = fields.owner ?? existing?.sessionId ?? me;
	settleGuardRecord(runtime, cacheManager, cwd, existing, {
		content: content || existing?.content || "",
		blockerContent,
		blockingFiles: fields.blockingFiles ?? [],
		carriedBlockers: fields.carriedBlockers,
		blockerWrittenAt: fields.blockerWrittenAt,
		hasBlockers,
		affectedFiles,
		sessionId: owner,
		projectSeqStart: runtime.turnStartProjectSeq,
		projectSeqEnd: runtime.projectSeq,
		fileSeqByPath,
		fileContentHashes: {},
		consumed: stagesNoMessage
			? !existing || existing.consumed === true
			: owner !== me && existing?.consumed === true,
		testFailures: existing?.testFailures,
		testFailureContent: existing?.testFailureContent,
		testFailureFiles: existing?.testFailureFiles,
	});
}

/** Add blocking test failures to the same turn-end record. */
export function mergeGitGuardTestFailure(
	cacheManager: CacheManager,
	cwd: string,
	runtime: RuntimeCoordinator,
	content: string,
	files: string[],
): void {
	const existing = cacheRecord(cacheManager, cwd);
	const fileSeqByPath: Record<string, number> = {};
	for (const [filePath, seq] of runtime.getFileSeqEntries?.() ?? []) {
		fileSeqByPath[pathKeyText(guardPathKey(filePath, cwd))] = seq;
	}
	const failedFiles = files.map((file) => resolveGuardPath(file, cwd));
	const blockerContent = existing?.blockerContent;
	// #4733 r1 F1: the stored sections stay, so their owner does.
	const sessionId = recordOwner(existing, runtime, !!blockerContent);
	const testFailureFiles = [
		...(existing?.testFailureFiles ?? []),
		...failedFiles,
	].filter(
		(file, index, all) =>
			all.findIndex(
				(candidate) => guardPathKey(candidate, cwd) === guardPathKey(file, cwd),
			) === index,
	);
	settleGuardRecord(runtime, cacheManager, cwd, existing, {
		content: [blockerContent, content].filter(Boolean).join("\n\n"),
		blockerContent,
		blockingFiles: existing?.blockingFiles ?? [],
		// #4738: other sessions' sections ride along with their owners.
		carriedBlockers: existing?.carriedBlockers,
		blockerWrittenAt: existing?.blockerWrittenAt,
		testFailureContent: content,
		testFailureFiles: testFailureFiles,
		hasBlockers: true,
		affectedFiles: [...(existing?.affectedFiles ?? []), ...failedFiles],
		sessionId,
		projectSeqStart: runtime.turnStartProjectSeq,
		projectSeqEnd: runtime.projectSeq,
		fileSeqByPath,
		fileContentHashes: {},
		consumed: false,
		testFailures: true,
	});
}

/**
 * #5905: the paragraphs of the record that this session's commit is refused
 * for, past its inline blockers (`inlineFiles`): a cascade's blocker in a file
 * that uses the edited one, a lane's report, a test failure. The blocker
 * reminder names them, so it reads the record by the gate's own rule: a record
 * whose files changed since names no blocker there either.
 */
export function recordedBlockerText(
	cacheManager: CacheManager,
	cwd: string,
	sessionId: string,
	inlineFiles: readonly string[],
): string[] {
	const stored = cacheRecord(cacheManager, cwd);
	const record = stored && standingFields(stored, cwd);
	if (
		record?.hasBlockers !== true ||
		cacheManager.inspectCacheDetail("turn-end-findings", cwd).inspection !==
			"fresh"
	)
		return [];
	const inline = new Set(inlineFiles.map((file) => guardPathKey(file, cwd)));
	const text = [
		recordPartitions(record).find((part) => part.sessionId === sessionId)
			?.blockerContent,
		record.sessionId === sessionId ? record.testFailureContent : undefined,
	]
		.flatMap((content) => content?.split("\n\n") ?? [])
		.map((paragraph) => {
			const lines = attributedLines(paragraph, cwd);
			return lines
				? lines
						.filter(({ key }) => !inline.has(key))
						.map(({ line }) => line)
						.join("\n")
				: paragraph;
		})
		.filter((paragraph) => paragraph.trim() !== "");
	if (text.length === 0) return [];
	const current = record.affectedFiles
		.map((file) => ({
			recorded: record.fileContentHashes[pathKeyText(guardPathKey(file, cwd))],
			now: currentFileFingerprint(resolveGuardPath(file, cwd)),
		}))
		.filter(({ now }) => now !== "missing");
	return current.length > 0 &&
		current.every(({ recorded, now }) => recorded === now)
		? text
		: [];
}

function goneTests(held: StoredRecord, cwd: string): string[] {
	return held.testFailures && Array.isArray(held.testFailureFiles)
		? held.testFailureFiles.filter((file) => fileGone(file, cwd))
		: [];
}

/**
 * `record` as the commit gate and the reminder read it: a held test file that
 * is gone from disk can never pass, so it holds nothing (#6797). Writes
 * nothing: only the turn end ends the hold, where it can say so.
 */
function standingFields<T extends StoredRecord>(held: T, cwd: string): T {
	const gone = goneTests(held, cwd);
	if (gone.length === 0) return held;
	const left = (held.testFailureFiles ?? []).filter(
		(file) => !gone.includes(file),
	);
	const still = left.length > 0;
	return {
		...held,
		testFailures: still,
		testFailureFiles: still ? left : undefined,
		// A batch's failure text names no file, so none of it can be kept once
		// one of its files is gone: the files still held are named instead.
		testFailureContent: still
			? `[Tests] Failing tests still hold the commit: ${namedFiles(left, cwd)}. Run them for the details.`
			: undefined,
		hasBlockers: !!held.blockerContent || still,
	};
}

/** The failed-test text a turn end's message carries for `record`. */
export function standingTestText(
	held: StoredRecord | undefined,
	cwd: string,
): string | undefined {
	return held && standingFields(held, cwd).testFailureContent;
}

/**
 * The turn end's release of the holds on gone test files, as a delivery hold:
 * the sentence for its message, and the write, which runs only once the message
 * keeps the sentence.
 */
export function releaseDeletedTestHolds(
	runtime: RuntimeCoordinator,
	cacheManager: CacheManager,
	cwd: string,
): DeliveryHold | undefined {
	const held = cacheRecord(cacheManager, cwd);
	const gone = held ? goneTests(held, cwd) : [];
	if (!held || gone.length === 0) return undefined;
	return {
		// The names come last: the cap cuts from the end, and a cut that leads the
		// message counts as told.
		part: `[Tests] A failing test file was deleted, so its commit hold ended. This is not a pass: ${namedFiles(gone, cwd)}.`,
		onDelivered: () => {
			// A file put back while the turn end composed keeps its hold.
			const ended = gone.filter((file) => fileGone(file, cwd));
			if (ended.length === 0) return;
			clearGitGuardTestFailure(
				cacheManager,
				cwd,
				runtime,
				ended,
				standingFields(held, cwd).testFailureContent,
			);
			logLatency({
				type: "phase",
				toolName: "git-guard",
				filePath: cwd,
				phase: "test_hold_released",
				durationMs: 0,
				result: "file_gone",
				metadata: { files: ended.length },
			});
		},
	};
}

function namedFiles(files: readonly string[], cwd: string): string {
	const shown = files
		.slice(0, MAX_REMEDY_FILES)
		.map((file) => shownBlockedFile(file, cwd));
	const more = files.length - shown.length;
	return `${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** A passing test run resolves only its own previous test failures. */
export function clearGitGuardTestFailure(
	cacheManager: CacheManager,
	cwd: string,
	runtime: RuntimeCoordinator,
	passedFiles: string[] = [],
	/** Replaces the batch text of the failures that stay. */
	heldText?: string,
): void {
	const existing = cacheRecord(cacheManager, cwd);
	if (!existing?.testFailures) return;
	const passedKeys = new Set(
		(passedFiles.length > 0
			? passedFiles
			: (existing.testFailureFiles ?? [])
		).map((file) => guardPathKey(file, cwd)),
	);
	const remainingFiles = (existing.testFailureFiles ?? []).filter(
		(file) => !passedKeys.has(guardPathKey(file, cwd)),
	);
	const blockerContent = existing.blockerContent ?? "";
	if (!blockerContent && remainingFiles.length === 0) {
		settleGuardRecord(runtime, cacheManager, cwd, existing);
		return;
	}
	// #4738: every owner's blocking files stay affected, not only the top
	// level's: a carried section's file dropped here left that owner's gate
	// judging its blocker with the file unchecked.
	const blockingKeys = new Set(
		[
			...(existing.blockingFiles ?? []),
			...(existing.carriedBlockers ?? []).flatMap(
				(partition) => partition.blockingFiles,
			),
		].map((file) => guardPathKey(file, cwd)),
	);
	const affectedFiles = existing.affectedFiles.filter(
		(file) =>
			blockingKeys.has(guardPathKey(file, cwd)) ||
			remainingFiles.some(
				(testFile) => guardPathKey(testFile, cwd) === guardPathKey(file, cwd),
			),
	);
	settleGuardRecord(runtime, cacheManager, cwd, existing, {
		...existing,
		content: blockerContent,
		rows: undefined,
		blockerContent,
		affectedFiles,
		testFailures: remainingFiles.length > 0,
		testFailureContent:
			remainingFiles.length > 0
				? (heldText ?? existing.testFailureContent)
				: undefined,
		testFailureFiles: remainingFiles.length > 0 ? remainingFiles : undefined,
		hasBlockers: !!blockerContent || remainingFiles.length > 0,
		// #4733 r1 F1: a passing run re-checks its tests, not the stored
		// sections, so they keep their owner.
		sessionId: recordOwner(existing, runtime, !!blockerContent),
		projectSeqStart: runtime.turnStartProjectSeq,
		projectSeqEnd: runtime.projectSeq,
		fileSeqByPath: Object.fromEntries(
			runtime
				.getFileSeqEntries()
				.map(([filePath, seq]) => [
					pathKeyText(guardPathKey(filePath, cwd)),
					seq,
				]),
		),
		fileContentHashes: {},
		// #4943: the content is now the owner's blocker text.
		deliverTo: undefined,
	});
}

/**
 * The first suppression verdict in the blocker map that no longer describes the
 * file it was computed against, if any (#3248 round 2, GG-3283-01).
 *
 * `policySuppressed` is a statement about BYTES: the turn-end policy read the
 * file's current content, re-derived the record's blockers through the
 * content-bound disposition anchors, and found every one of them suppressed. It
 * is therefore only true while those bytes are still there. Everything that
 * changes a file THROUGH pi-lens re-establishes the verdict on its own — a
 * dispatch replaces the record wholesale, and the turn-end freshness sweep
 * demotes a self-drifted record. Since #4990 the demoted channel runs the same
 * policy pass, so a demoted record CAN be stamped suppressed; what keeps that
 * from opening the gate is the content check below, because a demoted record's
 * bytes no longer match the `recordedHash` its verdict was computed against.
 * Bytes that move OUTSIDE dispatch (an external formatter, a `git checkout`, an
 * editor write) trigger neither, and the commit gate can be
 * reached with no turn end in between at all — so the gate, the one reader that
 * can let a verdict OPEN a commit, confirms it here instead of trusting the
 * latch memo.
 *
 * Unverifiable is not clean: a record whose dispatch could not fingerprint the
 * file (`inlineBlockerFileContent` absent, `clients/pipeline.ts:1632`) carries
 * nothing to confirm, so it fails CLOSED — the same rule
 * `retireInlineBlockerOnConfirmedClean` applies to unknown provenance.
 *
 * Cost: nothing at all unless a verdict is live (the common case), then one
 * read per suppressed record — on commit/push attempts, the path that already
 * fingerprints every affected file below. A size/mtime fast path was written
 * first and deleted: `fileFingerprint` decides the same question on its own, so
 * the tiers were unmutatable branches, not guards. `fileFingerprint` also
 * returns `"missing"`/`"unreadable:<code>"` rather than throwing, and neither
 * can equal a recorded hash, so an unreadable file is expired too.
 */
function firstExpiredSuppressionVerdict(
	runtime: RuntimeCoordinator,
	inScope: ((filePath: string) => boolean) | undefined,
): { filePath: string; tier: string } | undefined {
	for (const entry of runtime.blockers?.getInlineBlockersSnapshot() ?? []) {
		if (!entry.policySuppressed) continue;
		if (inScope && !inScope(entry.filePath)) continue;
		if (entry.recordedHash === undefined) {
			return { filePath: entry.filePath, tier: "no_baseline" };
		}
		if (fileFingerprint(entry.filePath) !== entry.recordedHash) {
			return { filePath: entry.filePath, tier: "content" };
		}
	}
	return undefined;
}

/**
 * #6541: whether every change since `seq` left its file missing from disk. A
 * step this session has no receipt of (a sibling process's) is not known to be a
 * delete.
 */
function onlyDeletesSince(runtime: RuntimeCoordinator, seq: number): boolean {
	const steps = runtime.getMutationsSince(seq);
	return (
		steps.length === runtime.projectSeq - seq &&
		steps.every(
			({ filePath }) => currentFileFingerprint(filePath) === "missing",
		)
	);
}

/** A blocked file as the refusal names it: by its full path outside the project. */
function shownBlockedFile(filePath: string, cwd: string): string {
	const resolved = resolveGuardPath(filePath, cwd);
	return isOutsideProjectRoot(resolved, cwd)
		? toDisplayPath(resolved)
		: shownLatchFile(filePath, cwd);
}

/** What the gate says about one record it refuses for once. */
function outsideChangeText(
	{ filePath, goneImport, fileGone, otherSession }: RefusedBlocker,
	cwd: string,
): string {
	const file = shownBlockedFile(filePath, cwd);
	const recorder = otherSession ? "another session" : "pi-lens";
	if (fileGone === undefined)
		return `${file} ${
			goneImport === undefined
				? "changed outside pi-lens"
				: `imports ${shownBlockedFile(goneImport, cwd)}, which was deleted`
		} after ${recorder} recorded a blocker in it, and pi-lens has not checked it since. To re-check it, write it again, then commit again.`;
	const disappeared = `${file} disappeared after ${recorder} recorded a blocker in it`;
	if (typeof fileGone === "string")
		return `${disappeared}, and git has not said whether it was moved. If it was, write the moved file again to check it, then commit again.`;
	const unchecked = fileGone.unchecked
		.slice(0, 3)
		.map((candidate) => shownBlockedFile(candidate, cwd))
		.join(", ");
	const more = fileGone.unchecked.length - 3;
	return `${disappeared}, and pi-lens has not checked these new files, one of which may be it: ${unchecked}${more > 0 ? ` and ${more} more` : ""}. To check one, write it again, then commit again.`;
}

/** A section's findings without its header, which spells the file's path. */
function sectionBody(file: string, [header = "", ...body]: string[]): string {
	const after = header.slice(header.indexOf(file) + file.length + 1).trim();
	return [after, ...body].filter(Boolean).join("\n");
}

/** The hash of `owner`'s stored section, or `undefined` when absent or unreadable. */
function storedSectionHash(
	stored: TurnEndFindingsCache,
	owner: string,
	filePath: string,
	cwd: string,
): string | undefined {
	const hash = sectionHashOf(
		stored,
		owner,
		pathKeyText(guardPathKey(filePath, cwd)),
	);
	return hash?.startsWith("unreadable:") ? undefined : hash;
}

/**
 * The stored record's blockers a process does not hold in its ledger. They
 * enter it under the session whose section names them, so one rule judges them
 * beside the live ones.
 *
 * #6746: those whose file is missing, whoever recorded them (a resume without a
 * hand-off), so the look that follows asks git about them as about any other.
 * Only while the record is about the present project state.
 *
 * #5968: with `otherThan`, the committing session, those of every other session
 * whose file is there. Their stored hash says whether the
 * file changed since. Text no file owns keeps its whole partition stored, and
 * the gate refuses on it (`session_mismatch`).
 */
export function adoptStoredBlockers(
	runtime: RuntimeCoordinator,
	cacheManager: CacheManager,
	cwd: string,
	otherThan?: string,
): void {
	const stored = cacheRecord(cacheManager, cwd);
	if (!stored) return;
	if (otherThan === undefined && stored.projectSeqEnd !== runtime.projectSeq)
		return;
	for (const { sessionId, blockerWrittenAt, ...partition } of recordPartitions(
		stored,
	)) {
		if (sessionId === otherThan) continue;
		const { sections, unowned } = splitBlockerSections(
			partition.blockerContent,
			partition.blockingFiles,
			cwd,
		);
		if (otherThan !== undefined && unowned) continue;
		for (const { file, lines } of sections) {
			const filePath = resolveGuardPath(file, cwd);
			const missing = currentFileFingerprint(filePath) === "missing";
			if (missing === (otherThan !== undefined)) continue;
			runtime.blockers.adoptStoredBlocker(
				{
					filePath,
					summary:
						otherThan !== undefined
							? sectionBody(file, lines)
							: `A blocker was recorded in ${shownBlockedFile(filePath, cwd)}`,
					// A file that could not be read then has no bytes to compare.
					recordedHash: storedSectionHash(stored, sessionId, filePath, cwd),
					...(otherThan !== undefined
						? { stored: true }
						: blockerWrittenAt !== undefined && {
								recordedAtMs: blockerWrittenAt,
							}),
				},
				sessionId,
			);
		}
	}
}

/**
 * #5968: whether the live record of the section's file answers for it. One the
 * gate counts refuses by itself. One the user's marks suppressed answers only
 * for bytes newer than the section's: about the same bytes, the section may
 * hold a finding nobody marked, and a new write of the file ends the refusal.
 */
function answeredByLiveRecord(
	{ file }: BlockerSection,
	owner: string,
	stored: TurnEndFindingsCache,
	runtime: RuntimeCoordinator,
	cwd: string,
): boolean {
	const filePath = resolveGuardPath(file, cwd);
	const live = runtime.blockers.inlineBlockerAt(filePath);
	if (!live?.policySuppressed) return live !== undefined;
	const hash = storedSectionHash(stored, owner, filePath, cwd);
	return hash !== undefined && hash !== live.recordedHash;
}

/**
 * #5968: whether the stored record holds a blocker of a session other than `me`
 * that the gate could not judge by its file: text no file owns, a failing test
 * run, or a section of the committed tree the ledger does not hold.
 */
function holdsUnjudgedOfOthers(
	stored: TurnEndFindingsCache,
	runtime: RuntimeCoordinator,
	me: string,
	cwd: string,
	inScope: ((file: string) => boolean) | undefined,
): boolean {
	if (
		stored.sessionId !== me &&
		(stored.testFailures || !stored.blockerContent)
	)
		return true;
	return recordPartitions(stored).some((partition) => {
		if (partition.sessionId === me) return false;
		const sections = blockingProvenance(
			partition.blockerContent,
			partition.blockingFiles,
			cwd,
		);
		return (
			!sections ||
			sections.some(
				(section) =>
					(!inScope || inScope(section.file)) &&
					!answeredByLiveRecord(
						section,
						partition.sessionId,
						stored,
						runtime,
						cwd,
					),
			)
		);
	});
}

/**
 * #5968: what the result of a commit the gate let run says of files it let go
 * unchecked, once per file. An allowed call has no other text the agent reads;
 * a refused one has no result to ask for.
 */
export function uncheckedCommitNotice(
	runtime: RuntimeCoordinator,
	cwd: string,
	invocation: { toolName: string; input: unknown },
): string | undefined {
	if (!isGitCommitOrPushAttempt(invocation.toolName, invocation.input)) return;
	const scope = resolveCommitScope(invocation.toolName, invocation.input, cwd);
	const files = runtime.blockers.takeUntoldReleases(
		scope && ((file) => scope.contains(resolveGuardPath(file, cwd))),
	);
	if (files.length === 0) return;
	const shown = files.slice(0, 3).map((file) => shownBlockedFile(file, cwd));
	const more = files.length - shown.length;
	return `⚠️ --lens-guard let this command run with ${files.length} file${files.length === 1 ? "" : "s"} not checked: ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}. A blocker was recorded there, then the file changed outside pi-lens. Write the file again to check it.`;
}

/**
 * The commit gate. The blockers of other sessions it takes from the stored
 * record are in the ledger for its own judgement only: no turn end, footer or
 * reminder shows them as that session's (#5968).
 */
export function evaluateGitGuard(
	...args: Parameters<typeof judgeCommit>
): GuardDecision {
	try {
		return judgeCommit(...args);
	} finally {
		args[0].blockers?.setStoredAside();
	}
}

function judgeCommit(
	runtime: RuntimeCoordinator,
	cacheManager: CacheManager,
	cwd: string,
	host: LensToolHost = "pi",
	/**
	 * #4921: the session attempting the commit (`ToolCallDeps.sessionId`);
	 * omitted, the coordinator's. A record only it owns is its own to judge.
	 */
	sessionId?: string,
	/**
	 * #4941: the command being gated. A commit/push in one repository is
	 * judged by that tree's blockers, whoever wrote them; omitted, or a form
	 * {@link resolveCommitScope} does not read, every blocker counts.
	 */
	invocation?: { toolName: string; input: unknown },
): GuardDecision {
	const me = sessionId ?? runtime.telemetrySessionId;
	const scope = invocation
		? resolveCommitScope(invocation.toolName, invocation.input, cwd)
		: undefined;
	const inScope = scope
		? (target: string) => scope.contains(resolveGuardPath(target, cwd))
		: undefined;
	// A record-failure latch names a project directory. One outside every
	// checkout (a workspace root above several repositories) cannot be placed
	// in a tree, so it counts for every commit (fail closed).
	const latchInScope = scope
		? (project: string) =>
				!resolveGitCheckout(resolveGuardPath(project, cwd)) ||
				scope.contains(resolveGuardPath(project, cwd))
		: undefined;
	// #2535 F3: a known tool with no mapping on this host resolves to
	// undefined — rephrase rather than naming a dead tool. `lens_diagnostics`
	// is pinned available on both hosts, so the fallback is defensive only.
	const diagnosticsTool = resolveLensToolName("lens_diagnostics", host);
	const inspectLine = diagnosticsTool
		? `Run ${diagnosticsTool} mode=all for full details, then commit again.`
		: "Inspect the full diagnostics, then commit again.";
	/** #5999 D1: files whose record this gate keeps for one refusal. */
	let outsideChanged: RefusedBlocker[] = [];
	// #3814: a collect-later runner's answer that settled since the last turn
	// end has not been drained yet, so the latch below cannot know it. Feeding it
	// into the blocker map first makes the latch the one verdict. A failure here
	// leaves the pre-#3814 answer (the turn-end drain still records it), counted
	// once rather than refusing every commit on a bug the agent cannot fix.
	try {
		const absorbed = absorbSettledRunnerBlockers(runtime, cwd);
		// The inline path refreshes the persisted record beside the latch at
		// `tool_result`; a recording at the gate has no turn end to do it, and a
		// session boundary reads the record, not the latch (r1 M3). #5048: both
		// resyncs persist only the committing session's records into this cwd's
		// cache, and only those in the committed checkout (#5052 review:
		// `inScope`). An answer absorbed for another session joins the map (and
		// the latch) for its owner, whose own write or turn end persists it.
		if (absorbed.recorded > 0) {
			syncGitGuardRecord(
				runtime,
				cacheManager,
				cwd,
				undefined,
				undefined,
				undefined,
				sessionId,
				inScope,
			);
		}
		// #4484 r2: a retire speaks for its file, as a clean write does, so the
		// persisted record drops that file's section.
		for (const filePath of absorbed.retiredFiles) {
			syncGitGuardRecord(
				runtime,
				cacheManager,
				cwd,
				filePath,
				undefined,
				undefined,
				sessionId,
				inScope,
			);
		}
		// #5020: a row naming a file that was deleted since the record was made
		// has nothing left to fix, and no dispatch will ever re-take it. The gate
		// is the read that matters, so it retires them before it judges. Only the
		// committing session's records: the resync below writes this cwd's
		// cache, which holds that session's records and no other's, so another
		// session's row is left to its own gate or turn end, which writes the
		// owner's cache (PR #5033 round 3 item 4).
		// #5932: a record whose own file changed on disk after its verdict read
		// it is no longer a live blocker, and nothing else would retire it while
		// the file's re-check cannot confirm clean. #5999 D1: the first gate to
		// find it changed refuses once instead, and asks for the re-check. Same
		// session, same resync.
		// #5968: whichever session recorded it, here or in the stored record.
		adoptStoredBlockers(runtime, cacheManager, cwd, me);
		const changed = runtime.blockers.retireInlineBlockersChangedOnDisk({
			sessionId,
			gate: { inScope },
		});
		outsideChanged = changed.refused;
		// One file's outside fix lets go of it for every session, so each stored
		// section of it goes: a fork holds its parent's blocker as its own.
		const recorded = cacheRecord(cacheManager, cwd);
		const letGo = recorded
			? recordPartitions(recorded).flatMap(
					({ sessionId: owner, blockerContent, blockingFiles }) =>
						splitBlockerSections(blockerContent, blockingFiles, cwd)
							.sections.map(({ file }) => resolveGuardPath(file, cwd))
							.filter((filePath) =>
								runtime.blockers.wasReleased(
									filePath,
									storedSectionHash(recorded, owner, filePath, cwd),
								),
							)
							.map((filePath) => ({ filePath, owner })),
				)
			: [];
		for (const retired of [
			...runtime.blockers.retireForeignRowsOfMissingFiles({ sessionId }),
			// Another session may have stored a newer verdict of the file since: only
			// a section about the retired verdict's own bytes goes with it.
			...changed.retired.filter(
				({ filePath, owner, recordedHash }) =>
					owner === me ||
					(recorded !== undefined &&
						recordedHash !== undefined &&
						owner !== undefined &&
						storedSectionHash(recorded, owner, filePath, cwd) === recordedHash),
			),
			...letGo,
			// #4483: a slow linter's answer may have come since the turn end wrote
			// the cache.
			...runtime.blockers.errorsOlderThanSession(sessionId),
		]) {
			resyncGitGuardAfterRetire({
				runtime,
				cacheManager,
				cwd,
				filePath: retired.filePath,
				owner: retired.owner,
				lensGuardEnabled: true,
				// Another session's retire only takes its section out: writing that
				// session's live records here would put them in this cwd's cache.
				inCheckout: retired.owner === me ? inScope : () => false,
			});
		}
	} catch (failure) {
		incrementDegradationCount({
			kind: "deferred-blocker-gate-error",
			subject: "commit_gate",
			reason: failure instanceof Error ? failure.message : String(failure),
		});
	}
	if (outsideChanged.length > 0) {
		logDecision(cwd, "blocked", "outside_change", {
			files: outsideChanged.length,
		});
		const shown = outsideChanged
			.slice(0, 3)
			.map((refused) => outsideChangeText(refused, cwd))
			.join(" ");
		const more = outsideChanged.length - 3;
		const rest =
			more > 0
				? ` The same holds for ${more} more file${more === 1 ? "" : "s"} with a recorded blocker.`
				: "";
		// Only a write re-arms the record from what it finds: the LSP probe
		// reaches the store on a confirmed clean alone (#6200 F2).
		return {
			block: true,
			reason: `🔴 COMMIT BLOCKED (--lens-guard): ${shown}${rest} A commit without a re-check is not refused for this again.`,
		};
	}
	const held = runtime.gitGuardStatus(inScope);
	if (held.hasBlockers) {
		logDecision(cwd, "blocked", "runtime_blockers", {
			projectSeq: runtime.projectSeq,
			// #4941: whether the refusal is this tree's blockers or, for a command
			// the scope does not read, every blocker the process holds.
			scoped: scope !== undefined,
		});
		// #5968: nothing this session can list shows another session's blocker, so
		// the refusal names its file and what ends it.
		const others = runtime.blockers
			.getInlineBlockersSnapshot()
			.flatMap(({ filePath, policySuppressed }) =>
				policySuppressed ||
				(inScope && !inScope(filePath)) ||
				runtime.blockers.inlineBlockerOwner(filePath) === me
					? []
					: [filePath],
			);
		const detail = held.summary ? `\n${held.summary}` : "";
		const next =
			others.length > 0
				? `Another session recorded a blocker in ${shownRecordFiles(others, cwd)}. Fix it and write each file again: a clean pi-lens check of a file ends it. Then commit again.`
				: inspectLine;
		return {
			block: true,
			reason: `🔴 COMMIT BLOCKED (--lens-guard): unresolved blockers must be fixed before commit/push.${detail}\n${next}`,
		};
	}
	// #3248 round 2 (GG-3283-01): the latch above is a MEMO of the last policy
	// pass, and a pass can only speak for the bytes it read. A verdict whose file
	// has moved since is no answer at all, so it must not be the reason this
	// commit is allowed.
	const expired = firstExpiredSuppressionVerdict(runtime, inScope);
	if (expired) {
		return unknown(cwd, "inline_policy_stale", {
			file: expired.filePath,
			tier: expired.tier,
		});
	}
	const detail = cacheManager.inspectCacheDetail(
		"turn-end-findings",
		cwd,
		undefined,
		RECORD_FAULT_CONSEQUENCE,
	);
	const { inspection } = detail;
	// #4725: the record is read whatever its age, so the refusal can name what
	// clears it and a no-blocker claim never refuses for being old.
	const read =
		inspection === "missing" ? undefined : storedRecord(cacheManager, cwd);
	const stored = read && {
		fields: read.fields && standingFields(read.fields, cwd),
	};
	// A record `readCache` returns nothing for is damaged: the stored-record
	// remedies below describe sections it does not hold (#5997).
	const damaged = inspection !== "missing" && stored === undefined;
	const recordRemedy = () =>
		damaged
			? damagedRecordRemedy(detail, cwd)
			: (unconfirmedRecordRemedy(
					stored,
					inspection,
					me,
					cwd,
					diagnosticsTool,
				) ?? RECHECK_REMEDY);
	// #4941: a reason latched about another tree's stored record is not this
	// commit's; any form scoping does not read still refuses on every reason.
	const latched = runtime.gitGuardCacheUnknownFor(latchInScope);
	if (latched) return unknown(cwd, latched, {}, recordRemedy());
	// #4733 r2 F12: a dispatch that never answered refuses until that file's own
	// dispatch returns, whatever happened to the record since. #4733 r3 F16: a
	// latch whose file is gone has no dispatch left to answer it, so it is
	// skipped, as a record's deleted affected file is (`liveFiles`); it is kept,
	// so bytes back at that path are gated again.
	const unanswered = runtime.gitGuardUnansweredDispatches.find(
		(entry) =>
			(!inScope || inScope(entry.filePath)) && !fileGone(entry.filePath, cwd),
	);
	if (unanswered) {
		const shown = shownLatchFile(unanswered.filePath, cwd);
		return unknown(
			cwd,
			unanswered.reason,
			// #4733 r3 F18: one row per file, told apart.
			{ file: shown },
			`pi-lens could not check ${shown}. Write it again so pi-lens re-checks it, then retry.`,
		);
	}

	if (inspection === "missing") {
		logDecision(cwd, "allowed", "no_record");
		return { block: false };
	}
	// A record that claims no blocker answers for nothing, whatever its age and
	// whichever session wrote it (the fresh path allowed it before any session
	// check, and age adds no evidence to a claim of none).
	if (claimsNoBlocker(stored?.fields)) {
		logDecision(cwd, "allowed", "advisory_only", { inspection });
		return { block: false };
	}
	if (inspection !== "fresh") {
		return unknown(cwd, `cache_${inspection}`, {}, recordRemedy());
	}
	const fields = stored?.fields;
	if (!isTurnEndFindingsCache(fields)) {
		return unknown(cwd, "cache_malformed", {}, recordRemedy());
	}
	const record = fields;
	// Only a contradiction is left here (`hasBlockers: false` beside test
	// failures or blocker text); no writer produces one, so it is not admitted.
	if (!record.hasBlockers) return unknown(cwd, "cache_malformed");
	if (record.affectedFilesTruncated) {
		return unknown(cwd, "affected_files_truncated");
	}
	// #5968: another session's file sections were judged above, by their files.
	// What no file answers for keeps the commit.
	if (holdsUnjudgedOfOthers(record, runtime, me, cwd, inScope)) {
		return unknown(cwd, "session_mismatch", {}, recordRemedy());
	}
	if (
		record.sessionId !== me &&
		!record.carriedBlockers?.some(({ sessionId: owner }) => owner === me)
	) {
		logDecision(cwd, "allowed", "other_sessions_judged");
		return { block: false };
	}
	// #6541: asked before the sequence, which the delete itself moves: a refusal
	// for it told the agent to write a deleted file again. Only a delete is let
	// past the sequence: after a rename the blocked bytes are at a path the
	// record does not name.
	const { affectedFiles, projectSeqEnd } = record;
	if (
		affectedFiles.length > 0 &&
		onlyDeletesSince(runtime, projectSeqEnd) &&
		affectedFiles.every((file) => fileGone(file, cwd))
	) {
		logDecision(cwd, "allowed", "affected_files_resolved", {
			projectSeq: projectSeqEnd,
		});
		return { block: false };
	}
	if (record.projectSeqEnd !== runtime.projectSeq) {
		// #5790 review F1: these record checks name the record's own steps too.
		return unknown(
			cwd,
			"project_sequence_mismatch",
			{
				recordedProjectSeq: record.projectSeqEnd,
				currentProjectSeq: runtime.projectSeq,
			},
			recordRemedy(),
		);
	}
	const liveFiles: string[] = [];
	for (const file of record.affectedFiles) {
		const resolved = resolveGuardPath(file, cwd);
		const key = guardPathKey(resolved, cwd);
		const recordedSeq = record.fileSeqByPath[pathKeyText(key)];
		if (
			recordedSeq === undefined ||
			recordedSeq !== (runtime.getFileSeq?.(resolved) ?? 0)
		) {
			return unknown(
				cwd,
				"file_sequence_mismatch",
				{ file: resolved },
				recordRemedy(),
			);
		}
		try {
			if (
				!isPathIgnoredByProject(resolved, runtime.projectRoot || cwd, false)
			) {
				const currentHash = currentFileFingerprint(resolved);
				if (currentHash !== "missing") {
					liveFiles.push(resolved);
					const expectedHash = record.fileContentHashes[pathKeyText(key)];
					if (
						!expectedHash ||
						expectedHash.startsWith("unreadable:") ||
						currentHash.startsWith("unreadable:") ||
						expectedHash !== currentHash
					) {
						return unknown(
							cwd,
							"file_content_changed",
							{ file: resolved },
							recordRemedy(),
						);
					}
				}
			}
		} catch {
			return unknown(cwd, "file_unreadable", { file: resolved });
		}
	}
	if (record.affectedFiles.length === 0) {
		return unknown(cwd, "blocker_without_affected_file");
	}
	// A deleted/ignored affected file has been resolved; no stale blocker is
	// allowed to survive solely because its old path remains in the record.
	if (liveFiles.length === 0) {
		logDecision(cwd, "allowed", "affected_files_resolved", {
			projectSeq: record.projectSeqEnd,
		});
		return { block: false };
	}
	logDecision(cwd, "blocked", "cache_blockers", {
		projectSeq: record.projectSeqEnd,
		affectedFileCount: record.affectedFiles.length,
	});
	// #5790 r3: "commit again" after a fix does not clear text no file owns.
	const unattributed = unattributedRecordRemedy(record, cwd, diagnosticsTool);
	return {
		block: true,
		reason: `🔴 COMMIT BLOCKED (--lens-guard): unresolved blockers must be fixed before commit/push.\n${unattributed ?? inspectLine}`,
	};
}
