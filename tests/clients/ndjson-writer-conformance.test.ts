/**
 * #2505: every NDJSON log sink shares ONE writer (`clients/ndjson-logger.ts`)
 * so a rotation fix lands once, not as N hand-rolled copies that can drift
 * back out of sync (the single-source-of-truth rule). This is the positive
 * half of that guarantee — every module that LOOKS like an ndjson log sink
 * (the established `*-logger.ts` naming convention, plus the small set of
 * known non-suffix producers) actually delegates to `createNdjsonLogger`
 * rather than defining its own private write/rotate path — and the second
 * half of it: delegating is not enough, the delegation has to actually
 * CONFIGURE a bound. `maxBytes` is optional on the writer, so an unbounded
 * sink is a one-word omission away, and three of them (diagnostic-logger,
 * review-graph-logger, sessionstart-logger) shipped exactly that way while
 * this file only asserted the import.
 *
 * The negative half is the append census at the end (#6382):
 * `tests/clients/atomic-write-sweep.test.ts` clears whole files, so a second
 * append in an exempt file passed it, and two warning histories appended
 * synchronously with no bound. The census registers each append site. It reads
 * the append NAMES in any position (call, import, alias, destructure, string),
 * a computed member on an `fs` binding, and a literal append flag.
 *
 * The population is DERIVED from disk at test-run time (mechanical, not
 * hand-maintained) so a new `*-logger.ts` module is covered automatically —
 * but a derived population can also go vacuously green if a rename ever
 * drops every file out of the glob (catalog shape 7), so a floor on the
 * derived count guards against that.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "../support/atomic-write-scan.js";
import { clientSourceFiles } from "../support/session-state-scan.js";
import {
	assertNonEmptyScan,
	auditRegistry,
	codeMatches,
	lineOf,
	listSourceFiles,
	matchingCloseIndex,
	relativePosix,
	stableOccurrenceKey,
	stripSource,
} from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

/**
 * Loggers that write inside one project's data directory, not the machine log
 * directory. The #2516 redirect protects `~/.pi-lens`; these take a path the
 * caller built with `getProjectDataDir`.
 */
const PROJECT_DATA_LOGGERS: Readonly<Record<string, string>> = {
	"warning-history-log.ts":
		"per-project warning history: callers pass a getProjectDataDir path, and PILENS_DATA_DIR relocates it",
};

/** Every reviewed append outside the shared writer, and why it stays. */
const APPEND_SITES: Readonly<Record<string, string>> = {
	"clients/ndjson-logger.ts#writeQueueItemSync:2f712152":
		"the shared writer itself: the exit flush has to be synchronous",
	"clients/ndjson-logger.ts#writeQueueItemAsync:59d1908f":
		"the shared writer itself: the replay after a sync flush",
	"clients/ndjson-logger.ts#drainLoop:59d1908f":
		"the shared writer itself: the queued batch append",
	"clients/fix-worklog.ts#appendToWorklog:c97b3cde":
		"accepted in #6382: the worklog is a repair record that readWorklog reads back whole, and rotation would drop old repairs from it",
	"clients/project-changes.ts#appendProjectChange:cd904480":
		"the change log is sequence state, not a log: no production caller, tests only",
	"clients/project-changes.ts#appendProjectChangesAllocated:307209a6":
		"the change log is sequence state: the append runs inside withGenerationLockSync, so a queued write would let two processes allocate one seq",
	"clients/lsp/launch.ts#logSessionStart:87e0984c":
		"crash-adjacent: a hard launch failure would discard a queued line, so this one stays synchronous",
	"clients/dispatch/integration.ts#ensureSeedCopyExcluded:c48a2c27":
		"not a log: one pattern line in git's info/exclude, once per repository, and it must be there before the seed copy is written",
	"clients/dispatch/facts/try-catch-facts.ts#FS_PATTERN:87f79bde":
		"data, not a write: the regex a rule matches fs calls with",
	"clients/dispatch/rules/unsafe-boundary.ts#IO_EXACT_CALLEES:e523bac9":
		"data, not a write: the callee names a rule treats as I/O",
};

