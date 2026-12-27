/**
 * One argv, one parser, and the repository attribute reader for `git check-attr`.
 *
 * Two callers use the parser: the staged-delta gate's content-filter read
 * (`clients/staged-delta.ts`) and the generated-file classifier
 * (`clients/generated-artifacts.ts`). The generated classification uses the
 * smaller reader below: per file, read only the ancestor `.gitattributes` files
 * and common `info/attributes`; prefilter on the attribute text; ask git only
 * when it may apply; keep the answer by path and attribute-file stamps.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { BoundedLruCache, BoundedSet } from "./bounded-cache.js";
import { readBoundedFile } from "./bounded-file-read.js";
import { type ContentStamp, stampContentBytes } from "./content-stamp.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { classifyRunOutcome } from "./dispatch/runners/utils/spawn-outcome.js";
import { logLatency } from "./latency-logger.js";
import { isUnderDir, isWindowsPath, realpathOrResolve } from "./path-utils.js";
import { resolveGitCheckout } from "./review-graph/git-identity.js";
import { safeSpawn } from "./safe-spawn.js";

export interface CheckAttrRow {
	path: string;
	attribute: string;
	value: string;
}

/** argv for git's NUL-separated attribute query over stdin pathnames. */
export function checkAttrZArgs(attribute: string): string[] {
	return ["check-attr", "-z", "--stdin", attribute];
}

/**
 * Parse `git check-attr -z --stdin` output into its path/attribute/value
 * triples. A trailing empty field is ignored; a partial trailing pair is not
 * a row.
 */
export function parseCheckAttrZ(stdout: string): CheckAttrRow[] {
	const fields = stdout.split("\0");
	const rows: CheckAttrRow[] = [];
	for (let at = 0; at + 2 < fields.length; at += 3) {
		const path = fields[at];
		const attribute = fields[at + 1];
		const value = fields[at + 2];
		if (path === undefined || attribute === undefined || value === undefined)
			break;
		rows.push({ path, attribute, value });
	}
	return rows;
}

const GIT_ATTRIBUTE_TIMEOUT_MS = 5000;
const GIT_ATTRIBUTE_PATHS_PER_CALL = 4096;
const GIT_ATTRIBUTE_FILE_MAX_BYTES = 1024 * 1024;
const GIT_ATTRIBUTE_TEXT_CACHE_FILES = 512;
const GIT_ATTRIBUTE_ANSWER_CACHE_PATHS = 8192;
const GIT_ATTRIBUTE_RETRY_CACHE_REPOS = 64;
const GIT_ATTRIBUTE_RETRY_BASE_MS = 1000;
const GIT_ATTRIBUTE_RETRY_MAX_MS = 30_000;
const GIT_ATTRIBUTE_NAME = "linguist-generated";

interface GitAttributeFileState {
	key: string;
	stamp: string;
	contentStamp?: ContentStamp;
	text: string | undefined;
	unreadable: boolean;
}

interface GitAttributeRetryState {
	failures: number;
	retryAt: number;
}

export interface PendingGitAttributeProbe {
	readonly kind: "pending-git-attribute";
	readonly filePath: string;
	readonly top: string;
	readonly queryPath: string;
	readonly answerKey: string;
}

export type GitAttributeProbe =
	| { readonly kind: "resolved"; readonly value?: string }
	| { readonly kind: "pending"; readonly token: PendingGitAttributeProbe };

const gitAttributeFiles = new BoundedLruCache<string, GitAttributeFileState>(
	GIT_ATTRIBUTE_TEXT_CACHE_FILES,
);
const gitAttributeAnswers = new BoundedLruCache<string, string>(
	GIT_ATTRIBUTE_ANSWER_CACHE_PATHS,
);
const gitAttributeRetries = new BoundedLruCache<string, GitAttributeRetryState>(
	GIT_ATTRIBUTE_RETRY_CACHE_REPOS,
);
const gitAttributeNoRepoRecorded = new BoundedSet<string>(4);

function recordGitAttributeUnavailable(reason: string): void {
	recordDegradationOnce({
		kind: "git-attributes-unavailable",
		subject: "git check-attr",
		reason,
	});
}

function recordNoRepositoryForAttributes(reason: string): void {
	if (gitAttributeNoRepoRecorded.has(reason)) return;
	gitAttributeNoRepoRecorded.add(reason);
	logLatency({
		type: "phase",
		phase: "git_attributes_unavailable",
		filePath: "",
		durationMs: 0,
		metadata: { reason },
	});
}

