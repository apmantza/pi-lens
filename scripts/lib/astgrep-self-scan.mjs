// Shared core for the pi-lens self-scan (#1718). Split from
// scripts/run-astgrep-pi-lens.mjs so the scan logic is directly unit- and
// integration-testable (tests/support/astgrep-self-scan.test.ts) without
// shelling out to the CLI wrapper.
//
// The self-scan runs ONLY the ast-grep-rules catalog rules tagged
// `category: pi-lens-self-scan` in their YAML front matter -- the dogfooded
// recurring-defect-shape rules from #1158 (raw JSON store writes, win32
// path-qualification misuse, bare host-path ops inside a Windows-committed
// branch). The catalog also ships ~260 general-purpose product rules (the
// rules the LSP runs against END USERS' code); running that full set against
// pi-lens's own tree produces thousands of style-preference hits unrelated
// to this issue (no-any-type, no-non-null-assertion, ...) that would force
// either a silent mega-baseline or an unrelated style migration. The
// category tag is the single source of truth for "which rules are the
// self-scan's job" -- add the tag to a rule's YAML to opt it in, no parallel
// list to keep in sync (AGENTS.md single-source-of-truth rule).
//
// #4865: the same runner and baseline machinery also run the governance
// suite, `scripts/governance-rules/` (code-pattern checks over pi-lens's own
// tests that never ship to users). A suite is a directory with an sgconfig, a
// rule set and a baseline; `SUITES` below is the only list of them.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { safeSpawn } from "../../clients/safe-spawn.js";
import { escapeRegExp } from "../../clients/string-utils.js";
import { gitExecFileSync } from "./git-fixture-env.mjs";

const SELF_SCAN_CATEGORY = "pi-lens-self-scan";

/** A self-scan rule that declares `severity: info` is advisory (#3684): its
 * hits are reported but never gate and never enter the baseline. The rule's
 * own declared severity is the single source of truth -- no parallel list. */
const ADVISORY_SEVERITY = "info";

/**
 * The scan suites, keyed by `--suite` name.
 * - `self-scan`: the shipped catalog's rules tagged `category:
 *   pi-lens-self-scan`, baselined by `file:line` (the #1718 format).
 * - `governance` (#4865): every rule in `scripts/governance-rules/rules/`,
 *   nothing of which ships. Its baseline rows carry a reason each and are keyed
 *   by the finding's content, not its line, so an edit above a baselined member
 *   does not resurface it as new.
 */
export const SUITES = {
	"self-scan": {
		dir: ["rules", "ast-grep-rules"],
		sgConfig: ".sgconfig.yml",
		baseline: "self-scan-baseline.json",
		category: SELF_SCAN_CATEGORY,
		scanPaths: ["clients", "tests"],
		contentKeyed: false,
	},
	governance: {
		dir: ["scripts", "governance-rules"],
		sgConfig: "sgconfig.yml",
		baseline: "baseline.json",
		category: undefined,
		scanPaths: ["clients", "tests", "tools", "scripts", "mcp", "index.ts"],
		contentKeyed: true,
		reasonedIgnores: true,
	},
};

const DEFAULT_SUITE = SUITES["self-scan"];

/** The suite named `name`; throws on an unknown name (never falls back). */
export function suiteByName(name) {
	const suite = Object.hasOwn(SUITES, name) ? SUITES[name] : undefined;
	if (!suite) {
		throw new Error(
			`[astgrep-self-scan] unknown suite ${JSON.stringify(name)}; known: ${Object.keys(SUITES).join(", ")}`,
		);
	}
	return suite;
}

/** Repo root, derived from this file's own on-disk location -- never a
 * hardcoded machine path (the #1718 defect). */
export function repoRoot() {
	return path.resolve(fileURLToPath(import.meta.url), "..", "..", "..");
}

export function rulesDir(root = repoRoot(), suite = DEFAULT_SUITE) {
	return path.join(root, ...suite.dir, "rules");
}

function sgConfigPath(root = repoRoot(), suite = DEFAULT_SUITE) {
	return path.join(root, ...suite.dir, suite.sgConfig);
}

function baselinePath(root = repoRoot(), suite = DEFAULT_SUITE) {
	return path.join(root, ...suite.dir, suite.baseline);
}

