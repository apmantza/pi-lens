/**
 * Property tests for path keys and diagnostic normalisation (#5858).
 *
 * Target modules (the coverage measurement is taken against exactly these):
 *   - `clients/path-utils.ts`   — `normalizeMapKey`/`normalizeFilePath`,
 *     `normalizePathSpelling`, `normalizeEphemeralMapKey`, `pathsEqual`,
 *     `relativeInside`, `splitPathSegments`, `uriKey`/`pathToUri`
 *   - `clients/finding-identity.ts` — `normalizeMessage`,
 *     `displayedMessage`, `messageIsCutWhenDisplayed`,
 *     `messageWithoutRulePrefix`, `findingIdentity`,
 *     `foldedFindingIdentity`, `relativeFile`, `stableFindingId`,
 *     `withMessageIds`
 *   - `clients/dispatch/rule-id-normalize.ts` — `normalizeRuleId`
 *
 * Properties are hand-written first (issue #5858): invariants that must hold
 * for EVERY input, stated from the platform rules the helpers themselves
 * document. The generator is then grown round by round against a measured
 * V8 line/branch coverage target on the modules above; each round's change
 * is kept only when coverage rises. The growth table lives in the PR body.
 *
 * Properties (the oracle is the helpers' own documented contract). POSIX-arm
 * cells run under `withPlatform("linux")` and win32-arm cells under
 * `withPlatform("win32")`, so a Windows CI lane answers the same question
 * the Linux lane does:
 *     P1  `normalizeMapKey` is idempotent.
 *     P2  `normalizePathSpelling` is idempotent.
 *     P3  `normalizeEphemeralMapKey` is idempotent.
 *     P4  separator equivalence: replacing every `/` with `\` (and the
 *         reverse) preserves the map key.
 *     P5  trailing-slash equivalence for absolute non-sentinel spellings
 *         (`//`-led UNC roots keep their spelling by design, so they are
 *         out; a missing RELATIVE spelling keeps its trailing slash —
 *         triaged finding, see the PR body).
 *     P6  win32-arm case fold: two case variants of a Windows-shaped
 *         non-existent path key the same (the tail is lowercased).
 *     P7  path identity: a file/dir symlink and its target share one key.
 *     P8  a relative spelling never anchors to the process cwd: the key
 *         stays relative.
 *     P9  spelling variants of an EXISTING path (doubled separators,
 *         backslash separators) key equal to the plain spelling.
 *     P10 `relativeInside` never returns a `..`-leading relative path, and
 *         a file under a directory NAMED `..foo` stays inside.
 *     P11 `uriKey(pathToUri(p)) === normalizeMapKey(p)` for absolute
 *         POSIX-shaped p (the round-trip that exists).
 *     P12 `splitPathSegments` is separator-independent.
 *     P25 `normalizeLoggedPath` keeps a non-fully-qualified spelling and is
 *         idempotent.
 *     P26 `diskPathOfUri` decodes `pathToUri` WITHOUT normalization (the
 *         decode-only round-trip).
 *     P27 `toProjectRelativePath` round-trips through the root, never
 *         escapes it, and is root-normalization invariant.
 *     P28 the containment helpers agree on planted spellings, and the
 *         vendor predicate names exactly the node_modules targets.
 *   diagnostic normalisation:
 *     P13 `normalizeMessage` is idempotent.
 *     P14 `normalizeMessage` folds ASCII case.
 *     P15 a message that is NOT cut when displayed normalises equal to its
 *         displayed form (the #5367 alias never drops a finding).
 *     P16 `displayedMessage` never exceeds the display budget.
 *     P17 a `[rule] rest` message and its stripped alias normalise equal.
 *     P18 `findingIdentity` is stable under message case.
 *     P19 `foldedFindingIdentity` is idempotent under digit-run folding.
 *     P20 `stableFindingId` folds `null` / `undefined` / `""` parts equal.
 *     P21 `stableFindingId` is invariant under normalizing the `cwd` and
 *         `filePath` spellings it receives.
 *     P22 `relativeFile` round-trips: joining the relative result back onto
 *         the cwd keys equal to the file.
 *     P23 `withMessageIds` ids are unique within one call, and two messages
 *         differing only in a line-citation number share one id.
 *     P24 `normalizeRuleId` is idempotent.
 *     P30 `retainRecordedFindings` partitions the prior list: every prior
 *         entry appears exactly once across kept/retired, no observed
 *         finding is taken twice, and retired entries are prior entries.
 *     P31 a kept entry that came from the observation shares the folded
 *         identity of some prior entry whose position it can answer.
 *     P32 a prior entry is retired only when `keepUnobserved` refuses it,
 *         and a kept prior entry (an unmatched survivor) is one
 *         `keepUnobserved` accepts.
 *     P33 the finding-class table answers its members with one shared key
 *         per class and place, and refuses every pair outside it (a tool
 *         of another analyzer never merges).
 *     P34 `withClassSeverity` raises only a class member at a warning/none
 *         tier to the class severity, and passes everything else back as
 *         the SAME object.
 *     P35 `normalizeRuleId` strips at most one leading listed source
 *         prefix and the language suffixes, never a prefix that merely
 *         appears later in the id.
 *     P36 `realpathOrResolve` always answers an absolute path, the kernel
 *         identity for an existing one, and is stable across calls.
 *     P37 `pathsEqual` accepts every spelling variant of one existing path
 *         and refuses a case variant of a missing POSIX spelling.
 *     P38 `relativeInside` answers the same containment question in the
 *         win32 dialect for Windows-shaped pairs as the posix dialect
 *         does for POSIX pairs.
 *     P39 `isAbsoluteFilePath` is host-independent: the same string, the
 *         same verdict under the linux and win32 platform stubs.
 *     P40 `toPosix` is the pure separator fold, and `basenameForShape`
 *         reads the last segment through the spelling's own separators.
 *     P41 `messageWithoutRulePrefix` answers undefined when there is no
 *         rule, when the message does not open with it, and when the rest
 *         is empty.
 *     P42 `relativeFile` keys an outside file to its own absolute key.
 *     P43 `normalizeLoggedPath` normalizes exactly the fully-qualified
 *         spellings (its own classification, asserted with an independent
 *         oracle) and leaves the rest alone.
 *     P44 `findingClassOf` refuses a ruleless finding.
 *
 * Determinism: fixed seed and bounded runs; the whole file stays under
 * 10 s. Replay a failure with
 * `PI_LENS_PROP_SEED=<seed> PI_LENS_PROP_RUNS=<runs> npx vitest run <file>`;
 * fast-check prints the seed and the shrunk counterexample.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import * as fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	findingClassKey,
	findingClassOf,
	normalizeRuleId,
	withClassSeverity,
} from "../../clients/dispatch/rule-id-normalize.js";
import type { Diagnostic } from "../../clients/dispatch/types.js";
import {
	displayedMessage,
	findingIdentity,
	foldedFindingIdentity,
	FINDING_ID_HASH_LENGTH,
	messageIsCutWhenDisplayed,
	messageWithoutRulePrefix,
	normalizeMessage,
	relativeFile,
	stableFindingId,
	withMessageIds,
	ANY_POSITION,
	retainRecordedFindings,
} from "../../clients/finding-identity.js";
import {
	basenameForShape,
	createProjectRelativePathResolver,
	isAbsoluteFilePath,
	isExternalOrVendorFile,
	isOutsideProjectRoot,
	isUnderDir,
	isVendorPath,
	isWithinIdentity,
	normalizeEphemeralMapKey,
	pathsEqual,
	normalizeLoggedPath,
	normalizeMapKey,
	normalizePathSpelling,
	pathToUri,
	realpathOrResolve,
	relativeInside,
	rootsOverlap,
	splitPathSegments,
	toPosix,
	toProjectRelativePath,
	uriKey,
} from "../../clients/path-utils.js";
import { diskPathForSyscall, diskPathOfUri } from "../../clients/path-types.js";
import { withPlatform } from "../support/platform-stub.js";
import { setupTestEnvironment } from "./test-utils.js";

const SEED = Number(process.env.PI_LENS_PROP_SEED) || 5858;
const NUM_RUNS = Number(process.env.PI_LENS_PROP_RUNS) || 150;
const FS_NUM_RUNS = Number(process.env.PI_LENS_PROP_FS_RUNS) || 60;
const PROPERTY_TIMEOUT_MS = 20_000;

// ---------------------------------------------------------------------------
// The fixture: one real tree the fs-touching properties key against
// ---------------------------------------------------------------------------

interface Fixture {
	root: string;
	existingFiles: string[];
	existingDirs: string[];
	linkFile: string;
	linkFileTarget: string;
	linkDir: string;
	linkDirTarget: string;
	symlinksWork: boolean;
	/** A directory literally named `..foo`, the shape-#4835 containment edge. */
	dotDotNamedDir: string;
}