function statSnapshot(filePath: string): { key: string; mtimeMs?: number } {
	try {
		const st = fs.statSync(filePath);
		return {
			key: `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`,
			mtimeMs: st.mtimeMs,
		};
	} catch (error) {
		// none: an absent or unreadable path is part of the state fingerprint; a later appearance or permission change moves it
		const code = (error as NodeJS.ErrnoException).code ?? "unknown";
		return { key: `err:${code}` };
	}
}

function readGitAttributeFile(filePath: string): GitAttributeFileState {
	const stat = statSnapshot(filePath);
	const statKey = stat.key;
	const cached = gitAttributeFiles.get(filePath);
	if (cached && cached.key === statKey) return cached;
	if (statKey.startsWith("err:")) {
		const missing = statKey === "err:ENOENT" || statKey === "err:ENOTDIR";
		const fileState: GitAttributeFileState = {
			key: statKey,
			stamp: statKey,
			text: undefined,
			unreadable: !missing,
		};
		gitAttributeFiles.set(filePath, fileState);
		return fileState;
	}
	const read = readBoundedFile(filePath, {
		maxBytes: GIT_ATTRIBUTE_FILE_MAX_BYTES,
		ownRecord: true,
	});
	if (read.kind !== "ok") {
		const fileState: GitAttributeFileState = {
			key: statKey,
			stamp: statKey,
			text: undefined,
			unreadable: read.kind !== "missing",
		};
		gitAttributeFiles.set(filePath, fileState);
		return fileState;
	}
	const contentStamp = stampContentBytes(read.bytes, stat.mtimeMs ?? 0);
	const fileState: GitAttributeFileState = {
		key: statKey,
		stamp: `${statKey}:${contentStamp.size}:${contentStamp.sha256 ?? ""}`,
		contentStamp,
		text: read.text,
		unreadable: false,
	};
	gitAttributeFiles.set(filePath, fileState);
	return fileState;
}

function gitPathFromAbsolute(top: string, absFile: string): string | undefined {
	if (!isUnderDir(absFile, top) || absFile === top) return undefined;
	return path.relative(top, absFile).split(path.sep).join("/");
}

/** `.gitattributes` files that can apply to `absFile`, root first. */
function applicableAttributePaths(
	top: string,
	commonDir: string,
	absFile: string,
): string[] | undefined {
	const paths = [path.join(top, ".gitattributes")];
	const dir = path.dirname(absFile);
	if (!isUnderDir(dir, top)) return undefined;
	if (dir !== top) {
		let current = top;
		for (const segment of path.relative(top, dir).split(path.sep)) {
			if (!segment) continue;
			current = path.join(current, segment);
			paths.push(path.join(current, ".gitattributes"));
		}
	}
	paths.push(path.join(commonDir, "info", "attributes"));
	return paths;
}

function gitCheckoutForAttributes(
	absFile: string,
): { top: string; commonDir: string } | null {
	// `resolveGitCheckout` owns the `.git` marker walk and never memoizes its
	// answer, so a later `git init` is seen. A marker without a git config (the
	// HEAD-only fixture markers) is not a repository `git` can answer for.
	const checkout = resolveGitCheckout(path.dirname(absFile));
	if (
		checkout === null ||
		!fs.existsSync(path.join(checkout.commonDir, "config"))
	)
		return null;
	return { top: checkout.root, commonDir: checkout.commonDir };
}

function retryPauseActive(top: string): boolean {
	const retry = gitAttributeRetries.get(top);
	return retry !== undefined && Date.now() < retry.retryAt;
}

function noteGitAttributeFailure(top: string): void {
	const prior = gitAttributeRetries.get(top);
	const failures = (prior?.failures ?? 0) + 1;
	const delay = Math.min(
		GIT_ATTRIBUTE_RETRY_BASE_MS * 2 ** Math.min(failures - 1, 5),
		GIT_ATTRIBUTE_RETRY_MAX_MS,
	);
	gitAttributeRetries.set(top, {
		failures,
		retryAt: Date.now() + delay,
	});
}

function runGitAttributeRead(
	args: readonly string[],
	cwd: string,
	input?: string,
): string | undefined {
	const result = safeSpawn("git", [...args], {
		cwd,
		timeout: GIT_ATTRIBUTE_TIMEOUT_MS,
		resourceLabel: "generated-attributes",
		env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
		...(input === undefined ? {} : { input }),
	});
	if (!result) {
		recordGitAttributeUnavailable("git check-attr returned no process result");
		return undefined;
	}
	const outcome = classifyRunOutcome({ result, output: result.stdout });
	if (outcome.kind === "ran") return result.stdout;
	const detail =
		outcome.firstOutputLine ||
		outcome.signal ||
		`exit ${String(outcome.status)}`;
	recordGitAttributeUnavailable(`git check-attr failed (${detail})`);
	return undefined;
}

