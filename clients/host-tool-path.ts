/**
 * The one resolver of a path a pi file tool is given: the file the running
 * host opens (#1655, #6579). It follows the host's version, so it lives apart
 * from `path-utils.ts`, which every module imports and which `host-version.ts`
 * itself needs. The version-free text rules stay there (`normalizeHostToolPath`).
 */
import { existsSync, lstatSync } from "node:fs";
import * as path from "node:path";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { checkHostVersionFloor, isHostAtLeast } from "./host-version.js";
import type { MutationKind } from "./mutating-tool.js";
import { HOST_UNICODE_SPACES, normalizeHostToolPath } from "./path-utils.js";

/**
 * Narrow no-break space, U+202F. macOS writes it before AM/PM in screenshot
 * file names; users type an ordinary space.
 */
const NARROW_NO_BREAK_SPACE = "\u202F";
/** Right single quotation mark, U+2019. macOS writes it; users type U+0027. */
const RIGHT_SINGLE_QUOTE = "\u2019";

/** pi 1.11.0 (pi #12758) stopped rewriting the path a file tool is given. */
const PI_AS_WRITTEN_VERSION = "1.11.0";

/**
 * Whether the running host rewrites a tool path (drops a leading `@`, folds
 * unicode spaces) before it opens it: only a pi known to be below 1.11.0. A
 * host whose version cannot be read, and a process with no pi host (MCP, CLI:
 * `declareNoPiHost`), keep the path as written, so pi-lens never turns the
 * file a caller named into another one (#6579).
 */
function hostRewritesToolPaths(): boolean {
	return (
		!isHostAtLeast(PI_AS_WRITTEN_VERSION) &&
		checkHostVersionFloor().unreadable === undefined
	);
}

/**
 * Mirror pi's `resolveToCwd`
 * (`@earendil-works/pi-coding-agent/dist/core/tools/path-utils.js:42-44`,
 * source `src/core/tools/path-utils.ts:~44-46`) \u2014 the BASE resolution every
 * read/edit/write path goes through before the variant ladder below ever
 * runs.
 *
 * Two details are pi's, not ours, and both matter:
 *   - before pi 1.11.0 the input is normalized with `normalizeUnicodeSpaces` +
 *     `stripAtPrefix`, from 1.11.0 with neither (`hostRewritesToolPaths`); the
 *     BASE DIR is normalized with neither on any version.
 *   - an already-absolute input is re-resolved on its own, ignoring the cwd.
 */
export function resolveHostToolPath(input: string, baseDir: string): string {
	const rewrites = hostRewritesToolPaths();
	const normalized = normalizeHostToolPath(input, {
		normalizeUnicodeSpaces: rewrites,
		stripAtPrefix: rewrites,
	});
	const normalizedBaseDir = normalizeHostToolPath(baseDir);
	return path.isAbsolute(normalized)
		? path.resolve(normalized)
		: path.resolve(normalizedBaseDir, normalized);
}

export interface HostPathVariantResolution {
	/** The path to use: the first variant that exists, else the naive resolve. */
	path: string;
	/** Set when a VARIANT matched — `path` differs from the naive resolve. */
	variant?:
		| "narrow-nbsp"
		| "nfd"
		| "curly-quote"
		| "nfd-curly-quote"
		| "plain-space"
		| undefined;
	/**
	 * The naive resolve did not exist and no variant did either. Distinct from
	 * "the naive resolve existed": callers that expect the file to be there use
	 * this to record a `path-variant-unresolved` degradation instead of
	 * returning silently (defect shape 10 — an empty result must say WHY).
	 */
	unresolved: boolean;
	/**
	 * Variant labels actually probed. Empty when the base resolve existed — and
	 * ALSO empty when every candidate collapsed onto the base path (a plain
	 * ASCII name with no quote and no AM/PM). Callers must therefore gate a
	 * degradation on `unresolved`, never on this being non-empty: the
	 * all-candidates-identical miss is a real miss, and gating it away is how
	 * the base-normalization cases went silent (#1655 review F1).
	 */
	triedVariants: string[];
}

type PathCandidate = {
	variant?: HostPathVariantResolution["variant"];
	candidate: string;
};