const fixture: { current?: Fixture } = {};
let cleanupFixture: (() => void) | undefined;

beforeAll(() => {
	const env = setupTestEnvironment("pi-lens-prop-5858-");
	cleanupFixture = env.cleanup;
	const root = env.tmpDir;
	const repo = path.join(root, "repo");
	fs.mkdirSync(path.join(repo, "src"), { recursive: true });
	fs.mkdirSync(path.join(repo, "Deep", "Dir"), { recursive: true });
	fs.mkdirSync(path.join(repo, "node_modules", "pkg"), { recursive: true });
	fs.mkdirSync(path.join(repo, "..foo"), { recursive: true });
	const existingFiles = [
		path.join(repo, "src", "real.ts"),
		path.join(repo, "Deep", "Dir", "f.ts"),
		path.join(repo, "node_modules", "pkg", "index.js"),
	];
	for (const file of existingFiles) fs.writeFileSync(file, "x\n");
	const f: Fixture = {
		root,
		existingFiles,
		existingDirs: [
			path.join(repo, "src"),
			path.join(repo, "Deep", "Dir"),
			path.join(repo, "node_modules", "pkg"),
			path.join(repo, "..foo"),
		],
		linkFile: path.join(repo, "src", "link.ts"),
		linkFileTarget: path.join(repo, "src", "real.ts"),
		linkDir: path.join(repo, "deep-link"),
		linkDirTarget: path.join(repo, "Deep"),
		symlinksWork: false,
		dotDotNamedDir: path.join(repo, "..foo"),
	};
	try {
		fs.symlinkSync("real.ts", f.linkFile, "file");
		fs.symlinkSync("Deep", f.linkDir, "dir");
		f.symlinksWork = true;
	} catch {
		// Some hosts cannot create symlinks; the identity cells skip visibly.
	}
	fixture.current = f;
});

afterAll(() => {
	cleanupFixture?.();
});

/** Existing targets, read only after `beforeAll` has planted them. */
function existingTargets(): string[] {
	return [
		...(fixture.current?.existingFiles ?? []),
		...(fixture.current?.existingDirs ?? []),
	];
}

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

/** Segment alphabet: planted names, a `..`-named-lookalike, dots. */
const SEGMENT = fc.constantFrom(
	"a",
	"b",
	"src",
	"Deep",
	"Dir",
	"node_modules",
	"..foo",
	"x.ts",
	"f.yaml",
	"index.js",
);

/** Re-spell an absolute POSIX path with `sep` separators, keeping its
 * single leading separator, and optionally doubling every interior one. */
function respecial(
	absolute: string,
	sep: "/" | "\\",
	doubled: boolean,
): string {
	const inner = absolute.slice(1);
	const doubledInner = doubled
		? inner.split("/").join(`${sep}${sep}`)
		: inner.split("/").join(sep);
	return `/${doubledInner}`;
}

/**
 * A generated spelling the path-key properties classify. Round 2: drive
 * (`C:\…`), UNC (`//srv/…`, `\\srv\…`), case variants and laced dot
 * segments joined the round-1 baseline forms.
 */
const pathSpelling: fc.Arbitrary<string> = fc
	.record({
		segments: fc.array(SEGMENT, { minLength: 1, maxLength: 5 }),
		sep: fc.constantFrom<"/" | "\\">("/", "\\"),
		kind: fc.constantFrom<"abs" | "rel" | "drive" | "unc">(
			"abs",
			"rel",
			"drive",
			"unc",
		),
		doubled: fc.boolean(),
		dots: fc.boolean(),
		dotSeg: fc.constantFrom(".", ".."),
		caseMix: fc.constantFrom<"none" | "upper" | "lower">(
			"none",
			"upper",
			"lower",
		),
	})
	.map(({ segments, sep, kind, doubled, dots, dotSeg, caseMix }): string => {
		const join = (segs: string[]): string =>
			segs.join(doubled ? `${sep}${sep}` : sep);
		let p: string;
		if (kind === "drive") {
			const drive = caseMix === "lower" ? "c" : "C";
			p = `${drive}:${sep}${join(segments)}`;
		} else if (kind === "unc") {
			p = `${sep}${sep}srv${sep}${join(segments)}`;
		} else if (kind === "abs") {
			p = `/${join(segments)}`;
		} else {
			p = join(segments);
		}
		if (dots) {
			p = p
				.split(sep)
				.flatMap((s, i) => (i > 0 && s !== "" ? [dotSeg, s] : [s]))
				.join(sep);
		}
		if (caseMix === "upper") return p.toUpperCase();
		if (caseMix === "lower") return p.toLowerCase();
		return p;
	});

/** A spelling of an EXISTING fixture path, possibly re-separated/doubled. */
function existingSpelling(): fc.Arbitrary<string> {
	return fc
		.record({
			target: fc.constantFrom(...existingTargets()),
			sep: fc.constantFrom<"/" | "\\">("/", "\\"),
			doubled: fc.boolean(),
		})
		.map(({ target, sep, doubled }) => respecial(target, sep, doubled));
}

/**
 * Message model: words, the whitespace runs between them, a case mix.
 * Later rounds grow this against coverage (over-budget lines, rule
 * prefixes, line citations).
 */