/**
 * Ask whether the repository marks this file `linguist-generated`. The
 * prefilter reads only the attribute files that can apply to it and never
 * starts git when none names the attribute. A pending token asks git later.
 */
export function probeGitAttribute(filePath: string): GitAttributeProbe {
	if (
		(isWindowsPath(filePath) && process.platform !== "win32") ||
		(!path.isAbsolute(filePath) && !fs.existsSync(filePath))
	) {
		return { kind: "resolved" };
	}
	const absFile = realpathOrResolve(path.resolve(filePath));
	const checkout = gitCheckoutForAttributes(absFile);
	if (checkout === null) {
		recordNoRepositoryForAttributes("no git repository contains the path");
		return { kind: "resolved" };
	}
	const attributePaths = applicableAttributePaths(
		checkout.top,
		checkout.commonDir,
		absFile,
	);
	const queryPath = gitPathFromAbsolute(checkout.top, absFile);
	if (attributePaths === undefined || queryPath === undefined) {
		return { kind: "resolved" };
	}
	const attributeReads = attributePaths.map((attributePath) => ({
		path: attributePath,
		fileState: readGitAttributeFile(attributePath),
	}));
	const mayNameAttribute = attributeReads.some(
		({ fileState }) =>
			fileState.unreadable ||
			fileState.text?.includes(GIT_ATTRIBUTE_NAME) === true,
	);
	if (!mayNameAttribute) return { kind: "resolved" };
	const stamps = attributeReads
		.map(({ path: file, fileState }) => `${file}:${fileState.stamp}`)
		.join("|");
	const answerKey = `${checkout.top}\0${queryPath}\0${stamps}`;
	return {
		kind: "pending",
		token: {
			kind: "pending-git-attribute",
			filePath,
			top: checkout.top,
			queryPath,
			answerKey,
		},
	};
}

/** Resolve pending per-file git attribute probes in one `--stdin` call per repository. */
export function resolvePendingGitAttributes(
	tokens: readonly PendingGitAttributeProbe[],
): void {
	const groups = new Map<string, Map<string, PendingGitAttributeProbe[]>>();
	for (const token of tokens) {
		if (gitAttributeAnswers.get(token.answerKey) !== undefined) continue;
		let repo = groups.get(token.top);
		if (!repo) {
			repo = new Map();
			groups.set(token.top, repo);
		}
		const bucket = repo.get(token.queryPath);
		if (bucket) bucket.push(token);
		else repo.set(token.queryPath, [token]);
	}
	for (const [top, byPath] of groups) {
		if (retryPauseActive(top)) continue;
		const paths = [...byPath.keys()];
		const attrArgs = [
			"-c",
			"core.attributesFile=",
			...checkAttrZArgs(GIT_ATTRIBUTE_NAME),
		];
		let failed = false;
		for (let at = 0; at < paths.length; at += GIT_ATTRIBUTE_PATHS_PER_CALL) {
			const batch = paths.slice(at, at + GIT_ATTRIBUTE_PATHS_PER_CALL);
			const output = runGitAttributeRead(
				attrArgs,
				top,
				`${batch.join("\0")}\0`,
			);
			if (output === undefined) {
				noteGitAttributeFailure(top);
				failed = true;
				break;
			}
			const values = new Map<string, string>();
			for (const row of parseCheckAttrZ(output)) {
				if (row.attribute === GIT_ATTRIBUTE_NAME)
					values.set(row.path, row.value);
			}
			if (batch.some((queryPath) => !values.has(queryPath))) {
				recordGitAttributeUnavailable(
					"git check-attr returned no row for a queried path",
				);
				noteGitAttributeFailure(top);
				failed = true;
				break;
			}
			for (const queryPath of batch) {
				const value = values.get(queryPath);
				if (value === undefined) continue;
				for (const token of byPath.get(queryPath) ?? []) {
					gitAttributeAnswers.set(token.answerKey, value);
				}
			}
		}
		if (!failed) gitAttributeRetries.delete(top);
	}
}

/** The cached git answer for a pending probe, or undefined when git failed. */
export function attributeForPendingProbe(
	probe: PendingGitAttributeProbe,
): string | undefined {
	return gitAttributeAnswers.get(probe.answerKey);
}

/** Drop the reader's bounded memos for tests. */
export function resetGitAttributeReaderCaches(): void {
	gitAttributeFiles.clear();
	gitAttributeAnswers.clear();
	gitAttributeRetries.clear();
	gitAttributeNoRepoRecorded.clear();
}