/** The four macOS spellings pi tries after `filePath`, in pi's order. */
function macOsVariants(filePath: string): PathCandidate[] {
	const nfd = filePath.normalize("NFD");
	return [
		{
			variant: "narrow-nbsp",
			candidate: filePath.replace(
				/ (AM|PM)\./gi,
				`${NARROW_NO_BREAK_SPACE}$1.`,
			),
		},
		{ variant: "nfd", candidate: nfd },
		{
			variant: "curly-quote",
			candidate: filePath.replaceAll("'", RIGHT_SINGLE_QUOTE),
		},
		{
			variant: "nfd-curly-quote",
			candidate: nfd.replaceAll("'", RIGHT_SINGLE_QUOTE),
		},
	];
}

/** The first of `resolvedPath` and `candidates` that `present` accepts. */
function firstPresent(
	resolvedPath: string,
	candidates: PathCandidate[],
	present: (candidate: string) => boolean,
): HostPathVariantResolution {
	if (present(resolvedPath)) {
		return { path: resolvedPath, unresolved: false, triedVariants: [] };
	}
	const triedVariants: string[] = [];
	const seen = new Set([resolvedPath]);
	for (const { variant, candidate } of candidates) {
		// pi skips a candidate it already tried, so pi-lens does too, or a no-op
		// "variant" would be reported as a match.
		if (seen.has(candidate)) continue;
		seen.add(candidate);
		if (variant) triedVariants.push(variant);
		if (present(candidate)) {
			return { path: candidate, variant, unresolved: false, triedVariants };
		}
	}
	return { path: resolvedPath, unresolved: true, triedVariants };
}

/**
 * Mirror pi's read-path fallback ladder (#1655 item 5).
 *
 * pi does NOT open `resolve(cwd, input.path)`. `resolveReadPath`
 * (`@earendil-works/pi-coding-agent/dist/core/tools/path-utils.js:45-70`,
 * source `src/core/tools/path-utils.ts:52-83`) resolves, and when that path
 * does not exist it silently retries four unicode/spacing variants in this
 * exact order:
 *
 *   1. narrow no-break space before `AM.`/`PM.` (`tryMacOSScreenshotPath`)
 *   2. NFD normalization (`tryNFDVariant`) — macOS stores names decomposed
 *   3. U+0027 → U+2019 (`tryCurlyQuoteVariant`)
 *   4. NFD + curly quote combined
 *
 * Each candidate is used only when it DIFFERS from the resolved path and the
 * file exists; otherwise pi falls back to the resolved path. So the file pi
 * actually read can differ from what a naive `path.resolve` produces, and
 * pi-lens keyed its read guard, LSP touch, and dispatch off the naive form —
 * silently doing nothing for exactly those files.
 *
 * This is the rule of pi before 1.11.0; a newer or unknown host goes through
 * `resolveAsWrittenCandidates`.
 *
 * Order matters: it is pi's, so pi-lens picks the same file pi did when more
 * than one variant happens to exist.
 *
 * @param resolvedPath an already-resolved absolute path (the naive form)
 * @param fileExists injectable existence probe; defaults to `existsSync`
 */
export function resolveHostPathVariants(
	resolvedPath: string,
	fileExists: (candidate: string) => boolean = existsSync,
): HostPathVariantResolution {
	return firstPresent(resolvedPath, macOsVariants(resolvedPath), fileExists);
}

/**
 * pi 1.11.0's `localEntry` probe: a dangling link or a folder is an entry, and
 * any failure but `ENOENT` stops the lookup on that spelling.
 */
function namesEntry(candidate: string): boolean {
	try {
		lstatSync(candidate);
		return true;
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code === "ENOENT") return false;
		recordDegradationOnce({
			kind: "host-path-probe-failed",
			subject: code ?? "unknown",
			reason: `the spelling ${candidate} could not be looked up`,
		});
		return true;
	}
}

/**
 * Mirror pi 1.11.0's `readCandidates`
 * (`dist/core/tools/path-utils.js`), the lookup of `read` and `edit`: the path
 * as written, its macOS variants, then the path with plain spaces and its
 * variants. Only the given spelling is varied, never the cwd or home folder it
 * is placed in; a `file://` URL varies its decoded path.
 */