const WORDS = [
	"cannot",
	"find",
	"module",
	"unused",
	"Import",
	"ERROR",
	"Deploy",
	"manifest",
	"undefined",
	"variable",
];
const WS = fc.constantFrom(" ", "  ", "\t", "\n", " \t", "\n\n");
const wordRun = fc
	.array(fc.record({ word: fc.constantFrom(...WORDS), ws: WS }), {
		minLength: 1,
		maxLength: 8,
	})
	.map((parts) =>
		parts.map((p, i) => (i === 0 ? p.word : `${p.ws}${p.word}`)).join(""),
	);

const message = fc
	.record({
		body: wordRun,
		caseMix: fc.constantFrom<"none" | "upper" | "lower">(
			"none",
			"upper",
			"lower",
		),
	})
	.map(({ body, caseMix }) =>
		caseMix === "upper"
			? body.toUpperCase()
			: caseMix === "lower"
				? body.toLowerCase()
				: body,
	);

const RULE = fc.constantFrom(
	"r1",
	"no-unused-vars",
	"E1101",
	"import/not-found",
);

/**
 * Retention model (#4484): findings with a small message/rule/line alphabet
 * so folded identities and position buckets COLLIDE — the matching logic is
 * only exercised when several priors can claim one observation.
 */
interface RetainedFinding {
	tool?: string | undefined;
	rule?: string | undefined;
	message: string;
	line?: number | undefined;
}
const TOOLS = ["helm", "shellcheck"];
const RULES = ["r1", "no-unused-vars", "E1101", "import/not-found"];
const MESSAGES = ["err A", "err B", "warn C"];
const optional = <T>(arb: fc.Arbitrary<T>): fc.Arbitrary<T | undefined> =>
	fc.option(arb, { nil: null }).map((v) => (v === null ? undefined : v));
const retainedFinding = fc.record({
	tool: optional(fc.constantFrom(...TOOLS)),
	rule: optional(fc.constantFrom(...RULES)),
	message: fc
		.tuple(fc.constantFrom(...MESSAGES), fc.nat({ max: 3 }))
		.map(([m, n]) => (n === 0 ? m : `${m}:${n + 1}`)),
	line: optional(fc.nat({ max: 5 })),
});
const retainedInputs = fc
	.record({
		priorList: fc.array(retainedFinding, { minLength: 0, maxLength: 5 }),
		observedList: fc.array(retainedFinding, { minLength: 0, maxLength: 5 }),
		positionMode: fc.constantFrom<"line" | "shifted" | "none" | "any">(
			"line",
			"shifted",
			"none",
			"any",
		),
		keepMode: fc.constantFrom<"all" | "none" | "even">("all", "none", "even"),
		anywhereMode: fc.constantFrom<"none" | "rule" | "loose">(
			"none",
			"rule",
			"loose",
		),
		collision: fc.boolean(),
		nearMiss: fc.boolean(),
	})
	.map(
		({
			priorList,
			observedList,
			positionMode,
			keepMode,
			anywhereMode,
			collision,
			nearMiss,
		}) => {
			const prior: RetainedFinding[] = priorList.map((f) => ({ ...f }));
			const observed: RetainedFinding[] = observedList.map((f) => ({ ...f }));
			if (collision) {
				// Plant ONE duplicated prior and an observation of its identity:
				// two priors contend for one observed finding, which is the case
				// the take-guard (an observation is never taken twice) exists for.
				const template = prior[0] ?? {
					tool: "helm",
					rule: "r1",
					message: "err A",
					line: 1,
				};
				prior.push({ ...template }, { ...template });
				observed.push({ ...template });
			}
			if (nearMiss) {
				// A prior and an observation that share a FOLDED identity but
				// differ in raw text (`err B:2` vs `err B:3`): the digit fold
				// matches them by place, while only line keys that
				// agree on the raw text may match them at ANY_POSITION. Without
				// this plant the generator rarely draws a pair the keys
				// refuse, and dropping the gate survived (#5879 F1).
				prior.push({ tool: "helm", rule: "r1", message: "err B:2", line: 1 });
				observed.push({
					tool: "helm",
					rule: "r1",
					message: "err B:3",
					line: 1,
				});
			}
			const options = {
				positionOf: (
					f: RetainedFinding,
				): number | typeof ANY_POSITION | undefined => {
					if (positionMode === "line") return f.line;
					if (positionMode === "shifted") return prior.indexOf(f) + 1;
					if (positionMode === "none") return undefined;
					return ANY_POSITION;
				},
				keepUnobserved: (f: RetainedFinding): boolean =>
					keepMode === "all"
						? true
						: keepMode === "none"
							? false
							: RULES.indexOf(String(f.rule ?? "")) % 2 === 0,
				...(anywhereMode !== "none" && {
					lineKeys: {
						prior: (f: RetainedFinding) => textKey(f),
						observed: (f: RetainedFinding) => textKey(f),
					},
				}),
			};
			// A number per rule (`rule`) or per message (`loose`): the line key.
			const texts: unknown[] = [];
			function textKey(f: RetainedFinding): number {
				const text = anywhereMode === "rule" ? f.rule : f.message;
				if (!texts.includes(text)) texts.push(text);
				return texts.indexOf(text);
			}
			return { prior, observed, options };
		},
	);
const CITATION_HEAD = fc.constantFrom(
	"deploy.yaml",
	"rendered manifest",
	"chart.tpl",
	"values.json",
	"notes.txt",
	"line",
);

/**
 * Round 6 growth: a message that can also be OVER the display budget,
 * multi-line, rule-prefixed, and citing its own line — the shapes the
 * display/cut/alias contract and the digit folding were written for.
 */
const citationText = fc
	.tuple(CITATION_HEAD, fc.nat({ max: 400 }))
	.map(([head, n]) => (head === "line" ? `line ${n}` : `${head}:${n}`));
const richMessage = fc
	.record({
		prefixRule: fc.option(RULE, { nil: null }),
		citations: fc.array(citationText, { minLength: 0, maxLength: 2 }),
		body: wordRun,
		moreLines: fc.nat({ max: 3 }),
		pad: fc.nat({ max: 3 }),
	})
	.map(({ prefixRule, citations, body, moreLines, pad }) => {
		let m = "";
		if (prefixRule) m += `[${prefixRule}] `;
		m += [...citations, body].join(" ");
		for (let i = 0; i < moreLines; i++) m += `\n${body}`;
		for (let i = 0; i < pad; i++) m += ` ${body}`; // push over the budget
		return m;
	});

// ---------------------------------------------------------------------------
// Path-key properties
// ---------------------------------------------------------------------------