function readYamlField(text, key) {
	const m = text.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
	return m ? m[1].trim().replace(/^['"]|['"]$/g, "") : undefined;
}

/** Reads `metadata.category`, the schema-documented location (see
 * rules/ast-grep-rules/rule-schema.json's `metadata` property) -- not a
 * bespoke top-level field. */
function readMetadataCategory(text) {
	const m = text.match(/^metadata:\s*\n((?:[ \t]+.*\n?)*)/m);
	if (!m) return undefined;
	const inner = m[1].match(/^[ \t]*category:\s*(.+)$/m);
	return inner ? inner[1].trim().replace(/^['"]|['"]$/g, "") : undefined;
}

/** Every rule ID whose YAML declares `metadata: { category: pi-lens-self-scan }`
 * (or, for a suite with no category, every rule in its directory).
 * Reads the rule files directly -- no hand-maintained parallel list. */
export function selfScanRuleIds(root = repoRoot(), suite = DEFAULT_SUITE) {
	const dir = rulesDir(root, suite);
	if (!fs.existsSync(dir)) {
		throw new Error(`[astgrep-self-scan] rules dir not found: ${dir}`);
	}
	const files = fs.readdirSync(dir).filter((f) => f.endsWith(".yml"));
	const ids = [];
	for (const file of files) {
		const text = fs.readFileSync(path.join(dir, file), "utf8");
		if (
			suite.category === undefined ||
			readMetadataCategory(text) === suite.category
		) {
			const id = readYamlField(text, "id");
			if (id) ids.push(id);
		}
	}
	return ids.sort((a, b) =>
		String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
	);
}

/**
 * The ast-grep CLI, run with `root` as its cwd. A relative search-path entry
 * (husky's pre-push hook prepends `node_modules/.bin`) resolves against the
 * child's cwd, `root`; the same entry resolved against this process's cwd
 * follows it, so a scan rooted outside the checkout still finds the CLI
 * instead of failing with ENOENT (#4865). The entry is rewritten under the key
 * the environment already uses.
 */
/**
 * Wall-clock bound for each ast-grep child (#6318). The CI `Ast-grep self-scan`
 * step (both suites) measured 4-9 s across 100 recent successful master shard
 * jobs (min 4 s, max 9 s, avg 6.32 s; tests/fixtures/astgrep-self-scan-ci-durations.json);
 * the issue's single scans took 4.2 s and 3.5 s. 60 s is about 6.7x the slowest
 * measured green step and 14x the slowest single scan. A scan that exceeds it
 * is killed and reported as a timeout, never a clean scan.
 */
export const SELF_SCAN_TIMEOUT_MS = 60_000;

async function spawnAstGrep(args, root, timeoutMs = SELF_SCAN_TIMEOUT_MS) {
	const env = { ...process.env };
	for (const key of Object.keys(env)) {
		if (key.toUpperCase() !== "PATH" || typeof env[key] !== "string") continue;
		env[key] = env[key]
			.split(path.delimiter)
			.flatMap((entry) =>
				entry && !path.isAbsolute(entry)
					? [entry, path.resolve(entry)]
					: [entry],
			)
			.join(path.delimiter);
	}
	// The governance scan parses production files through @ast-grep/napi, so
	// the process can hold several GB of native parse trees by the time a
	// following scan spawns ast-grep. Node's async spawn forks and copies that
	// address space (~6 s at 3.7 GB RSS); the sync spawn does not.
	return safeSpawn("ast-grep", args, {
		cwd: root,
		env,
		timeout: timeoutMs,
	});
}

/**
 * Runs the self-scan rule set (or an explicit `ruleIds` override, used by
 * the registered-or-fail fixture test) against `scanPaths` under `root`.
 *
 * Throws if the ast-grep CLI itself fails to spawn, or if `ruleIds` resolves
 * to an empty set -- an accidental empty rule set must fail loud, not read as
 * "clean scan, 0 findings" (AGENTS.md defect-shape 10).
 */
export async function runSelfScan({
	root = repoRoot(),
	suite = DEFAULT_SUITE,
	scanPaths = suite.scanPaths,
	ruleIds,
	timeoutMs = SELF_SCAN_TIMEOUT_MS,
	// Override hook for the wrapper-level failure test (#1729 review round):
	// point the scan at a broken/nonexistent sgconfig to prove the CLI
	// wrapper exits nonzero on a genuine scan failure, not just an untriaged
	// finding.
	sgConfigPath: sgConfigPathOverride,
} = {}) {
	const ids = ruleIds ?? selfScanRuleIds(root, suite);
	if (ids.length === 0) {
		throw new Error(
			`[astgrep-self-scan] no rules tagged category: ${suite.category ?? "(any)"} under ${rulesDir(root, suite)} -- nothing to run. If every self-scan rule was intentionally removed, delete this script and its CI wiring instead of letting it report a silent "clean" scan.`,
		);
	}
	const filterRegex = `^(${ids.map(escapeRegExp).join("|")})$`;
	const startedAt = Date.now();
	const result = await spawnAstGrep(
		[
			"scan",
			"-c",
			sgConfigPathOverride ?? sgConfigPath(root, suite),
			"--filter",
			filterRegex,
			...scanPaths,
			"--json=compact",
			"--inspect",
			"summary",
		],
		root,
		timeoutMs,
	);
	const elapsedMs = Date.now() - startedAt;
	const stderrText = result.stderr ?? "";
	if (result.failure === "timeout" || result.error?.code === "ETIMEDOUT") {
		throw new Error(
			`[astgrep-self-scan] ast-grep scan timed out after ${timeoutMs}ms (elapsed ${elapsedMs}ms) -- treating as a FAILED scan, not a clean one. stderr:\n${stderrText}`,
		);
	}
	if (result.error) {
		throw result.error;
	}
	if (result.signal) {
		throw new Error(
			`[astgrep-self-scan] ast-grep scan killed by signal: ${result.signal} -- treating as a FAILED scan, not a clean one. stderr:\n${stderrText}`,
		);
	}
	// ast-grep scan exits 1 only when the scan completed and found error-level
	// diagnostics; every other nonzero status is a CLI, config or rule error.
	// Status 1 is accepted only when the parsed output actually carries an
	// error-severity finding, so clean-looking partial output after a nonzero
	// exit never reads as a clean scan.
	if (result.status !== 0 && result.status !== 1) {
		throw new Error(
			`[astgrep-self-scan] ast-grep scan exited with status ${result.status ?? "unknown"} -- treating as a FAILED scan, not a clean one. stderr:\n${stderrText}`,
		);
	}

	const scannedMatch = stderrText.match(/scannedFileCount=(\d+)/);
	const effectiveRuleMatch = stderrText.match(/effectiveRuleCount=(\d+)/);

	// A genuinely clean scan still emits a literal `[]` on stdout (verified:
	// a 0-finding run over 369 files prints "[]", 3 bytes, exit 0) -- never
	// zero bytes. Zero bytes means ast-grep itself failed before it could
	// emit JSON (bad -c config path, malformed rule YAML, etc.), which
	// previously fell through silently as `findings = []`, indistinguishable
	// from a real clean scan. That must throw, not report "clean".
	const stdout = (result.stdout ?? "").trim();
	if (!stdout) {
		throw new Error(
			`[astgrep-self-scan] ast-grep produced no output (exit status ${result.status ?? "unknown"}) -- treating as a FAILED scan, not a clean one. stderr:\n${stderrText}`,
		);
	}
	let findings;
	try {
		findings = JSON.parse(stdout);
	} catch (e) {
		throw new Error(
			`[astgrep-self-scan] failed to parse ast-grep JSON output: ${e?.message ?? e}\nstdout:\n${stdout}`,
			{ cause: e },
		);
	}
	if (
		result.status === 1 &&
		!findings.some((finding) => finding.severity === "error")
	) {
		throw new Error(
			`[astgrep-self-scan] ast-grep scan exited with status 1 but reported no error-severity finding -- treating as a FAILED scan, not a clean one. stdout:\n${stdout}\nstderr:\n${stderrText}`,
		);
	}

	let allFindings = findings;
	if (
		suite === SUITES.governance &&
		ids.includes(TEST_ONLY_EXPORT_RULE_ID) &&
		scanPathsMayContainProductionSources(root, scanPaths)
	) {
		const napi = await import("@ast-grep/napi");
		allFindings = [
			...findings,
			...findTestOnlyAcquisitionFindings(root, scanPaths, napi),
		];
	}

	return {
		ruleIds: ids,
		findings: allFindings.filter((f) => f.severity !== ADVISORY_SEVERITY),
		advisoryFindings: allFindings.filter(
			(f) => f.severity === ADVISORY_SEVERITY,
		),
		// undefined (not 0) when ast-grep's --inspect output shape changes
		// underneath us -- an unparsed count must not silently read as
		// "scanned zero files" and trip the dead-scan guard for the wrong
		// reason.
		scannedFileCount: scannedMatch ? Number(scannedMatch[1]) : undefined,
		effectiveRuleCount: effectiveRuleMatch
			? Number(effectiveRuleMatch[1])
			: undefined,
		stderr: stderrText,
	};
}

const TEST_ONLY_EXPORT_RULE_ID = "no-production-test-only-export-import";
const TEST_ONLY_NAME = /_([A-Za-z0-9]+)ForTests/;
const PRODUCTION_ROOTS = ["clients", "tools", "scripts", "mcp"];
const SOURCE_EXTENSIONS = new Set([
	".ts",
	".tsx",
	".mts",
	".cts",
	".js",
	".jsx",
	".mjs",
	".cjs",
]);

/** Rows 22-26: read package metadata without running package lifecycles.
 * dist's bundles combine index.ts, clients/, tools/ and mcp/; those source
 * roots are always production scope below. Only the known bundle output
 * forms may bypass the literal tracked-file/directory mapping. */
function shippedManifestFileSet(root) {
	const fail = (reason) => {
		process.stderr.write(
			`[astgrep-self-scan] package.json scope failed (${reason}); fail closed: every file under clients/, tools/, mcp/, scripts/, index.ts is in scope.\n`,
		);
		return null;
	};
	let pkg;
	try {
		pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
	} catch (e) {
		return fail(`unreadable manifest: ${e?.message ?? e}`);
	}
	if (!Array.isArray(pkg?.files)) return fail("files is not an array");
	const files = new Set(["package.json", "README.md", "LICENSE"]);
	// npm also ships main and bin entry points even when files omits them.
	const alwaysShipped = [
		pkg.main,
		...(typeof pkg.bin === "string" ? [pkg.bin] : Object.values(pkg.bin ?? {})),
	].filter((value) => value !== undefined);
	for (const value of [...pkg.files, ...alwaysShipped]) {
		if (typeof value !== "string") return fail("non-string files entry");
		const entry = value.replace(/^\.\//, "").replace(/\/$/, "");
		if (
			entry === "dist/index.js" ||
			entry === "dist/chunk-*.js" ||
			/^dist\/mcp\/[a-z-]+\.js$/.test(entry) ||
			entry === "dist/workers" ||
			entry === "dist/probes"
		)
			continue;
		// Literal files and directories only; an unfamiliar pattern widens scope.
		if (
			!/^[a-zA-Z0-9_./-]+$/.test(entry) ||
			entry.startsWith("/") ||
			entry.split("/").some((part) => !part || part === "." || part === "..") ||
			!fs.existsSync(path.join(root, entry))
		)
			return fail(`unrecognized entry: ${value}`);
		files.add(entry);
	}
	return files;
}

const GENERATED_JS_SOURCE_EXTENSION = new Map([
	[".js", ".ts"],
	[".jsx", ".tsx"],
	[".mjs", ".mts"],
	[".cjs", ".cts"],
]);

function generatedSourceTwin(rel) {
	const ext = path.posix.extname(rel).toLowerCase();
	const sourceExt = GENERATED_JS_SOURCE_EXTENSION.get(ext);
	return sourceExt ? `${rel.slice(0, -ext.length)}${sourceExt}` : undefined;
}

/** Map shipped generated scripts to their tracked TypeScript sources.
 * A null manifest scope leaves every script in scope. */
function shippedScriptScope(root, shippedFiles, tracked) {
	if (shippedFiles === null) return null;
	const scope = new Set(shippedFiles);
	for (const listed of shippedFiles) {
		const source = generatedSourceTwin(listed);
		if (!source) continue;
		const isTracked =
			tracked === undefined
				? fs.existsSync(path.join(root, source))
				: tracked.has(source);
		if (isTracked) scope.add(source);
	}
	return scope;
}

function isProductionSourcePath(rel, shippedScope) {
	const normalized = rel.replace(/\\/g, "/");
	if (normalized === "index.ts") return true;
	if (normalized.startsWith("scripts/")) {
		if (shippedScope === null) return true;
		return [...shippedScope].some(
			(entry) => normalized === entry || normalized.startsWith(`${entry}/`),
		);
	}
	return ["clients", "tools", "mcp"].some((rootDir) =>
		normalized.startsWith(`${rootDir}/`),
	);
}

function mayContainProductionSources(rel) {
	if (!rel || rel === ".") return true;
	const normalized = rel.replace(/\\/g, "/");
	const first = normalized.split("/")[0];
	return PRODUCTION_ROOTS.includes(first) || normalized === "index.ts";
}

function collectProductionSourceFiles(root, scanPaths, shippedScope, tracked) {
	const files = [];
	const walk = (abs, rel) => {
		if (!mayContainProductionSources(rel)) return;
		let stat;
		try {
			stat = fs.statSync(abs);
		} catch {
			return;
		}
		if (stat.isDirectory()) {
			for (const entry of fs.readdirSync(abs)) {
				walk(path.join(abs, entry), rel ? `${rel}/${entry}` : entry);
			}
			return;
		}
		if (!stat.isFile()) return;
		const normalized = rel.replace(/\\/g, "/");
		if (
			isProductionSourcePath(normalized, shippedScope) &&
			SOURCE_EXTENSIONS.has(path.extname(normalized).toLowerCase())
		) {
			const twin = normalized.replace(/\.[cm]?jsx?$/, (ext) =>
				ext === ".jsx"
					? ".tsx"
					: ext === ".mjs"
						? ".mts"
						: ext === ".cjs"
							? ".cts"
							: ".ts",
			);
			// Row 19: skip a generated .js twin only when git does not track it.
			// A tracked .js is authoritative, and an unknown tracked set fails
			// closed to scanning it.
			if (
				twin !== normalized &&
				fs.existsSync(path.join(root, twin)) &&
				tracked !== undefined &&
				!tracked.has(normalized)
			) {
				return;
			}
			files.push({ abs, rel: normalized });
		}
	};
	for (const scanPath of scanPaths) {
		const abs = path.resolve(root, scanPath);
		const rel = path.relative(root, abs).replace(/\\/g, "/");

		walk(abs, rel === "." ? "" : rel);
	}
	return files;
}

function sourceLanguage(napi, filePath) {
	const ext = path.extname(filePath).toLowerCase();
	if (ext === ".tsx" || ext === ".jsx") return napi.Lang.Tsx;
	if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
		return napi.Lang.JavaScript;
	}
	return napi.Lang.TypeScript;
}

function parseSourceText(napi, filePath, text) {
	try {
		return napi.parse(sourceLanguage(napi, filePath), text).root();
	} catch {
		return undefined;
	}
}

function parseSourceFile(napi, filePath) {
	try {
		return parseSourceText(napi, filePath, fs.readFileSync(filePath, "utf8"));
	} catch {
		return undefined;
	}
}

function staticStringValue(node) {
	if (!node) return undefined;
	const kind = node.kind();
	if (kind === "string") {
		const raw = node.text();
		if (raw.startsWith('"')) {
			try {
				return JSON.parse(raw);
			} catch {
				return raw.slice(1, -1);
			}
		}
		return raw.slice(1, -1).replace(/\\(['\\])/g, "$1");
	}
	if (kind === "template_string") {
		if (
			node.children().some((child) => child.kind() === "template_substitution")
		) {
			return undefined;
		}
		return node
			.text()
			.slice(1, -1)
			.replace(/\\([`\\])/g, "$1");
	}
	if (kind === "parenthesized_expression") {
		return staticStringValue(node.children().find((child) => child.isNamed()));
	}
	return undefined;
}

/** Host global functions and constructors the row 29 loader gate exempts.
 * Fixed and checked in, rather than read from the running Node: the gate's
 * verdict must not change with the Node version running the scan. The gate
 * inspects call targets, so the set lists callable ECMAScript and Node host
 * globals; a non-callable global is never a call. The row 29 test asserts
 * each name is still a real global. An identifier absent from this set and
 * locally unbound stays a loader candidate (fail closed). */
export const HOST_GLOBALS = Object.freeze([
	"AbortController",
	"AbortSignal",
	"AggregateError",
	"Array",
	"ArrayBuffer",
	"BigInt",
	"BigInt64Array",
	"BigUint64Array",
	"Blob",
	"Boolean",
	"BroadcastChannel",
	"Buffer",
	"ByteLengthQueuingStrategy",
	"CompressionStream",
	"CountQueuingStrategy",
	"Crypto",
	"CryptoKey",
	"CustomEvent",
	"DOMException",
	"DataView",
	"Date",
	"DecompressionStream",
	"Error",
	"EvalError",
	"Event",
	"EventTarget",
	"File",
	"FinalizationRegistry",
	"Float32Array",
	"Float64Array",
	"FormData",
	"Function",
	"Headers",
	"Int16Array",
	"Int32Array",
	"Int8Array",
	"Iterator",
	"Map",
	"MessageChannel",
	"MessageEvent",
	"MessagePort",
	"Navigator",
	"Number",
	"Object",
	"Performance",
	"PerformanceEntry",
	"PerformanceMark",
	"PerformanceMeasure",
	"PerformanceObserver",
	"PerformanceObserverEntryList",
	"PerformanceResourceTiming",
	"Promise",
	"Proxy",
	"RangeError",
	"ReadableByteStreamController",
	"ReadableStream",
	"ReadableStreamBYOBReader",
	"ReadableStreamBYOBRequest",
	"ReadableStreamDefaultController",
	"ReadableStreamDefaultReader",
	"ReferenceError",
	"RegExp",
	"Request",
	"Response",
	"Set",
	"SharedArrayBuffer",
	"String",
	"SubtleCrypto",
	"Symbol",
	"SyntaxError",
	"TextDecoder",
	"TextDecoderStream",
	"TextEncoder",
	"TextEncoderStream",
	"TransformStream",
	"TransformStreamDefaultController",
	"TypeError",
	"URIError",
	"URL",
	"URLSearchParams",
	"Uint16Array",
	"Uint32Array",
	"Uint8Array",
	"Uint8ClampedArray",
	"WeakMap",
	"WeakRef",
	"WeakSet",
	"WebSocket",
	"WritableStream",
	"WritableStreamDefaultController",
	"WritableStreamDefaultWriter",
	"atob",
	"btoa",
	"clearImmediate",
	"clearInterval",
	"clearTimeout",
	"decodeURI",
	"decodeURIComponent",
	"encodeURI",
	"encodeURIComponent",
	"escape",
	"eval",
	"fetch",
	"isFinite",
	"isNaN",
	"parseFloat",
	"parseInt",
	"queueMicrotask",
	"setImmediate",
	"setInterval",
	"setTimeout",
	"structuredClone",
	"unescape",
]);
/** Row 29: every binding the file declares as a value (imports, local
 * declarations, destructured parameters and catch bindings) plus the fixed
 * host globals above. A bare call to anything else -- an unresolved free
 * identifier or a simple function parameter -- is a loader the scan cannot
 * identify, so its argument must be ONE string literal; every other expression
 * is a hit. No composition or path spelling is evaluated. */
function collectResolvedCallees(fileRoot) {
	const resolved = new Set(HOST_GLOBALS);
	resolved.add("arguments");
	const addPattern = (node) => {
		if (!node) return;
		if (
			node.kind() === "identifier" ||
			node.kind() === "shorthand_property_identifier_pattern" ||
			node.kind() === "shorthand_property_identifier"
		) {
			resolved.add(node.text());
			return;
		}
		if (node.kind() === "for_in_statement" || node.kind() === "for_statement") {
			for (const child of node.children()) {
				if (child.kind() === "identifier") resolved.add(child.text());
			}
		}
		for (const child of node.children()) addPattern(child);
	};
	const paramIdentifier = (param) => {
		if (!param) return;
		addPattern(param);
	};
	for (const stmt of fileRoot.children()) {
		if (stmt.kind() === "import_statement") {
			const visitImport = (node) => {
				if (node.kind() === "identifier") resolved.add(node.text());
				for (const child of node.children()) visitImport(child);
			};
			visitImport(stmt);
			continue;
		}
		if (
			stmt.kind() === "function_declaration" ||
			stmt.kind() === "generator_function_declaration" ||
			stmt.kind() === "class_declaration"
		) {
			const name = stmt.field("name")?.text();
			if (name) resolved.add(name);
		}
	}
	walkNodes(fileRoot, (node) => {
		if (node.kind() === "variable_declarator") {
			addPattern(node.field("name"));
			return;
		}
		if (
			node.kind() === "function_declaration" ||
			node.kind() === "generator_function_declaration" ||
			node.kind() === "class_declaration"
		) {
			const name = node.field("name")?.text();
			if (name) resolved.add(name);
			return;
		}
		if (node.kind() === "catch_clause") {
			const param = node
				.children()
				.find((child) => child.kind() === "catch_clause_parameter");
			if (param) addPattern(param);
			return;
		}
		if (node.kind() === "formal_parameters") {
			for (const param of node.children()) {
				if (!param.isNamed()) continue;
				if (
					param.kind() === "required_parameter" ||
					param.kind() === "optional_parameter"
				) {
					const pattern = param.children().find((child) => child.isNamed());
					if (pattern) paramIdentifier(pattern);
				} else {
					paramIdentifier(param);
				}
			}
			return;
		}
		if (node.kind() === "arrow_function") {
			const first = node.children().find((child) => child.isNamed());
			if (first?.kind() === "identifier") resolved.add(first.text());
			return;
		}
		if (node.kind() === "for_in_statement") {
			for (const child of node.children()) {
				if (child.kind() === "identifier") resolved.add(child.text());
			}
		}
	});
	return resolved;
}

function isStringLiteral(node) {
	if (!node) return false;
	if (node.kind() === "string") return true;
	return (
		node.kind() === "template_string" &&
		!node.children().some((child) => child.kind() === "template_substitution")
	);
}

function isKnownNonLoaderCall(node, resolvedCallees) {
	const fn = node.field("function");
	if (!fn || fn.kind() !== "identifier") return true;
	const name = fn.text();
	if (name === "require" || name === "import") return true;
	return resolvedCallees.has(name);
}

function isRelativeSpecifier(specifier) {
	return (
		specifier.startsWith("./") ||
		specifier.startsWith("../") ||
		specifier === "." ||
		specifier === ".."
	);
}

function resolveRelativeSource(fromFile, specifier) {
	const clean = specifier.split(/[?#]/, 1)[0];
	const base = path.resolve(path.dirname(fromFile), clean);
	const candidates = [];
	const add = (candidate) => {
		if (!candidates.includes(candidate)) candidates.push(candidate);
	};
	add(base);
	const ext = path.extname(base).toLowerCase();
	if ([".js", ".mjs", ".cjs", ".jsx"].includes(ext)) {
		const stem = base.slice(0, -ext.length);
		for (const replacement of [
			".ts",
			".tsx",
			".mts",
			".cts",
			".js",
			".jsx",
			".mjs",
			".cjs",
		]) {
			add(stem + replacement);
		}
	} else if (![".ts", ".tsx", ".mts", ".cts"].includes(ext)) {
		for (const replacement of [
			".ts",
			".tsx",
			".mts",
			".cts",
			".js",
			".jsx",
			".mjs",
			".cjs",
		]) {
			add(base + replacement);
			add(path.join(base, `index${replacement}`));
		}
	}
	for (const candidate of candidates) {
		try {
			if (fs.statSync(candidate).isFile()) return candidate;
		} catch {
			// try the next extension mapping
		}
	}
	return undefined;
}

function descendantsOfKind(root, kind) {
	const out = [];
	const visit = (node) => {
		for (const child of node.children()) {
			if (child.kind() === kind) out.push(child);
			visit(child);
		}
	};
	visit(root);
	return out;
}

function walkNodes(root, visit) {
	for (const child of root.children()) {
		visit(child);
		walkNodes(child, visit);
	}
}

function exportedDeclarationNames(exportStatement) {
	const names = [];
	for (const child of exportStatement.children()) {
		if (
			child.kind() === "function_declaration" ||
			child.kind() === "class_declaration"
		) {
			const nameNode = child.field("name");
			if (nameNode && TEST_ONLY_NAME.test(nameNode.text())) {
				names.push(nameNode.text());
			}
			continue;
		}
		if (
			child.kind() === "lexical_declaration" ||
			child.kind() === "variable_declaration"
		) {
			for (const declarator of descendantsOfKind(
				child,
				"variable_declarator",
			)) {
				const nameNode = declarator.field("name");
				if (
					nameNode &&
					nameNode.kind() === "identifier" &&
					TEST_ONLY_NAME.test(nameNode.text())
				) {
					names.push(nameNode.text());
				}
			}
		}
	}
	return names;
}

function hookExportSummary(absFile, napi, state) {
	if (state.cache.has(absFile)) return state.cache.get(absFile);
	if (state.visiting.has(absFile)) return { hooks: new Set(), ordinary: false };
	state.visiting.add(absFile);
	const hooks = new Set();
	let ordinary = false;
	try {
		const root = parseSourceFile(napi, absFile);
		if (!root) {
			hooks.add("__unresolved__");
			return { hooks, ordinary };
		}
		const importedHookLocals = new Set();
		const top = root.children();
		for (const stmt of top) {
			if (stmt.kind() !== "import_statement") continue;
			for (const spec of descendantsOfKind(stmt, "import_specifier")) {
				const imported = spec.field("name")?.text() ?? "";
				const local = spec.field("alias")?.text() ?? imported;
				if (TEST_ONLY_NAME.test(imported) || TEST_ONLY_NAME.test(local)) {
					importedHookLocals.add(local);
				}
			}
		}
		for (const stmt of top) {
			if (stmt.kind() !== "export_statement") continue;
			const hasDefault = stmt
				.children()
				.some((child) => child.kind() === "default");
			const clause = stmt
				.children()
				.find((child) => child.kind() === "export_clause");
			const source = staticStringValue(stmt.field("source"));
			const relativeSource = source && isRelativeSpecifier(source);
			const target = relativeSource
				? resolveRelativeSource(absFile, source)
				: undefined;
			const targetSummary = target
				? hookExportSummary(target, napi, state)
				: undefined;
			if (clause) {
				for (const spec of descendantsOfKind(clause, "export_specifier")) {
					const localName = spec.field("name")?.text() ?? spec.text();
					const exportedName = spec.field("alias")?.text() ?? localName;
					if (
						TEST_ONLY_NAME.test(localName) ||
						TEST_ONLY_NAME.test(exportedName)
					) {
						hooks.add(exportedName);
					} else if (source) {
						if (targetSummary?.hooks.has(localName)) {
							hooks.add(exportedName);
						} else {
							ordinary = true;
						}
					} else if (importedHookLocals.has(localName)) {
						hooks.add(exportedName);
					} else {
						ordinary = true;
					}
				}
				continue;
			}
			if (source) {
				if (!relativeSource || !targetSummary) {
					ordinary = true;
					continue;
				}
				const namespaceExport = stmt
					.children()
					.find((child) => child.kind() === "namespace_export");
				if (namespaceExport) {
					const binding = namespaceExport
						.children()
						.find((child) => child.kind() === "identifier");
					if (targetSummary.hooks.size > 0) {
						hooks.add(binding?.text() ?? "__namespace__");
					}
					ordinary = true;
				} else {
					for (const name of targetSummary.hooks) {
						if (name !== "default") hooks.add(name);
					}
					if (targetSummary.ordinary) ordinary = true;
				}
				continue;
			}
			const declared = exportedDeclarationNames(stmt);
			if (hasDefault) {
				if (declared.length > 0 || TEST_ONLY_NAME.test(stmt.text())) {
					hooks.add("default");
				} else {
					ordinary = true;
				}
			} else if (declared.length > 0) {
				for (const name of declared) hooks.add(name);
			} else {
				ordinary = true;
			}
		}
	} finally {
		state.visiting.delete(absFile);
	}
	const summary = { hooks, ordinary };
	state.cache.set(absFile, summary);
	return summary;
}

function sameNode(a, b) {
	if (!a || !b) return false;
	const ar = a.range();
	const br = b.range();
	return ar.start.index === br.start.index && ar.end.index === br.end.index;
}

function nodeContainsRange(outer, inner) {
	const or = outer.range();
	const ir = inner.range();
	return or.start.index <= ir.start.index && or.end.index >= ir.end.index;
}

/** True when a dynamic import()/require() call sits in a TypeScript type
 * position (`typeof import(...)`, `x: import(...).T`, `x as import(...).T`)
 * and so acquires no runtime binding. */
function isTypePosition(node) {
	let current = node;
	let parent = node.parent();
	while (parent) {
		const kind = parent.kind();
		if (
			kind === "type_annotation" ||
			kind === "type_query" ||
			kind === "type_arguments" ||
			kind === "type_alias_declaration" ||
			kind === "interface_declaration" ||
			kind === "type_parameter" ||
			kind === "type_parameters" ||
			kind === "extends_type_clause" ||
			kind === "implements_clause"
		) {
			return true;
		}
		if (kind === "as_expression" || kind === "satisfies_expression") {
			const first = parent.children().find((child) => child.isNamed());
			if (!first || !nodeContainsRange(first, current)) return true;
		}
		current = parent;
		parent = current.parent();
	}
	return false;
}

function unwrapParenthesized(node) {
	let current = node;
	let parent = current.parent();
	while (parent && parent.kind() === "parenthesized_expression") {
		current = parent;
		parent = current.parent();
	}
	return { node: current, parent };
}

function staticObjectPattern(pattern) {
	for (const child of pattern.children()) {
		const kind = child.kind();
		if (kind.includes("rest") || kind.includes("spread")) return false;
		if (kind === "shorthand_property_identifier_pattern") continue;
		if (kind === "object_assignment_pattern") {
			const key = child.field("key") ?? child.field("left");
			if (
				key &&
				(key.kind() === "identifier" ||
					key.kind() === "property_identifier" ||
					staticStringValue(key) !== undefined)
			) {
				continue;
			}
			return false;
		}
		if (kind === "pair_pattern") {
			const key = child.field("key");
			if (
				key &&
				(key.kind() === "identifier" ||
					key.kind() === "property_identifier" ||
					staticStringValue(key) !== undefined)
			) {
				continue;
			}
			return false;
		}
	}
	return true;
}

const NODE_MODULE_SPECIFIERS = new Set(["module", "node:module"]);

function isNodeModuleSpecifier(specifier) {
	return specifier !== undefined && NODE_MODULE_SPECIFIERS.has(specifier);
}

function nodeRangeKey(node) {
	const range = node.range();
	return `${range.start.index}:${range.end.index}`;
}

/** The smallest enclosing declaration/statement, so a baseline signature binds
 * to the construct that contains a bare `require` alias, not its identifier
 * text alone (CodeRabbit: an alias with the same `require` text could reuse
 * another declaration's exemption). */
function enclosingDeclaration(node) {
	let current = node;
	while (current) {
		const kind = current.kind();
		if (
			kind.endsWith("_statement") ||
			kind === "lexical_declaration" ||
			kind === "variable_declaration"
		) {
			return current;
		}
		current = current.parent();
	}
	return node;
}

function firstNamedChild(node) {
	return node?.children().find((child) => child.isNamed());
}

function unparenthesized(node) {
	let current = node;
	while (current?.kind() === "parenthesized_expression") {
		current = firstNamedChild(current);
	}
	return current;
}

/** Row 17: an expression yielding Node's `module` namespace -- a namespace or
 * default import binding, a literal require()/import() of the builtin, or a
 * binding to either. */
function isNodeModuleNamespaceNode(node, namespaceBindings) {
	const target = unparenthesized(node);
	if (!target) return false;
	if (target.kind() === "identifier" && namespaceBindings.has(target.text())) {
		return true;
	}
	if (target.kind() === "await_expression") {
		return isNodeModuleNamespaceNode(
			firstNamedChild(target),
			namespaceBindings,
		);
	}
	if (target.kind() !== "call_expression") return false;
	const fn = target.field("function");
	if (!fn) return false;
	const specifier = staticStringValue(
		firstNamedChild(target.field("arguments")),
	);
	if (!isNodeModuleSpecifier(specifier)) return false;
	return (
		(fn.kind() === "identifier" && fn.text() === "require") ||
		fn.kind() === "import"
	);
}

function createRequireMemberKey(node) {
	if (node.kind() === "member_expression") {
		const property = node.field("property");
		return property?.kind() === "property_identifier" &&
			property.text() === "createRequire"
			? "createRequire"
			: undefined;
	}
	if (node.kind() === "subscript_expression") {
		return staticStringValue(node.field("index")) === "createRequire"
			? "createRequire"
			: undefined;
	}
	return undefined;
}

function isCreateRequireMemberOnModule(node, namespaceBindings) {
	if (!node || createRequireMemberKey(node) === undefined) return false;
	return isNodeModuleNamespaceNode(node.field("object"), namespaceBindings);
}

/** Row 17: the local names bound to node:module's `createRequire` export and
 * to the node:module namespace, resolved from the module specifier -- never
 * from the local identifier text -- plus the declaration nodes themselves. */
function collectCreateRequireBindings(fileRoot) {
	const createRequireBindings = new Set();
	const namespaceBindings = new Set();
	const declarationRanges = new Set();
	const markDeclaration = (node) => {
		if (node) declarationRanges.add(nodeRangeKey(node));
	};

	for (const stmt of fileRoot.children()) {
		if (stmt.kind() !== "import_statement") continue;
		if (stmt.children().some((child) => child.kind() === "type")) continue;
		if (!isNodeModuleSpecifier(staticStringValue(stmt.field("source")))) {
			continue;
		}
		const clause = stmt
			.children()
			.find((child) => child.kind() === "import_clause");
		if (!clause) continue;
		for (const importSpec of descendantsOfKind(clause, "import_specifier")) {
			const imported = importSpec.field("name")?.text() ?? "";
			const local = importSpec.field("alias")?.text() ?? imported;
			if (imported === "createRequire") {
				createRequireBindings.add(local);
				markDeclaration(importSpec.field("name"));
				markDeclaration(importSpec.field("alias"));
			}
		}
		for (const namespaceImport of descendantsOfKind(
			clause,
			"namespace_import",
		)) {
			const local = firstNamedChild(namespaceImport);
			if (local?.kind() === "identifier") namespaceBindings.add(local.text());
		}
		const defaultImport = clause
			.children()
			.find((child) => child.kind() === "identifier");
		if (defaultImport) namespaceBindings.add(defaultImport.text());
	}

	let changed = true;
	while (changed) {
		changed = false;
		walkNodes(fileRoot, (node) => {
			if (node.kind() !== "variable_declarator") return;
			const name = node.field("name");
			const value = node.field("value");
			if (!name || !value) return;
			if (name.kind() === "identifier") {
				if (isNodeModuleNamespaceNode(value, namespaceBindings)) {
					if (!namespaceBindings.has(name.text())) {
						namespaceBindings.add(name.text());
						changed = true;
					}
				} else if (isCreateRequireMemberOnModule(value, namespaceBindings)) {
					if (!createRequireBindings.has(name.text())) {
						createRequireBindings.add(name.text());
						markDeclaration(name);
						changed = true;
					}
				}
				return;
			}
			if (
				name.kind() !== "object_pattern" ||
				!isNodeModuleNamespaceNode(value, namespaceBindings)
			) {
				return;
			}
			for (const child of name.children()) {
				if (!child.isNamed()) continue;
				if (
					child.kind() === "shorthand_property_identifier_pattern" &&
					child.text() === "createRequire"
				) {
					if (!createRequireBindings.has("createRequire")) {
						createRequireBindings.add("createRequire");
						changed = true;
					}
					markDeclaration(child);
					continue;
				}
				if (child.kind() !== "pair_pattern") continue;
				const key = child.field("key");
				const keyName =
					key?.kind() === "identifier" || key?.kind() === "property_identifier"
						? key.text()
						: staticStringValue(key);
				if (keyName !== "createRequire") continue;
				const local = child.field("value");
				if (local?.kind() === "identifier") {
					if (!createRequireBindings.has(local.text())) {
						createRequireBindings.add(local.text());
						changed = true;
					}
					markDeclaration(local);
				}
				markDeclaration(key);
			}
		});
	}

	return { createRequireBindings, namespaceBindings, declarationRanges };
}

/** Rows 4 and 5 of the acquisition state table: a literal dynamic
 * import()/require() result is acquired only by destructuring static keys
 * (row 4) or reading one static non-computed member (row 5). Every other use
 * is refused (row 6). */
function dynamicAcquisitionForm(call, isImport) {
	let valueNode;
	if (isImport) {
		let awaitedOperand = call;
		let parent = awaitedOperand.parent();
		while (parent && parent.kind() === "parenthesized_expression") {
			awaitedOperand = parent;
			parent = awaitedOperand.parent();
		}
		if (!parent || parent.kind() !== "await_expression") return "other";
		valueNode = parent;
	} else {
		valueNode = call;
	}
	const unwrapped = unwrapParenthesized(valueNode);
	valueNode = unwrapped.node;
	const consumer = unwrapped.parent;
	if (!consumer) return "other";
	if (consumer.kind() === "member_expression") {
		const object = consumer.field("object");
		const property = consumer.field("property");
		if (
			object &&
			sameNode(object, valueNode) &&
			property &&
			property.kind() === "property_identifier"
		) {
			return "member";
		}
		return "other";
	}
	if (consumer.kind() === "variable_declarator") {
		const value = consumer.field("value");
		const name = consumer.field("name");
		if (
			value &&
			sameNode(value, valueNode) &&
			name &&
			name.kind() === "object_pattern" &&
			staticObjectPattern(name)
		) {
			return "destructure";
		}
		return "other";
	}
	if (consumer.kind() === "assignment_expression") {
		const right = consumer.field("right");
		const left = consumer.field("left");
		const innerLeft =
			left && left.kind() === "parenthesized_expression"
				? left.children().find((child) => child.isNamed())
				: left;
		if (
			right &&
			sameNode(right, valueNode) &&
			innerLeft &&
			innerLeft.kind() === "object_pattern" &&
			staticObjectPattern(innerLeft)
		) {
			return "destructure";
		}
		return "other";
	}
	return "other";
}

/** Row 12: a test-only hook may only be a named export. Returns the default
 * export statement that declares or re-exports one, else undefined. */
function defaultHookExportViolation(stmt, absFile, napi, state) {
	const clause = stmt
		.children()
		.find((child) => child.kind() === "export_clause");
	const source = staticStringValue(stmt.field("source"));
	const target =
		source && isRelativeSpecifier(source)
			? resolveRelativeSource(absFile, source)
			: undefined;
	const targetSummary = target
		? hookExportSummary(target, napi, state)
		: undefined;
	if (clause) {
		for (const spec of descendantsOfKind(clause, "export_specifier")) {
			const localName = spec.field("name")?.text() ?? spec.text();
			const exportedName = spec.field("alias")?.text() ?? localName;
			if (exportedName !== "default") continue;
			if (TEST_ONLY_NAME.test(localName) || TEST_ONLY_NAME.test(exportedName))
				return true;
			if (targetSummary?.hooks.has(localName)) return true;
		}
		return false;
	}
	const hasDefault = stmt
		.children()
		.some((child) => child.kind() === "default");
	return hasDefault && TEST_ONLY_NAME.test(stmt.text());
}

function scanTouchesScripts(root, scanPaths) {
	return scanPaths.some((scanPath) => {
		const rel = path
			.relative(root, path.resolve(root, scanPath))
			.replace(/\\/g, "/");
		return !rel || rel === "scripts" || rel.startsWith("scripts/");
	});
}

function scanPathsMayContainProductionSources(root, scanPaths) {
	return scanPaths.some((scanPath) => {
		const rel = path
			.relative(root, path.resolve(root, scanPath))
			.replace(/\\/g, "/");
		return mayContainProductionSources(rel === "." ? "" : rel);
	});
}

function findTestOnlyAcquisitionFindings(root, scanPaths, napi) {
	if (!scanPathsMayContainProductionSources(root, scanPaths)) return [];
	const tracked = trackedSelfScanFileSet(root, [
		"clients",
		"tools",
		"scripts",
		"mcp",
		"index.ts",
	]);
	const shippedScope = scanTouchesScripts(root, scanPaths)
		? shippedScriptScope(root, shippedManifestFileSet(root), tracked)
		: new Set();
	const files = collectProductionSourceFiles(
		root,
		scanPaths,
		shippedScope,
		tracked,
	);
	const state = { cache: new Map(), visiting: new Set() };
	const findings = [];
	const pushFinding = (rel, node, message) => {
		const range = node.range();
		const text = node.text();
		findings.push({
			ruleId: TEST_ONLY_EXPORT_RULE_ID,
			file: rel,
			range: {
				byteOffset: {
					start: range.start.index ?? 0,
					end: range.end.index ?? 0,
				},
				start: { line: range.start.line, column: range.start.column },
				end: { line: range.end.line, column: range.end.column },
			},
			lines: text.split("\n")[0].trim(),
			text,
			message,
			severity: "error",
		});
	};
	for (const { abs, rel } of files) {
		const sourceText = fs.readFileSync(abs, "utf8");
		const mayAcquire =
			/\b(?:import|export|require|createRequire)\b|["'`]\.\.?\//.test(
				sourceText,
			);
		if (!mayAcquire) continue;
		const fileRoot = parseSourceText(napi, abs, sourceText);
		if (!fileRoot) continue;
		const { createRequireBindings, namespaceBindings, declarationRanges } =
			collectCreateRequireBindings(fileRoot);
		const handledStrings = new Set();
		const markString = (node) => {
			if (!node) return;
			const range = node.range();
			handledStrings.add(`${range.start.index}:${range.end.index}`);
		};
		for (const stmt of fileRoot.children()) {
			if (stmt.kind() === "export_statement") {
				const source = staticStringValue(stmt.field("source"));
				if (isNodeModuleSpecifier(source)) {
					const clause = stmt
						.children()
						.find((child) => child.kind() === "export_clause");
					let forwardsCreateRequire = !clause;
					if (clause) {
						for (const spec of descendantsOfKind(clause, "export_specifier")) {
							const imported = spec.field("name")?.text() ?? spec.text();
							if (imported === "createRequire") forwardsCreateRequire = true;
						}
					}
					if (forwardsCreateRequire) {
						pushFinding(
							rel,
							stmt,
							"Re-export of node:module createRequire is refused in production scope (row 17).",
						);
					}
				}
				if (defaultHookExportViolation(stmt, abs, napi, state)) {
					pushFinding(
						rel,
						stmt,
						"Default export of a test-only hook is refused; export the hook by name only.",
					);
				}
				markString(stmt.field("source"));
				continue;
			}
			if (stmt.kind() !== "import_statement") continue;
			markString(stmt.field("source"));
			const spec = staticStringValue(stmt.field("source"));
			if (spec === undefined || !isRelativeSpecifier(spec)) continue;
			const clause = stmt
				.children()
				.find((child) => child.kind() === "import_clause");
			if (!clause) continue;
			const hasNamespace =
				descendantsOfKind(clause, "namespace_import").length > 0;
			const hasDefault =
				clause.children().some((child) => child.kind() === "identifier") ||
				descendantsOfKind(clause, "import_specifier").some(
					(specNode) => specNode.field("name")?.text() === "default",
				);
			if (!hasNamespace && !hasDefault) continue;
			const target = resolveRelativeSource(abs, spec);
			if (!target) {
				pushFinding(
					rel,
					stmt,
					"Static import with a literal relative specifier that resolves to no file in the tree is refused as unrecognized.",
				);
				continue;
			}
			const summary = hookExportSummary(target, napi, state);
			if (summary.hooks.size > 0) {
				pushFinding(
					rel,
					stmt,
					"Static namespace or default import of a relative module that exports a test-only hook is refused.",
				);
			}
		}
		walkNodes(fileRoot, (node) => {
			if (node.kind() === "identifier") {
				const identifierText = node.text();
				if (
					createRequireBindings.size > 0 &&
					createRequireBindings.has(identifierText) &&
					!declarationRanges.has(nodeRangeKey(node)) &&
					!isTypePosition(node)
				) {
					const parent = node.parent();
					const isCallee =
						parent?.kind() === "call_expression" &&
						sameNode(parent.field("function"), node);
					pushFinding(
						rel,
						isCallee ? parent : node,
						"createRequire reached through its module export binding is refused in production scope (row 17).",
					);
					return;
				}
				if (identifierText === "require") {
					if (isTypePosition(node)) return;
					const parent = node.parent();
					if (!parent) return;
					const range = node.range();
					const isCallFn =
						parent.kind() === "call_expression" &&
						parent.field("function") &&
						sameNode(parent.field("function"), node);
					if (isCallFn) return;
					const isMemberObject =
						parent.kind() === "member_expression" &&
						parent.field("object") &&
						sameNode(parent.field("object"), node);
					if (isMemberObject) {
						// require.resolve is handled by the loader rows; every other
						// member use is refused by the member_expression branch.
						return;
					}
					void range;
					pushFinding(
						rel,
						enclosingDeclaration(node),
						"require alias or non-call reference is refused (row 13).",
					);
				}
				return;
			}
			if (
				node.kind() === "member_expression" ||
				node.kind() === "subscript_expression"
			) {
				if (
					createRequireMemberKey(node) === "createRequire" &&
					(namespaceBindings.size > 0 ||
						node.field("object")?.kind() === "call_expression") &&
					isCreateRequireMemberOnModule(node, namespaceBindings)
				) {
					const parent = node.parent();
					const isCallee =
						parent?.kind() === "call_expression" &&
						sameNode(parent.field("function"), node);
					pushFinding(
						rel,
						isCallee ? parent : node,
						"createRequire reached through its module export binding is refused in production scope (row 17).",
					);
					return;
				}
				if (node.kind() === "member_expression") {
					const text = node.text();
					if (text === "module.require" || text === "globalThis.require") {
						pushFinding(
							rel,
							node,
							"require reached by anything but a bare global call is refused (row 13).",
						);
						return;
					}
					if (/^require\.(?:call|apply|bind)\b/.test(text)) {
						pushFinding(
							rel,
							node,
							"require reached through call/apply/bind is refused (row 13).",
						);
						return;
					}
				}
			}
			if (node.kind() !== "call_expression") return;
			const fn = node.field("function");
			if (!fn) return;
			const isImport = fn.kind() === "import";
			const isRequire = fn.kind() === "identifier" && fn.text() === "require";
			const isRequireResolve =
				(fn.kind() === "member_expression" &&
					fn.text() === "require.resolve") ||
				(fn.kind() === "identifier" && fn.text() === "require.resolve");
			if (!isImport && !isRequire && !isRequireResolve) return;
			const args = node.field("arguments");
			const firstArg =
				args?.children().find((child) => child.isNamed()) ?? undefined;
			markString(firstArg);
			if (isTypePosition(node)) return;
			const spec = staticStringValue(firstArg);
			if (spec === undefined) {
				pushFinding(
					rel,
					node,
					"Dynamic import()/require()/require.resolve() with a non-literal specifier is refused as unrecognized.",
				);
				return;
			}
			if (!isRelativeSpecifier(spec)) return;
			const target = resolveRelativeSource(abs, spec);
			if (!target) {
				pushFinding(
					rel,
					node,
					"Dynamic import()/require()/require.resolve() with a literal relative specifier that resolves to no file in the tree is refused as unrecognized.",
				);
				return;
			}
			const summary = hookExportSummary(target, napi, state);
			if (summary.hooks.size === 0) return;
			if (isRequireResolve) return;
			const form = dynamicAcquisitionForm(node, isImport);
			if (form === "destructure" || form === "member") return;
			pushFinding(
				rel,
				node,
				"Dynamic import()/require() result of a relative module that exports a test-only hook is refused unless acquired by static destructuring or one static member.",
			);
		});
		const resolvedCallees = collectResolvedCallees(fileRoot);
		walkNodes(fileRoot, (node) => {
			if (node.kind() === "string" || node.kind() === "template_string") {
				const spec = staticStringValue(node);
				if (spec === undefined || !isRelativeSpecifier(spec)) return;
				const range = node.range();
				if (handledStrings.has(`${range.start.index}:${range.end.index}`))
					return;
				const target = resolveRelativeSource(abs, spec);
				if (!target) return;
				const summary = hookExportSummary(target, napi, state);
				if (summary.hooks.size === 0) return;
				pushFinding(
					rel,
					node,
					"Relative string literal naming a module that exports a test-only hook is refused outside an admitted import form (row 14).",
				);
				return;
			}
			if (node.kind() !== "call_expression") return;
			if (isTypePosition(node)) return;
			const parentKind = node.parent()?.kind();
			if (
				parentKind === "ERROR" ||
				parentKind === "instantiation_expression" ||
				node.children().some((child) => child.kind() === "ERROR")
			)
				return;
			if (
				node
					.children()
					.some(
						(child) =>
							child.kind() === "type_annotation" ||
							child.kind() === "type_parameters" ||
							child.kind() === "statement_block",
					)
			)
				return;
			if (isKnownNonLoaderCall(node, resolvedCallees)) return;
			const argsNode = node.field("arguments");
			if (argsNode?.children().some((child) => child.kind() === "ERROR"))
				return;
			if (
				argsNode
					?.children()
					.some(
						(child) =>
							child.isNamed() &&
							(child.kind() === "required_parameter" ||
								child.kind() === "optional_parameter" ||
								child.kind() === "type_annotation"),
					)
			)
				return;
			const args =
				argsNode?.children().filter((child) => child.isNamed()) ?? [];
			if (args.length === 0) return;
			const admitted = args.length === 1 && isStringLiteral(args[0]);
			if (admitted) return;
			pushFinding(
				rel,
				node,
				"Loader/acquisition call with an argument that is not one string literal is refused as unrecognized (row 29).",
			);
		});
	}
	return findings;
}

/** Runs the suite's rule tests (`testConfigs` in its sgconfig: planted
 * members and admitted forms) through `ast-grep test`; returns the spawn
 * result, whose `status` is 0 only when every case passed (#4865). */
export async function runRuleTests(root = repoRoot(), suite = DEFAULT_SUITE) {
	return spawnAstGrep(
		["test", "-c", sgConfigPath(root, suite), "--skip-snapshot-tests"],
		root,
	);
}

export function findingSignature(finding) {
	const file = String(finding.file ?? "?").replace(/\\/g, "/");
	const line = finding.range?.start?.line ?? 0;
	return `${finding.ruleId ?? "unknown"}::${file}::${line}`;
}

/**
 * One signature per finding, in order. A line-keyed suite uses
 * `findingSignature`. A content-keyed suite (#4865) uses
 * `rule::file::<hash of the whitespace-collapsed match>#<n>`, where `n` counts
 * earlier findings with the same rule, file and hash, so three identical loops
 * in one file are three rows and a fourth copy is new.
 */
export function findingSignatures(findings, suite = DEFAULT_SUITE) {
	if (!suite.contentKeyed) return findings.map(findingSignature);
	const sorted = [...findings].sort(
		(a, b) =>
			String(a.file).localeCompare(String(b.file)) ||
			(a.range?.byteOffset?.start ?? 0) - (b.range?.byteOffset?.start ?? 0),
	);
	const seen = new Map();
	const byFinding = new Map();
	for (const f of sorted) {
		const file = String(f.file ?? "?").replace(/\\/g, "/");
		const hash = createHash("sha256")
			.update(
				String(f.text ?? "")
					.replace(/\s+/g, " ")
					.trim(),
			)
			.digest("hex")
			.slice(0, 12);
		const key = `${f.ruleId ?? "unknown"}::${file}::${hash}`;
		const n = seen.get(key) ?? 0;
		seen.set(key, n + 1);
		byFinding.set(f, `${key}#${n}`);
	}
	return findings.map((f) => byFinding.get(f));
}

/**
 * The allowed signatures. A content-keyed suite's rows are
 * `{ signature, reason, ... }` and every row must carry a non-empty reason: a
 * row without one throws, so a regenerated baseline cannot pass until each new
 * row is triaged (#4865).
 */
export function loadBaseline(root = repoRoot(), suite = DEFAULT_SUITE) {
	const p = baselinePath(root, suite);
	if (!fs.existsSync(p)) return new Set();
	let raw;
	try {
		raw = JSON.parse(fs.readFileSync(p, "utf8"));
	} catch (e) {
		// A malformed baseline must stay loud: an empty set would resurface
		// every triaged finding as new instead of naming the bad file.
		throw new Error(
			`[astgrep-self-scan] baseline ${p} is not valid JSON: ${e?.message ?? e}`,
			{ cause: e },
		);
	}
	const rows = Array.isArray(raw.allowed) ? raw.allowed : [];
	if (!suite.contentKeyed) return new Set(rows);
	const unexplained = rows.filter(
		(row) =>
			typeof row?.signature !== "string" ||
			typeof row.reason !== "string" ||
			row.reason.trim() === "",
	);
	if (unexplained.length > 0) {
		throw new Error(
			`[astgrep-self-scan] baseline ${p}: ${unexplained.length} row(s) without a signature and a reason; triage each one: ${JSON.stringify(unexplained)}`,
		);
	}
	return new Set(rows.map((row) => row.signature));
}

/** Regenerates the baseline from a live scan. Run via
 * `npm run astgrep:<suite>:update-baseline` (one suite each) after triaging every new
 * hit (fix it, or confirm it's legitimate and belongs here) -- never as a
 * way to make a real finding disappear unexamined. */
export function writeBaseline(
	signatures,
	root = repoRoot(),
	suite = DEFAULT_SUITE,
	findings = [],
) {
	const p = baselinePath(root, suite);
	if (suite.contentKeyed) return writeReasonedBaseline(p, signatures, findings);
	const sorted = [...new Set(signatures)].sort((a, b) =>
		String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
	);
	const payload = {
		_comment:
			"Regenerate with `npm run astgrep:self-scan:update-baseline` (this suite only; the governance suite has `npm run astgrep:governance:update-baseline`) AFTER triaging every new entry (fix the underlying finding, or confirm it's a legitimate exception and document why in the same PR). Never regenerate to silently swallow an unreviewed hit.",
		generatedAt: new Date().toISOString(),
		allowed: sorted,
	};
	fs.writeFileSync(p, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
	return p;
}

/** A content-keyed baseline keeps the reason of every row whose signature is
 * still found and writes `reason: ""` for a new one, which `loadBaseline`
 * refuses until someone triages it. `head` (the match's first line) and `line`
 * are for the reader only. */
function writeReasonedBaseline(p, signatures, findings) {
	let previous = [];
	if (fs.existsSync(p)) {
		const raw = JSON.parse(fs.readFileSync(p, "utf8"));
		previous = Array.isArray(raw.allowed) ? raw.allowed : [];
	}
	const reasons = new Map(
		previous
			.filter((row) => typeof row?.signature === "string")
			.map((row) => [row.signature, row.reason ?? ""]),
	);
	const rows = signatures
		.map((signature, i) => ({
			signature,
			head: String(findings[i]?.lines ?? findings[i]?.text ?? "")
				.split("\n")[0]
				.trim(),
			reason: reasons.get(signature) ?? "",
		}))
		.sort((a, b) => a.signature.localeCompare(b.signature));
	const payload = {
		_comment:
			"Governance baseline (#4865). Each row is a known member with the reason it stays. Regenerate with `npm run astgrep:governance:update-baseline`; a new row is written with an empty reason and the scan refuses it until the reason is filled in. Prefer fixing the member.",
		allowed: rows,
	};
	fs.writeFileSync(p, `${JSON.stringify(payload, null, "\t")}\n`, "utf8");
	return p;
}

/**
 * The one admitted exemption spelling (#4865): the ast-grep ignore directive
 * with one or more rule ids and a `-- <reason>` (or the block-comment form).
 * Every other comment that names that directive is refused: a bare ignore,
 * one for every rule, or ids with no reason.
 */
export const REASONED_IGNORE =
	/^(\/\/|\/\*)\s*ast-grep-ignore:\s*[\w-]+(\s*,\s*[\w-]+)*\s+--\s+\S/;

const COMMENT_LANGUAGES = [
	["ts", /\.[cm]?ts$/],
	["tsx", /\.tsx$/],
	["js", /\.[cm]?jsx?$/],
];

/**
 * Every ast-grep ignore comment in `files` that is not `REASONED_IGNORE`, as
 * `{ file, line, text }`. A scan rule cannot do this: `ast-grep scan` applies a
 * suppression to the comment's own line, so a trailing bare directive hides
 * its own diagnostic. `ast-grep run` honours no suppression, so the comments
 * are listed with it. Only comment nodes count: a string that mentions the
 * directive is not one. `files` are paths relative to `root` (or absolute);
 * throws when ast-grep fails.
 */
export async function findUnreasonedIgnores(files, root = repoRoot()) {
	const offenders = [];
	for (const [lang, extension] of COMMENT_LANGUAGES) {
		const group = files.filter(
			(f) => extension.test(f) || isDirectory(path.resolve(root, f)),
		);
		if (group.length === 0) continue;
		const result = await spawnAstGrep(
			["run", "-l", lang, "-k", "comment", "--json=compact", ...group],
			root,
		);
		if (result.error) throw result.error;
		// `ast-grep run` exits 1 with `[]` when nothing matched.
		const stdout = (result.stdout ?? "").trim();
		if ((result.status !== 0 && result.status !== 1) || !stdout) {
			throw new Error(
				`[astgrep-self-scan] listing comments failed (exit ${result.status ?? "unknown"}): ${result.stderr ?? ""}`,
			);
		}
		for (const node of JSON.parse(stdout)) {
			const text = String(node.text ?? "");
			if (!text.includes("ast-grep-ignore") || REASONED_IGNORE.test(text)) {
				continue;
			}
			offenders.push({
				file: String(node.file ?? "?").replace(/\\/g, "/"),
				line: (node.range?.start?.line ?? 0) + 1,
				text,
			});
		}
	}
	return offenders;
}

function isDirectory(p) {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

/** Tracked files under `roots` whose text mentions the ignore directive (the
 * candidates for `findUnreasonedIgnores`), from `git grep`. */
export function filesMentioningIgnore(
	root = repoRoot(),
	roots = ["clients", "tests"],
) {
	try {
		return String(
			gitExecFileSync(
				["grep", "-l", "--fixed-strings", "ast-grep-ignore", "--", ...roots],
				{
					cwd: root,
					encoding: "utf8",
					stdio: ["ignore", "pipe", "pipe"],
				},
			),
		)
			.split("\n")
			.filter(Boolean);
	} catch (e) {
		// git grep exits 1 when nothing matches; anything else is a failure.
		if (e?.status === 1) return [];
		throw e;
	}
}

/** The set of tracked files under the scan roots, from `git ls-files`, or
 * `undefined` when git cannot list them (not a work tree, git unavailable).
 * The self-scan still runs over the directory roots -- the same argv CI uses --
 * and drops findings outside this set, so an untracked working-tree scratch file
 * cannot gate a push CI would never run it in and no file list reaches
 * ast-grep's argv (Windows cmd.exe/CreateProcess line limits, #3886 r3). A
 * caller that sees `undefined` keeps the whole directory result. */
export function trackedSelfScanFileSet(
	root = repoRoot(),
	roots = ["clients", "tests"],
) {
	try {
		const out = String(
			gitExecFileSync(["ls-files", "-z", "--", ...roots], {
				cwd: root,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			}),
		);
		const files = out
			.split("\0")
			.map((line) => line.trim())
			.filter(Boolean);
		// git ls-files emits forward-slash repo-relative paths on every
		// platform, so only the finding side needs normalization.
		return new Set(files);
	} catch {
		// Not a git work tree (or git unavailable): fall back to no filter.
		return undefined;
	}
}

/** Drops findings whose file is not in `tracked` (a set from
 * `trackedSelfScanFileSet`); an undefined set is a no-op, so a scan that
 * cannot enumerate tracked files keeps its whole directory result. Finding
 * paths are normalized so a Windows-shaped finding from ast-grep still
 * matches git's forward-slash path. (#3886) */
export function findingsInTrackedFiles(findings, tracked) {
	if (!tracked) return findings;
	return findings.filter((f) =>
		tracked.has(normalizeFindingPath(String(f.file ?? ""))),
	);
}

function normalizeFindingPath(file) {
	return file.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** Absolute (real) paths of files changed between
 * `base` and the working tree, from `git diff` run in `cwd` (the repo root). Throws when git
 * cannot resolve `base` -- the caller decides how loud that is. (#3684) */
export function changedFilesSince(base, cwd = process.cwd()) {
	const out = String(
		gitExecFileSync(["diff", "--name-only", base], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}),
	);
	return new Set(
		out
			.split("\n")
			.filter(Boolean)
			.map((name) => realPathOrResolved(path.resolve(cwd, name))),
	);
}

/** The subset of `findings` whose file is in `changed` (a set from
 * `changedFilesSince`); finding paths are resolved against `root`, where
 * ast-grep ran. (#3684) */
export function findingsInChangedFiles(findings, changed, root = repoRoot()) {
	return findings.filter((f) =>
		changed.has(realPathOrResolved(path.resolve(root, String(f.file ?? "")))),
	);
}

function realPathOrResolved(p) {
	try {
		return fs.realpathSync(p);
	} catch {
		return p;
	}
}