function resolveAsWrittenCandidates(
	rawFilePath: string,
	baseDir: string,
): HostPathVariantResolution {
	// A URL varies its decoded path; a `~` spelling varies before it expands.
	const spelled = rawFilePath.startsWith("~")
		? rawFilePath
		: normalizeHostToolPath(rawFilePath);
	const plain = spelled.replace(HOST_UNICODE_SPACES, " ");
	const candidates = [
		...macOsVariants(spelled),
		{ variant: "plain-space" as const, candidate: plain },
		...macOsVariants(plain),
	].map(({ variant, candidate }) => ({
		variant,
		candidate: resolveHostToolPath(candidate, baseDir),
	}));
	return firstPresent(
		resolveHostToolPath(rawFilePath, baseDir),
		candidates,
		namesEntry,
	);
}

/**
 * Resolve a host tool's raw path to the file pi will actually touch. `mutation`
 * (the mutating-tool seam's verdict) picks pi's rule for `write` and `edit`;
 * without it, the rule of `read` applies.
 *
 * This is the ONE resolver for a host-supplied tool path, shared by the
 * `tool_call` and `tool_result` seams (#4576: they used to disagree on tilde
 * expansion, so `~/x` reached dispatch as `<projectRoot>/~/x`). A second
 * consumer must call this rather than re-compose the two stages, because the
 * stages are pi's, not pi-lens's.
 *
 * The `cwd` basis is the host `ctx.cwd`, which for the pinned host IS the same
 * value the tools were constructed with — `AgentSession` passes its one `_cwd`
 * to both `createAllToolDefinitions`
 * (`@earendil-works/pi-coding-agent/dist/core/agent-session.js:2026`, source
 * `src/core/tools/index.ts:99-124`) and the `ExtensionRunner` behind `ctx.cwd`
 * (`dist/core/agent-session.js:2037`; `runner.js:154`, `:476-479`). Neither is
 * reassigned after construction, so there is no drift TODAY (#1655 item 4).
 * `tests/clients/pi-host-contract.test.ts` pins that, because the day a host
 * lets one move independently, every path here silently retargets.
 *
 * The path is produced the way pi produces it, in two stages (#1655 item 5):
 * the base resolution (`resolveHostToolPath`: `~`, `file://`, Git-Bash drive
 * paths, and before pi 1.11.0 the `@` strip and unicode-space fold), then, for
 * a tool that needs an existing file, the other spellings the host tries. A
 * plain `path.resolve` names a file pi never opens, and the miss looks like
 * "file genuinely absent".
 */
export function resolveToolCallFilePath(
	rawFilePath: string | undefined,
	cwd: string | undefined,
	projectRoot: string,
	mutation?: MutationKind,
): HostPathVariantResolution | undefined {
	if (!rawFilePath) return undefined;
	const baseDir = cwd ?? projectRoot;
	const rewrites = hostRewritesToolPaths();
	const resolved = resolveHostToolPath(rawFilePath, baseDir);
	// pi's `write`, and its `edit` before 1.11.0, open the path as resolved and
	// try no other spelling, so a new file never takes a neighbour's name.
	if (mutation === "write" || (mutation === "edit" && rewrites)) {
		return {
			path: resolved,
			unresolved: !existsSync(resolved),
			triedVariants: [],
		};
	}
	return rewrites
		? resolveHostPathVariants(resolved)
		: resolveAsWrittenCandidates(rawFilePath, baseDir);
}

/**
 * Resolve a path a person typed, for a command argument (`/lens-allow-edit`).
 * pi's editor writes `@` before a file mention, and from pi 1.11.0 the tool
 * rule keeps it (#6579). So the file named as typed wins; else, for a mention,
 * the file named without the `@`; else the tool rule's answer.
 */
export function resolveTypedFilePath(
	typedPath: string | undefined,
	cwd: string | undefined,
	projectRoot: string,
): string | undefined {
	if (!typedPath) return undefined;
	const literal = path.resolve(
		normalizeHostToolPath(cwd ?? projectRoot),
		normalizeHostToolPath(typedPath),
	);
	if (existsSync(literal)) return literal;
	if (typedPath.startsWith("@")) {
		const mentioned = resolveToolCallFilePath(
			typedPath.slice(1),
			cwd,
			projectRoot,
		);
		if (mentioned && !mentioned.unresolved) return mentioned.path;
	}
	return resolveToolCallFilePath(typedPath, cwd, projectRoot)?.path;
}