describe("path-key properties (#5858)", () => {
	it(
		"P1 normalizeMapKey is idempotent",
		async () => {
			await withPlatform("linux", async () => {
				await fc.assert(
					fc.asyncProperty(pathSpelling, (p) => {
						expect(normalizeMapKey(normalizeMapKey(p))).toBe(
							normalizeMapKey(p),
						);
					}),
					{ seed: SEED, numRuns: NUM_RUNS },
				);
			});
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P2 normalizePathSpelling is idempotent",
		async () => {
			await withPlatform("linux", async () => {
				await fc.assert(
					fc.asyncProperty(pathSpelling, (p) => {
						expect(normalizePathSpelling(normalizePathSpelling(p))).toBe(
							normalizePathSpelling(p),
						);
					}),
					{ seed: SEED, numRuns: NUM_RUNS },
				);
			});
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P3 normalizeEphemeralMapKey is idempotent",
		async () => {
			await withPlatform("linux", async () => {
				await fc.assert(
					fc.asyncProperty(pathSpelling, (p) => {
						expect(normalizeEphemeralMapKey(normalizeEphemeralMapKey(p))).toBe(
							normalizeEphemeralMapKey(p),
						);
					}),
					{ seed: SEED, numRuns: NUM_RUNS },
				);
			});
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P4 separator substitution preserves the map key",
		async () => {
			await withPlatform("linux", async () => {
				await fc.assert(
					fc.asyncProperty(pathSpelling, (p) => {
						const back = p.replace(/\//g, "\\");
						const fwd = p.replace(/\\/g, "/");
						expect(normalizeMapKey(back)).toBe(normalizeMapKey(p));
						expect(normalizeMapKey(fwd)).toBe(normalizeMapKey(p));
					}),
					{ seed: SEED, numRuns: NUM_RUNS },
				);
			});
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P5 trailing-slash equivalence for non-sentinel spellings",
		async () => {
			await withPlatform("linux", async () => {
				await fc.assert(
					fc.asyncProperty(
						pathSpelling.filter(
							(p) =>
								p.startsWith("/") && !p.startsWith("//") && !p.endsWith("/"),
						),
						(p) => {
							expect(normalizeMapKey(`${p}/`)).toBe(normalizeMapKey(p));
						},
					),
					{ seed: SEED, numRuns: NUM_RUNS },
				);
			});
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P6 win32 arm folds the case of a non-existent Windows-shaped path",
		async () => {
			await withPlatform("win32", async () => {
				await fc.assert(
					fc.asyncProperty(
						fc.tuple(
							fc.constantFrom("C", "d"),
							fc.array(SEGMENT, { minLength: 1, maxLength: 4 }),
						),
						([drive, segs]) => {
							const p = `${drive}:\\${segs.join("\\")}`;
							expect(normalizeMapKey(p.toUpperCase())).toBe(
								normalizeMapKey(p.toLowerCase()),
							);
						},
					),
					{ seed: SEED, numRuns: NUM_RUNS },
				);
			});
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P7 a symlink and its target share one map key (path identity)",
		async ({ skip }) => {
			if (!fixture.current?.symlinksWork) {
				skip("host cannot create symlinks");
				return;
			}
			const f = fixture.current;
			await withPlatform("linux", async () => {
				await fc.assert(
					fc.asyncProperty(fc.constantFrom("/", "\\"), (sep) => {
						for (const [link, target] of [
							[f.linkFile, f.linkFileTarget],
							[f.linkDir, f.linkDirTarget],
						] as const) {
							expect(normalizeMapKey(link.split(path.sep).join(sep))).toBe(
								normalizeMapKey(target),
							);
						}
					}),
					{ seed: SEED, numRuns: FS_NUM_RUNS },
				);
			});
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P8 a relative spelling never anchors to the process cwd",
		async () => {
			await withPlatform("linux", async () => {
				await fc.assert(
					fc.asyncProperty(
						pathSpelling.filter(
							(p) =>
								!p.startsWith("/") &&
								!/^[a-zA-Z]:/.test(p) &&
								!p.startsWith("//") &&
								!p.startsWith("\\\\"),
						),
						(p) => {
							expect(normalizeMapKey(p).startsWith("/")).toBe(false);
							expect(isAbsoluteFilePath(normalizeMapKey(p))).toBe(false);
						},
					),
					{ seed: SEED, numRuns: NUM_RUNS },
				);
			});
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P9 spelling variants of an existing path key equal to its plain spelling",
		async () => {
			await withPlatform("linux", async () => {
				await fc.assert(
					fc.asyncProperty(existingSpelling(), (p) => {
						const plain = p
							.split("\\")
							.join("/")
							.replace(/\/{2,}/g, "/");
						expect(normalizeMapKey(p)).toBe(normalizeMapKey(plain));
					}),
					{ seed: SEED, numRuns: FS_NUM_RUNS },
				);
			});
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P10 relativeInside never returns a ..-leading path and ..foo stays inside",
		async () => {
			await withPlatform("linux", async () => {
				await fc.assert(
					fc.asyncProperty(
						fc.constantFrom(
							...existingTargets(),
							fixture.current?.dotDotNamedDir ?? "/nonexistent",
						),
						(target) => {
							const rel = relativeInside(fixture.current!.root, target);
							expect(rel).toBeDefined();
							expect(rel === "..").toBe(false);
							expect(rel?.startsWith("../")).toBe(false);
						},
					),
					{ seed: SEED, numRuns: FS_NUM_RUNS },
				);
			});
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P11 uriKey inverts pathToUri for absolute POSIX spellings",
		async () => {
			await withPlatform("linux", async () => {
				await fc.assert(
					fc.asyncProperty(
						pathSpelling.filter(
							(p) => p.startsWith("/") && !p.startsWith("//"),
						),
						(p) => {
							expect(uriKey(pathToUri(p))).toBe(normalizeMapKey(p));
						},
					),
					{ seed: SEED, numRuns: FS_NUM_RUNS },
				);
			});
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P12 splitPathSegments is separator-independent",
		async () => {
			await fc.assert(
				fc.asyncProperty(pathSpelling, (p) => {
					expect(splitPathSegments(p)).toEqual(
						splitPathSegments(p.replace(/\\/g, "/")),
					);
					expect(splitPathSegments(p)).toEqual(
						splitPathSegments(p.replace(/\//g, "\\")),
					);
				}),
				{ seed: SEED, numRuns: NUM_RUNS },
			);
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P25 normalizeLoggedPath keeps a non-fully-qualified spelling and is idempotent",
		async () => {
			await withPlatform("linux", async () => {
				await fc.assert(
					fc.asyncProperty(pathSpelling, (p) => {
						const fullyQualified =
							p.startsWith("/") ||
							/^[a-zA-Z]:[\\/]/.test(p) ||
							p.startsWith("\\\\");
						if (!fullyQualified) {
							expect(normalizeLoggedPath(p)).toBe(p);
						}
						expect(normalizeLoggedPath(normalizeLoggedPath(p))).toBe(
							normalizeLoggedPath(p),
						);
					}),
					{ seed: SEED, numRuns: NUM_RUNS },
				);
			});
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P26 diskPathOfUri decodes pathToUri without normalization",
		async () => {
			await withPlatform("linux", async () => {
				await fc.assert(
					fc.asyncProperty(
						pathSpelling.filter(
							(p) =>
								p.startsWith("/") &&
								!p.startsWith("//") &&
								// The URI layer normalizes dot segments and empty
								// (doubled-separator) segments, so the decode-only
								// round-trip is scoped to spellings without them.
								!/(^|\/)\.{1,2}(\/|$)/.test(p) &&
								!p.includes("//"),
						),
						(p) => {
							expect(diskPathForSyscall(diskPathOfUri(pathToUri(p)))).toBe(p);
						},
					),
					{ seed: SEED, numRuns: FS_NUM_RUNS },
				);
			});
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P27 toProjectRelativePath round-trips through the root and is root-normalization invariant",
		async () => {
			await withPlatform("linux", async () => {
				const root = fixture.current!.root;
				const resolver = createProjectRelativePathResolver(root);
				await fc.assert(
					fc.asyncProperty(
						fc.constantFrom(...existingTargets()),
						fc.constantFrom<"/" | "\\">("/", "\\"),
						(target, sep) => {
							const rel = toProjectRelativePath(target, root);
							expect(rel.startsWith("/")).toBe(false);
							expect(rel.startsWith("../")).toBe(false);
							const rejoined = `${root.split(path.sep).join(sep)}${sep}${rel.split("/").join(sep)}`;
							expect(normalizeMapKey(rejoined)).toBe(normalizeMapKey(target));
							expect(rel).toBe(
								toProjectRelativePath(target, normalizeMapKey(root)),
							);
							expect(resolver(target)).toBe(rel);
						},
					),
					{ seed: SEED, numRuns: FS_NUM_RUNS },
				);
			});
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P28 containment helpers agree on planted spellings and the vendor predicate names the node_modules targets",
		async () => {
			await withPlatform("linux", async () => {
				const root = fixture.current!.root;
				const repo = path.join(root, "repo");
				await fc.assert(
					fc.asyncProperty(
						fc.record({
							target: fc.constantFrom(...existingTargets()),
							sep: fc.constantFrom<"/" | "\\">("/", "\\"),
							doubled: fc.boolean(),
						}),
						({ target, doubled }) => {
							// On POSIX a backslash is a NAME character, so a
							// backslash-re-spelled child is a different file: the
							// containment verdict is asserted on slash spellings
							// (#4876). The Windows-shaped fold-kept case is P29.
							const child = respecial(target, "/", doubled);
							for (const parent of [root, repo, path.dirname(target)]) {
								const spelled = respecial(parent, "/", false);
								expect(isUnderDir(child, spelled)).toBe(true);
								expect(isWithinIdentity(child, spelled)).toBe(true);
								expect(isOutsideProjectRoot(child, spelled)).toBe(false);
								expect(rootsOverlap(spelled, spelled)).toBe(true);
							}
							expect(isVendorPath(child)).toBe(target.includes("node_modules"));
							expect(isExternalOrVendorFile(child, repo)).toBe(
								target.includes("node_modules"),
							);
						},
					),
					{ seed: SEED, numRuns: FS_NUM_RUNS },
				);
			});
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P36 realpathOrResolve answers an absolute identity and is stable",
		async () => {
			await withPlatform("linux", async () => {
				await fc.assert(
					fc.asyncProperty(
						fc.oneof(
							existingSpelling(),
							pathSpelling.filter((p) => !p.startsWith("//")),
						),
						(p) => {
							const answered = realpathOrResolve(p);
							expect(path.isAbsolute(answered)).toBe(true);
							expect(realpathOrResolve(answered)).toBe(answered);
						},
					),
					{ seed: SEED, numRuns: FS_NUM_RUNS },
				);
			});
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P37 pathsEqual accepts spelling variants of one path and refuses a case variant of a missing mixed-case one on linux",
		async () => {
			await fc.assert(
				fc.asyncProperty(
					fc.constantFrom(...existingTargets()),
					fc.boolean(),
					(target, uppercase) => {
						withPlatform("linux", () => {
							const variant = respecial(target, "\\", true);
							expect(pathsEqual(variant, target)).toBe(true);
							// Symmetry, and agreement with the keys it is defined on.
							expect(pathsEqual(target, variant)).toBe(true);
							expect(pathsEqual(variant, target)).toBe(
								normalizeMapKey(variant) === normalizeMapKey(target),
							);
						});
						// Case arm. Preconditions: the basename is MISSING from disk (no
						// filesystem answers for its casing, so a case-insensitive host
						// cannot fold it) and MIXES case (the variant is a different
						// string for every mkdtemp root, never by luck of its suffix).
						// On the linux arm pathsEqual compares spelled case, so the
						// variant of a missing spelling is refused; win32's fold is
						// pinned by the win32-arm key properties.
						const missing = path.join(path.dirname(target), "Missing-Case.TS");
						expect(fs.existsSync(missing)).toBe(false);
						const cased = uppercase
							? missing.toUpperCase()
							: missing.toLowerCase();
						expect(cased).not.toBe(missing);
						expect(
							withPlatform("linux", () => pathsEqual(cased, missing)),
						).toBe(false);
					},
				),
				{ seed: SEED, numRuns: FS_NUM_RUNS },
			);
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P38 relativeInside answers containment in the win32 dialect for Windows-shaped pairs",
		async () => {
			await fc.assert(
				fc.asyncProperty(
					fc.tuple(
						fc.constantFrom("C", "d"),
						fc.array(SEGMENT, { minLength: 2, maxLength: 4 }),
						fc.nat({ max: 3 }),
					),
					([drive, segs, cut]) => {
						const root = `${drive}:\\${segs.slice(0, 1).join("")}`;
						const child = `${drive}:\\${segs.join("\\")}`;
						const rel = relativeInside(root, child, path.win32);
						expect(rel).toBeDefined();
						expect(rel === "..").toBe(false);
						expect(rel?.startsWith("../")).toBe(false);
						// A sibling on another drive is outside.
						const otherDrive = drive === "C" ? "z:" : "c:";
						const outside = `${otherDrive}\\${segs.join("\\")}`;
						expect(relativeInside(root, outside, path.win32)).toBeUndefined();
						expect(cut).toBeLessThanOrEqual(3); // keep the arb used
					},
				),
				{ seed: SEED, numRuns: FS_NUM_RUNS },
			);
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P39 isAbsoluteFilePath is host-independent",
		async () => {
			await fc.assert(
				fc.asyncProperty(pathSpelling, (p) => {
					const underLinux = withPlatform("linux", () => isAbsoluteFilePath(p));
					const underWin32 = withPlatform("win32", () => isAbsoluteFilePath(p));
					expect(underLinux).toBe(underWin32);
				}),
				{ seed: SEED, numRuns: NUM_RUNS },
			);
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P40 toPosix is the pure separator fold and basenameForShape reads the spelling's own separators",
		async () => {
			await fc.assert(
				fc.asyncProperty(pathSpelling, (p) => {
					expect(toPosix(p)).toBe(p.replace(/\\/g, "/"));
					expect(toPosix(toPosix(p))).toBe(toPosix(p));
					expect(splitPathSegments(toPosix(p))).toEqual(splitPathSegments(p));
				}),
				{ seed: SEED, numRuns: NUM_RUNS },
			);
			withPlatform("linux", () => {
				// A Windows-SHAPED spelling is parsed with win32 on every host:
				// the host-default basename would return the whole string.
				expect(basenameForShape("C:\\work\\Dockerfile")).toBe("Dockerfile");
				expect(basenameForShape("/work/Dockerfile")).toBe("Dockerfile");
			});
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P29 a Windows-shaped child keeps the separator fold for containment on every host",
		async () => {
			for (const platform of ["linux", "win32"] as const) {
				await withPlatform(platform, async () => {
					await fc.assert(
						fc.asyncProperty(
							fc.tuple(
								fc.constantFrom("C", "d"),
								fc.array(SEGMENT, { minLength: 2, maxLength: 4 }),
								fc.constantFrom<"/" | "\\">("/", "\\"),
							),
							([drive, segs, sep]) => {
								const parent = `${drive}:\\${segs.slice(0, 1).join("")}`;
								const child = `${drive}:\\${segs.join(sep)}`;
								expect(isUnderDir(child, parent)).toBe(true);
								expect(isUnderDir(parent, child)).toBe(false);
							},
						),
						{ seed: SEED, numRuns: FS_NUM_RUNS },
					);
				});
			}
		},
		PROPERTY_TIMEOUT_MS,
	);
});

// ---------------------------------------------------------------------------
// Diagnostic-normalisation properties
// ---------------------------------------------------------------------------

describe("diagnostic-normalisation properties (#5858)", () => {
	it(
		"P13 normalizeMessage is idempotent",
		async () => {
			await fc.assert(
				fc.asyncProperty(message, (m) => {
					expect(normalizeMessage(normalizeMessage(m))).toBe(
						normalizeMessage(m),
					);
				}),
				{ seed: SEED, numRuns: NUM_RUNS },
			);
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P14 normalizeMessage folds ASCII case",
		async () => {
			await fc.assert(
				fc.asyncProperty(message, (m) => {
					expect(normalizeMessage(m.toUpperCase())).toBe(
						normalizeMessage(m.toLowerCase()),
					);
				}),
				{ seed: SEED, numRuns: NUM_RUNS },
			);
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P15 an uncut message normalises equal to its displayed form",
		async () => {
			await fc.assert(
				fc.asyncProperty(message, (m) => {
					fc.pre(!messageIsCutWhenDisplayed(m));
					expect(normalizeMessage(displayedMessage(m))).toBe(
						normalizeMessage(m),
					);
				}),
				{ seed: SEED, numRuns: NUM_RUNS },
			);
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P16 displayedMessage never exceeds the display budget",
		async () => {
			await fc.assert(
				fc.asyncProperty(richMessage, (m) => {
					expect(displayedMessage(m).length).toBeLessThanOrEqual(100);
					// And it is always the first line, cut at the budget.
					expect(displayedMessage(m)).toBe(m.split("\n")[0].slice(0, 100));
				}),
				{ seed: SEED, numRuns: NUM_RUNS },
			);
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P17 a [rule]-prefixed message and its stripped alias normalise equal",
		async () => {
			await fc.assert(
				fc.asyncProperty(RULE, wordRun, (rule, body) => {
					const full = `[${rule}] ${body}`;
					const stripped = messageWithoutRulePrefix(full, rule);
					expect(stripped).toBeDefined();
					expect(normalizeMessage(full)).toBe(
						normalizeMessage(`[${rule}] ${stripped}`),
					);
				}),
				{ seed: SEED, numRuns: NUM_RUNS },
			);
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P18 findingIdentity is stable under message case",
		async () => {
			await fc.assert(
				fc.asyncProperty(RULE, RULE, message, (tool, rule, m) => {
					const a = findingIdentity({ tool, rule, message: m });
					const b = findingIdentity({ tool, rule, message: m.toUpperCase() });
					expect(a).toBe(b);
				}),
				{ seed: SEED, numRuns: NUM_RUNS },
			);
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P19 foldedFindingIdentity is idempotent under digit-run folding",
		async () => {
			await fc.assert(
				fc.asyncProperty(
					fc.tuple(
						RULE,
						fc.array(
							fc.record({ head: CITATION_HEAD, n: fc.nat({ max: 400 }) }),
							{ minLength: 0, maxLength: 3 },
						),
						wordRun,
					),
					([rule, citations, body]) => {
						const cited = citations
							.map((c) =>
								c.head === "line" ? `line ${c.n}` : `${c.head}:${c.n}`,
							)
							.join(" ");
						const m = `${cited} ${body}`.trim();
						const fold = (s: string): string => s.replace(/\d+/g, "#");
						expect(foldedFindingIdentity({ rule, message: fold(m) })).toBe(
							foldedFindingIdentity({ rule, message: m }),
						);
					},
				),
				{ seed: SEED, numRuns: NUM_RUNS },
			);
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P20 stableFindingId folds null, undefined and empty parts equal",
		async () => {
			await fc.assert(
				fc.asyncProperty(RULE, wordRun, (tool, body) => {
					const args = { cwd: "/repo", filePath: "/repo/src/a.ts" } as const;
					const withNull = stableFindingId("dd:", {
						...args,
						parts: [tool, null, body],
					});
					const withUndefined = stableFindingId("dd:", {
						...args,
						parts: [tool, undefined, body],
					});
					const withEmpty = stableFindingId("dd:", {
						...args,
						parts: [tool, "", body],
					});
					expect(withNull).toBe(withUndefined);
					expect(withNull).toBe(withEmpty);
					expect(withNull).toMatch(/^dd:[0-9a-f]{12}$/);
					expect(withNull.length).toBe(3 + FINDING_ID_HASH_LENGTH);
				}),
				{ seed: SEED, numRuns: NUM_RUNS },
			);
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P21 stableFindingId is invariant under normalized cwd/filePath spellings",
		async () => {
			await withPlatform("linux", async () => {
				await fc.assert(
					fc.asyncProperty(
						pathSpelling,
						pathSpelling,
						wordRun,
						(cwd, filePath, body) => {
							const base = stableFindingId("aw:", {
								cwd,
								filePath,
								parts: [body],
							});
							expect(base).toBe(
								stableFindingId("aw:", {
									cwd: normalizeMapKey(cwd),
									filePath,
									parts: [body],
								}),
							);
							expect(base).toBe(
								stableFindingId("aw:", {
									cwd,
									filePath: normalizeMapKey(filePath),
									parts: [body],
								}),
							);
						},
					),
					{ seed: SEED, numRuns: FS_NUM_RUNS },
				);
			});
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P22 relativeFile round-trips through the cwd for inside files",
		async () => {
			await withPlatform("linux", async () => {
				await fc.assert(
					fc.asyncProperty(
						fc.constantFrom(...existingTargets()),
						fc.constantFrom("/", "\\"),
						(target, sep) => {
							const rel = relativeFile(target, fixture.current!.root);
							expect(rel.startsWith("../")).toBe(false);
							expect(rel).not.toBe("..");
							const rejoined = `${fixture.current!.root.split(path.sep).join(sep)}${sep}${rel.split("/").join(sep)}`;
							expect(normalizeMapKey(rejoined)).toBe(normalizeMapKey(target));
						},
					),
					{ seed: SEED, numRuns: FS_NUM_RUNS },
				);
			});
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P23 withMessageIds ids are unique in one call and fold citation digits",
		async () => {
			await fc.assert(
				fc.asyncProperty(
					CITATION_HEAD,
					wordRun,
					fc.nat({ max: 400 }),
					(head, body, otherN) => {
						const mk = (n: number): { id: string; message: string } => ({
							id: "r",
							message:
								head === "line" ? `line ${n} ${body}` : `${head}:${n} ${body}`,
						});
						const three = withMessageIds([mk(1), mk(1), mk(2)]);
						expect(new Set(three.map((f) => f.id)).size).toBe(3);
						// Two single-finding calls whose messages differ only in the
						// cited line number produce the same id.
						const [a] = withMessageIds([mk(7)]);
						const [b] = withMessageIds([mk(otherN === 7 ? 8 : otherN)]);
						expect(a.id).toBe(b.id);
					},
				),
				{ seed: SEED, numRuns: NUM_RUNS },
			);
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P24 normalizeRuleId is idempotent",
		async () => {
			await fc.assert(
				fc.asyncProperty(
					fc.oneof(
						RULE,
						fc
							.tuple(
								fc.constantFrom("ast-grep", "shuck", "Pyright", "basedpyright"),
								RULE,
							)
							.map(([prefix, rule]) => `${prefix}:${rule}`),
						fc
							.tuple(RULE, fc.constantFrom("js", "ts", "yaml"))
							.map(([rule, suffix]) => `${rule}-${suffix}`),
					),
					(ruleId) => {
						expect(normalizeRuleId(normalizeRuleId(ruleId))).toBe(
							normalizeRuleId(ruleId),
						);
					},
				),
				{ seed: SEED, numRuns: NUM_RUNS },
			);
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P41 messageWithoutRulePrefix answers undefined for a missing rule, a non-opening message and an empty rest",
		async () => {
			await fc.assert(
				fc.asyncProperty(
					fc.option(RULE, { nil: null }),
					richMessage,
					(rule, m) => {
						if (rule === null) {
							expect(messageWithoutRulePrefix(m, undefined)).toBeUndefined();
							return;
						}
						const stripped = messageWithoutRulePrefix(m, rule);
						if (!m.startsWith(`[${rule}]`)) {
							expect(stripped).toBeUndefined();
						} else if (m.slice(rule.length + 2).trim() === "") {
							expect(stripped).toBeUndefined();
						} else {
							expect(stripped).toBeDefined();
							// And the alias folds back to the message it came from.
							expect(normalizeMessage(m)).toBe(
								normalizeMessage(`[${rule}] ${stripped}`),
							);
						}
					},
				),
				{ seed: SEED, numRuns: NUM_RUNS },
			);
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P42 relativeFile keys an outside file to its own absolute key",
		async () => {
			await withPlatform("linux", async () => {
				const root = fixture.current!.root;
				await fc.assert(
					fc.asyncProperty(
						pathSpelling.filter(
							(p) => p.startsWith("/") && !p.startsWith(root),
						),
						(p) => {
							expect(relativeFile(p, root)).toBe(normalizeMapKey(p));
						},
					),
					{ seed: SEED, numRuns: FS_NUM_RUNS },
				);
			});
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P43 normalizeLoggedPath normalizes exactly the fully-qualified spellings",
		async () => {
			await withPlatform("linux", async () => {
				await fc.assert(
					fc.asyncProperty(pathSpelling, (p) => {
						const fullyQualified =
							p.startsWith("/") ||
							/^[a-zA-Z]:[\\/]/.test(p) ||
							p.startsWith("\\\\");
						if (fullyQualified) {
							expect(normalizeLoggedPath(p)).toBe(normalizeMapKey(p));
						}
					}),
					{ seed: SEED, numRuns: NUM_RUNS },
				);
			});
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P44 findingClassOf refuses a ruleless finding",
		async () => {
			await fc.assert(
				fc.asyncProperty(
					fc.constantFrom("ruff", "oxlint", "lsp", "eslint", "tool-x"),
					(tool) => {
						expect(
							findingClassOf(classDiagnostic({ tool, rule: undefined })),
						).toBeUndefined();
					},
				),
				{ seed: SEED, numRuns: NUM_RUNS },
			);
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P30 retainRecordedFindings partitions the prior list without double-taking an observation",
		async () => {
			await fc.assert(
				fc.asyncProperty(retainedInputs, ({ prior, observed, options }) => {
					const { kept, retired } = retainRecordedFindings(
						prior,
						observed,
						options,
					);
					// Partition: every prior entry, exactly once, in one of the
					// two lists; retired holds prior entries only.
					expect(kept.length + retired.length).toBe(prior.length);
					const priorSet = new Set(prior);
					const retiredSet = new Set(retired);
					expect(retiredSet.size).toBe(retired.length);
					for (const r of retired) {
						expect(priorSet.has(r)).toBe(true);
					}
					// No observed finding is taken twice (by reference).
					const observedSet = new Set(observed);
					const taken = kept.filter((k) => observedSet.has(k));
					expect(new Set(taken).size).toBe(taken.length);
					// And no observed finding is retired: an observation keeps a
					// recorded finding, it never records one.
					for (const r of retired) {
						expect(observedSet.has(r)).toBe(false);
					}
				}),
				{ seed: SEED, numRuns: NUM_RUNS },
			);
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P31 a kept observed entry shares its predecessor's folded identity, at its line or by an ANY_POSITION prior of its line key",
		async () => {
			await fc.assert(
				fc.asyncProperty(retainedInputs, ({ prior, observed, options }) => {
					const { kept } = retainRecordedFindings(prior, observed, options);
					const observedSet = new Set(observed);
					for (const k of kept) {
						if (!observedSet.has(k)) continue;
						const sameIdentity = prior.filter(
							(p) => foldedFindingIdentity(p) === foldedFindingIdentity(k),
						);
						// Only a NUMERIC position matches by place (an undefined
						// position matches nothing, even an observed finding with
						// no line).
						const atLine = sameIdentity.some((p) => {
							const at = options.positionOf(p);
							return typeof at === "number" && at === k.line;
						});
						if (atLine) continue;
						// Otherwise an ANY_POSITION prior took it, and only that arm
						// consults the line keys (absent keys accept). A prior
						// matched by place may legitimately differ in raw message:
						// the digit fold equates them, so a line key is not a
						// property of every kept entry.
						const anywhere = sameIdentity.filter(
							(p) => options.positionOf(p) === ANY_POSITION,
						);
						expect(anywhere.length).toBeGreaterThan(0);
						expect(
							anywhere.some(
								(p) =>
									!options.lineKeys ||
									options.lineKeys.prior(p) === options.lineKeys.observed(k),
							),
						).toBe(true);
					}
				}),
				{ seed: SEED, numRuns: NUM_RUNS },
			);
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P32 a prior entry is retired only when keepUnobserved refuses it",
		async () => {
			await fc.assert(
				fc.asyncProperty(retainedInputs, ({ prior, observed, options }) => {
					const { kept, retired } = retainRecordedFindings(
						prior,
						observed,
						options,
					);
					const keptSet = new Set(kept);
					for (const r of retired) {
						expect(options.keepUnobserved(r)).toBe(false);
					}
					for (const p of prior) {
						if (keptSet.has(p) && observed.every((o) => o !== p)) {
							// A kept PRIOR entry that no observation took is an
							// unmatched survivor keepUnobserved accepted.
							expect(options.keepUnobserved(p)).toBe(true);
						}
					}
				}),
				{ seed: SEED, numRuns: NUM_RUNS },
			);
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P33 the class table shares one key per class across its tools and refuses every outside pair",
		async () => {
			await fc.assert(
				fc.asyncProperty(
					fc.record({
						member: fc.constantFrom(
							{ tool: "oxlint", rule: "no-unused-vars" },
							{ tool: "biome", rule: "lint/correctness/noUnusedVariables" },
							{ tool: "ruff", rule: "F841" },
							{ tool: "pyright", rule: "reportUnusedVariable" },
							{ tool: "lsp", rule: "Pyright:reportUnusedVariable" },
							{ tool: "lsp", rule: "basedpyright:reportUnusedVariable" },
							{ tool: "lsp", rule: "eslint:no-unused-vars" },
						),
						place: fc.record({
							line: optional(fc.nat({ max: 50 })),
							column: optional(fc.nat({ max: 20 })),
						}),
						file: fc.constantFrom("src/a.ts", "pkg/b.py"),
					}),
					({ member, place, file }) => {
						const d = classDiagnostic({ ...member, ...place, filePath: file });
						const isPyrightServer =
							member.tool === "lsp" &&
							/^(?:based)?[Pp]yright:/.test(String(member.rule));
						const isMember = member.tool !== "lsp" || isPyrightServer;
						if (!isMember) {
							expect(findingClassOf(d)).toBeUndefined();
							expect(findingClassKey(d)).toBeUndefined();
							return;
						}
						// Every tool's copy of the class lands on ONE key at the
						// same place: the oxlint spelling and the ruff spelling of
						// the same unused variable are one finding.
						for (const other of [
							{ tool: "oxlint", rule: "no-unused-vars" },
							{ tool: "biome", rule: "lint/correctness/noUnusedVariables" },
							{ tool: "ruff", rule: "F841" },
						] as const) {
							const otherKey = findingClassKey(
								classDiagnostic({ ...other, ...place, filePath: file }),
							);
							expect(otherKey).toBeDefined();
							expect(otherKey).toBe(findingClassKey(d));
						}
						// The tool and rule are not part of the key.
						expect(findingClassKey(d)).not.toContain(String(member.rule));
					},
				),
				{ seed: SEED, numRuns: FS_NUM_RUNS },
			);
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P34 withClassSeverity raises only a warning/none-tier member and passes the rest through as the same object",
		async () => {
			await fc.assert(
				fc.asyncProperty(
					fc.record({
						member: fc.boolean(),
						semantic: fc.constantFrom(
							"warning",
							"none",
							"error",
							"blocking",
							"fixed",
							"silent",
						),
						severity: fc.constantFrom("error", "warning", "info", "hint"),
						runnerFault: fc.boolean(),
					}),
					({ member, semantic, severity, runnerFault }) => {
						const d = classDiagnostic({
							tool: member ? "ruff" : "tool-x",
							rule: member ? "F841" : "rule-y",
							severity,
							semantic: semantic as Diagnostic["semantic"],
							runnerFault: runnerFault ? true : undefined,
						});
						const raised = withClassSeverity(d);
						if (
							runnerFault ||
							(semantic !== "warning" && semantic !== "none") ||
							!member
						) {
							// Everything else passes through as the SAME object.
							expect(raised).toBe(d);
						} else {
							expect(raised).not.toBe(d);
							expect(raised.severity).toBe("error");
							expect(raised.semantic).toBe("blocking");
							expect(raised.message).toBe(d.message);
						}
					},
				),
				{ seed: SEED, numRuns: NUM_RUNS },
			);
		},
		PROPERTY_TIMEOUT_MS,
	);

	it(
		"P35 normalizeRuleId strips one leading listed prefix and the suffixes, never a later prefix",
		async () => {
			await fc.assert(
				fc.asyncProperty(
					fc.record({
						prefix: fc.option(
							fc.constantFrom(
								"ast-grep",
								"shuck",
								"Pyright",
								"basedpyright",
								"eslint",
							),
							{ nil: null },
						),
						rule: RULE,
						suffix: fc.option(fc.constantFrom("js", "ts", "yaml", "py"), {
							nil: null,
						}),
					}),
					({ prefix, rule, suffix }) => {
						const parts: string[] = [];
						if (prefix) parts.push(`${prefix}:`);
						parts.push(rule);
						if (suffix) parts.push(`-${suffix}`);
						const id = parts.join("");
						const normalized = normalizeRuleId(id);
						// A listed prefix is stripped only when it LEADS; a prefix
						// that merely appears later keeps the id whole. The suffix
						// layer's own answer is DERIVED from the bare rule, never
						// mirrored from the shipped suffix set.
						// The suffix layer's answer for the composed tail is
						// DERIVED from the bare-rule call on that tail, never
						// mirrored from the shipped suffix set.
						const tail = suffix === null ? rule : `${rule}-${suffix}`;
						const bare = normalizeRuleId(tail);
						if (prefix === null) {
							// No prefix leads: the bare rule (with its own
							// suffix spellings).
							if (!suffix) expect(normalized).toBe(id);
						} else if (prefix === "eslint") {
							// An unlisted source keeps its prefix; only the suffix
							// layer runs.
							expect(normalized).toBe(`eslint:${bare}`);
						} else {
							expect(normalized).toBe(bare);
						}
						expect(normalized.length).toBeLessThanOrEqual(id.length);
						// Exactly ONE leading prefix is stripped, even when the id
						// repeats it.
						expect(normalizeRuleId(`ast-grep:ast-grep:${rule}`)).toBe(
							`ast-grep:${rule}`,
						);
						// Idempotence under the composed shapes.
						expect(normalizeRuleId(normalized)).toBe(normalized);
					},
				),
				{ seed: SEED, numRuns: NUM_RUNS },
			);
		},
		PROPERTY_TIMEOUT_MS,
	);
});

/** Build a minimal-but-valid Diagnostic for the class helpers. */
function classDiagnostic(
	override: Partial<Diagnostic> & { tool: string; rule?: string },
): Diagnostic {
	return {
		id: "d1",
		message: "unused value",
		filePath: "src/a.ts",
		line: 3,
		column: 5,
		severity: "warning",
		semantic: "warning",
		...override,
	};
}