const APPEND_NEEDLES = [
	/\bappendFile(?:Sync)?\b/g,
	/\bO_APPEND\b/g,
	/\bflags?["']?\s*:\s*["'`]a/g,
	/\bopen(?:Sync)?\s*\([^;]*?,\s*["'`]a/g,
];
const FS_BINDING =
	/\bimport\s+(?:\w+\s*,\s*)?(?:\*\s+as\s+)?(\w+)\s+from\s*["'](?:node:)?fs(?:\/promises)?["']/g;

/** Every spelling of an append write in one source, keyed by its content. */
function appendSites(
	file: string,
	source: string,
): Array<{ key: string; detail: string }> {
	const code = stripSource(source, { strings: "keep" });
	const needles = [...APPEND_NEEDLES];
	for (const [, name] of code.matchAll(FS_BINDING))
		needles.push(
			new RegExp(`\\b${name}(?:\\.promises)?\\s*(?:\\?\\.)?\\[`, "g"),
		);
	const found = new Set(
		needles.flatMap((needle) =>
			[...code.matchAll(needle)].map((match) => lineOf(code, match.index)),
		),
	);
	const lines = source.split("\n");
	return [...found]
		.sort((a, b) => a - b)
		.map((line) => ({
			key: stableOccurrenceKey(file, lines, line - 1),
			detail: `${file}:${line}`,
		}));
}

const CREATE_LOGGER_IMPORT =
	/import\s*\{[^}]*\bcreateNdjsonLogger\b[^}]*\}\s*from\s*["']\.\/ndjson-logger\.js["']/;

export function hasCreateLoggerImport(source: string): boolean {
	return codeMatches(source, CREATE_LOGGER_IMPORT).length > 0;
}

/** Known ndjson producers that do not match the `*-logger.ts` naming shape. */
const KNOWN_NON_SUFFIX_PRODUCERS = [
	"extension-log.ts",
	"debug-handles.ts",
	"debug-heap.ts",
];

/** One `createNdjsonLogger(...)` call site found under `clients/`. */
interface LoggerCallSite {
	/** Path relative to `clients/`, forward slashes. */
	file: string;
	/** 1-based line of the call. */
	line: number;
	/** The whole call expression, parens balanced. */
	text: string;
}

function relativeToClients(absolute: string): string {
	return path
		.relative(path.join(repoRoot, "clients"), absolute)
		.split(path.sep)
		.join("/");
}

/**
 * Every `createNdjsonLogger(` call in one source file, with its full argument
 * list. Paren-balanced rather than line- or regex-delimited: the option object
 * spans several lines in most sinks and a single line in others, and a regex
 * that only matched one of those shapes would silently under-report the very
 * omission this scan exists to catch.
 */
function loggerCallSites(absolute: string): LoggerCallSite[] {
	const source = stripSource(fs.readFileSync(absolute, "utf8"), {
		strings: "blank",
	});
	const sites: LoggerCallSite[] = [];
	const call = /createNdjsonLogger\s*\(/g;
	let match = call.exec(source);
	while (match !== null) {
		const close = matchingCloseIndex(
			source,
			match.index + match[0].length - 1,
			"(",
			")",
		);
		// Unbalanced: the rest of the source, as the hand-rolled loop gave.
		const index = close === -1 ? source.length : close;
		sites.push({
			file: relativeToClients(absolute),
			line: source.slice(0, match.index).split("\n").length,
			text: source.slice(match.index, index + 1),
		});
		match = call.exec(source);
	}
	return sites;
}

function loggerModules(): string[] {
	return clientSourceFiles()
		.filter((file) => path.basename(file) !== "ndjson-logger.ts")
		.filter((file) => /-logger\.ts$/.test(path.basename(file)));
}

/**
 * Every `clients/` module that actually CALLS `createNdjsonLogger` — the
 * `*-logger.ts` naming population above PLUS the non-suffix producers (#2516,
 * refs #2506/#2511). This is the population the log-dir resolver conformance
 * test below screens, since it is exactly the set of modules that write into
 * one of the two machine-global roots the #2506 split created.
 */
function createLoggerCallerModules(): string[] {
	return clientSourceFiles()
		.filter((file) => path.basename(file) !== "ndjson-logger.ts")
		.filter((file) => hasCreateLoggerImport(fs.readFileSync(file, "utf8")));
}

describe("NDJSON writer conformance (#2505)", () => {
	it(
		"every *-logger.ts module (except ndjson-logger.ts itself) delegates to createNdjsonLogger",
		() => {
			const population = loggerModules();

			// Floor, not an exact count: a derived population that silently drops
			// to zero (e.g. after a mass rename) would make every assertion below
			// vacuously true. Currently 13 files match; keep some margin below
			// that so an unrelated future removal does not make this test flaky.
			assertNonEmptyScan(
				"clients/*-logger.ts population",
				population.length,
				10,
			);

			const violations = population
				.map((file) => ({
					file: relativeToClients(file),
					source: fs.readFileSync(file, "utf8"),
				}))
				.filter(({ source }) => !hasCreateLoggerImport(source))
				.map(({ file }) => file);

			expect(violations).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it("known non-suffix ndjson producers also delegate to createNdjsonLogger", () => {
		const clientsRoot = path.join(repoRoot, "clients");
		for (const name of KNOWN_NON_SUFFIX_PRODUCERS) {
			const source = fs.readFileSync(path.join(clientsRoot, name), "utf8");
			expect(
				hasCreateLoggerImport(source),
				`${name} should import createNdjsonLogger`,
			).toBe(true);
		}
	});

	it(
		"every createNdjsonLogger call site under clients/ configures a maxBytes bound",
		() => {
			const sites = clientSourceFiles()
				.filter((file) => path.basename(file) !== "ndjson-logger.ts")
				.flatMap((file) => loggerCallSites(file));

			assertNonEmptyScan(
				"clients/ createNdjsonLogger call sites",
				sites.length,
				12,
			);

			const unbounded = sites
				.filter((site) => !/\bmaxBytes\s*:/.test(site.text))
				.map((site) => `${site.file}:${site.line}`);

			// An unbounded sink is the #2505 defect itself: no size check runs on
			// the write path at all, so the file grows until the once-per-process
			// session-start sweep happens to look at it — which, in a long-lived
			// process (the warm MCP server), may be never.
			expect(unbounded).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"every createNdjsonLogger caller resolves its directory through getGlobalPiLensLogDir, never getGlobalPiLensDir (#2516)",
		() => {
			// #2506 split machine-global state into two resolvers:
			// `getGlobalPiLensDir()` for state a session must KEEP across restarts
			// (installed tools, the instance registry), and
			// `getGlobalPiLensLogDir()` for the log family, which alone gets the
			// per-worktree/tmpdir probe redirect. A new logger wired to the wrong
			// resolver silently loses that redirect and leaks straight into the
			// maintainer's real `~/.pi-lens` the moment it runs as an ad-hoc probe
			// — the exact #2506 shape, one module at a time. The population is
			// DERIVED (every `createNdjsonLogger` caller under `clients/`), so a new
			// logger is covered automatically without a hand-maintained list.
			const population = createLoggerCallerModules();

			assertNonEmptyScan(
				"clients/ createNdjsonLogger caller population",
				population.length,
				12,
			);

			const sources = population.map((file) => ({
				file: relativeToClients(file),
				source: fs.readFileSync(file, "utf8"),
			}));

			const wrongResolver = sources
				.filter(({ source }) =>
					/\bgetGlobalPiLensDir\s*\(/.test(
						stripSource(source, { strings: "blank" }),
					),
				)
				.map(({ file }) => file);
			expect(wrongResolver).toEqual([]);

			// #2516 round 2, F4: banning the WRONG resolver is only half the rule.
			// A logger that hand-rolls `path.join(os.homedir(), ".pi-lens")` — or
			// takes any other route to a log root — names neither resolver and
			// passed the ban above while missing the redirect entirely. Require the
			// RIGHT one positively, so the only way into this population is through
			// the seam that carries the redirect.
			const noResolver = sources
				.filter(({ file }) => !Object.hasOwn(PROJECT_DATA_LOGGERS, file))
				.filter(
					({ source }) =>
						!/\bgetGlobalPiLensLogDir\s*\(/.test(
							stripSource(source, { strings: "blank" }),
						),
				)
				.map(({ file }) => file);
			expect(noResolver).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"every append write in shipped source is the shared writer or a reviewed site (#6382)",
		() => {
			const files = [
				...["clients", "tools", "mcp"].flatMap((root) =>
					listSourceFiles(path.join(repoRoot, root), { skipTests: true }),
				),
				path.join(repoRoot, "index.ts"),
			];
			const audit = auditRegistry({
				sweepName: "append-write census",
				flagged: files.flatMap((file) =>
					appendSites(
						relativePosix(repoRoot, file),
						fs.readFileSync(file, "utf8"),
					),
				),
				registered: [],
				exemptions: APPEND_SITES,
				minFlagged: 8,
				scannedCount: files.length,
				minScanned: 400,
				remediation:
					"Write log rows through createNdjsonLogger (clients/ndjson-logger.ts). " +
					"Register the site in APPEND_SITES only when a queued write is wrong for it, and say why.",
			});
			expect(audit.problems).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it.each([
		["a direct call", 'fs.appendFileSync(p, "row");'],
		["a promise call", 'await fs.promises.appendFile(p, "row");'],
		["a renamed import", 'import { appendFileSync as w } from "node:fs";'],
		["an alias", "const w = fs.appendFileSync;"],
		["a destructure", "const { appendFileSync: w } = fs;"],
		["a bracket name", 'fs["appendFileSync"](p, "row");'],
		["a computed member", 'fs[name](p, "row");'],
		["a computed optional member", 'fs.promises?.[name](p, "row");'],
		["an append flag", 'fs.writeFileSync(p, "row", { flag: "a" });'],
		["an append stream", 'fs.createWriteStream(p, { flags: "a+" });'],
		["an append open", 'fs.openSync(path.join(p, "x"), "a");'],
		["an append constant", "fs.openSync(p, fs.constants.O_APPEND);"],
	])("the append census flags %s", (_form, line) => {
		const source = `import * as fs from "node:fs";\n${line}\n`;
		expect(appendSites("planted.ts", source).map((s) => s.detail)).toEqual([
			"planted.ts:2",
		]);
	});

	it("the append census ignores a comment and a plain write", () => {
		const source =
			'import * as fs from "node:fs";\n// fs.appendFileSync(p)\nfs.writeFileSync(p, "row");\n';
		expect(appendSites("planted.ts", source)).toEqual([]);
	});

	it("does not count a commented-out logger import", () => {
		expect(
			hasCreateLoggerImport(
				'// import { createNdjsonLogger } from "./ndjson-logger.js"\n',
			),
		).toBe(false);
		expect(
			hasCreateLoggerImport(
				'import { createNdjsonLogger } from "./ndjson-logger.js"\n',
			),
		).toBe(true);
		expect(
			hasCreateLoggerImport(
				"const prose = \"import { createNdjsonLogger } from './ndjson-logger.js'\";\n",
			),
		).toBe(false);
		expect(
			hasCreateLoggerImport(
				"const prose = `import { createNdjsonLogger } from './ndjson-logger.js'`;\n",
			),
		).toBe(false);
		expect(
			hasCreateLoggerImport(
				'// import { createNdjsonLogger } from "./ndjson-logger.js"\n' +
					"const prose = \"import { createNdjsonLogger } from './ndjson-logger.js'\";\n",
			),
		).toBe(false);
	});
});
