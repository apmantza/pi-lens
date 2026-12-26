import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { BoundedSet } from "../../clients/bounded-cache.js";
import { walkFiles } from "./walk-files.mjs";
import { isMainModule } from "./is-main-module.mjs";

const TESTS_ROOT = "tests";
const TEST_FILE = /\.test\.ts$/;
const GATE_PATTERN =
	/(?:it|describe)\.(?:skipIf|runIf)\(\s*process\.platform\s*(?:!==|===)\s*["']\s*["']\s*\)/g;

// Shrink-only admissions for tests whose filesystem contract needs a real
// Windows host but is not expressed as a process.platform gate. Each row must
// have a matching `// lane: windows-vitest` header in its test file and a
// reason in the PR that introduced it (#3277).
export const WINDOWS_LANE_ADMISSIONS = Object.freeze([
	Object.freeze({
		file: "tests/config/test-async-context.test.ts",
		reason:
			"#6553: this is the pull request job that runs Node 22 workers without --experimental-async-context-frame, and the pin reads that inside one of its workers; it starts no process.",
	}),
	Object.freeze({
		file: "tests/config/allow-scripts-ci-gate.test.ts",
		reason:
			"#5182: the install-policy tests caught a Windows-only npm ci divergence.",
	}),
	Object.freeze({
		file: "tests/config/tmp-fixture-hygiene.test.ts",
		reason:
			"#4591: the hygiene owner must assert on the Windows host after the subset runs.",
	}),
	Object.freeze({
		file: "tests/clients/dispatch/runners/go-vet.test.ts",
		reason:
			"#3277: go-vet path identity uses the host filesystem's case-folding answer; the safe-spawn boundary is mocked, so no Go binary is required.",
	}),
	Object.freeze({
		file: "tests/clients/dispatch/runners/reported-path-attribution.test.ts",
		reason:
			"#3278 (+#3285, gleam-check): the eleven members' case-variant cells assert the host filesystem's own case-folding answer, and for the nine members whose tool echoes our argv that arm is the only lane where the case direction reds; every boundary mocked is a process boundary, so no toolchain is required.",
	}),
	Object.freeze({
		file: "tests/clients/lsp/edits-rename-alias.test.ts",
		reason:
			"#6285 r1 B2: a case-only overwriting rename is one directory entry only on a case-insensitive filesystem, so only a real Windows host runs the alias branch that keeps the file's bytes, and the #6285 r3 M2 cell where a link renamed onto its target under another case is refused; the edit runs in-process, so no language server is required.",
	}),
	Object.freeze({
		file: "tests/clients/lsp/get-all-diagnostics-prune.test.ts",
		reason:
			"#6104: the client listed its stored files with a backslash and keyed them with a slash, so each read emptied the store; only a real Windows host spells the two apart without a stub, and the server is the repo's fake one.",
	}),
	Object.freeze({
		file: "tests/clients/lsp/launch-registry-path.test.ts",
		reason:
			"#6431: the registry PATH read and merge run only on win32, and a stubbed platform keeps the POSIX filesystem and path module; every process start is mocked, so no PowerShell runs.",
	}),
	Object.freeze({
		file: "tests/clients/lsp/server-policy.test.ts",
		reason:
			"#4638 F5: the jedi spawn fixtures build the venv shape of the host (`.venv/Scripts/python.exe` vs `.venv/bin/python`), and only a real Windows host can exercise the Scripts branch; every boundary is mocked, so no Python toolchain is required.",
	}),
	Object.freeze({
		file: "tests/clients/opaque-mutation-index-key.test.ts",
		reason:
			"#5973: the conflict-side stage lookup keys git's always-forward-slashed `ls-files --stage` text with the host's `path.relative`, so only a real Windows host shows the backslash key a Linux cell can merely inject; git is the only process started, so no other toolchain is required.",
	}),
	Object.freeze({
		file: "tests/clients/ruff-client-reported-path.test.ts",
		reason:
			"#3286: ruff-client's case-variant cell asserts the host filesystem's own case-folding answer, and ruff echoes the absolute argv we hand it, so a real Windows host is the only lane where that direction can attach; safe-spawn is the only mock, so no ruff binary is required.",
	}),
	Object.freeze({
		file: "tests/clients/runtime-tool-result.test.ts",
		reason:
			"#3294: workspace-edit changed-file attribution asserts the host filesystem's own case-folding answer through handleToolResult; all pipeline and LSP boundaries are in-process, so no external toolchain is required.",
	}),
	Object.freeze({
		file: "tests/real-harness/npm-layout-6473.test.ts",
		reason:
			"#6473: the entry hands the core a file URL and a native require path, and pi's loader cache sits under %TEMP%; only a real Windows host spells those as pi does there. pi is a devDependency and the language server is the repo's fake one, so no other toolchain is required.",
	}),
	Object.freeze({
		file: "tests/mcp/harness-socket-teardown.test.ts",
		reason:
			"#5986 (#5995 review F6): the held-endpoint read-back binds a named pipe on win32 and a Unix socket elsewhere, and only a real Windows host runs the named-pipe branch (EADDRINUSE on a held pipe, then the dial); it spawns only the built MCP server, so no other toolchain is required.",
	}),
]);

function blankSource(source) {
	const output = source.split("");
	let quote;
	let lineComment = false;
	let blockComment = false;
	for (let index = 0; index < output.length; index++) {
		const current = output[index];
		const next = output[index + 1];
		if (lineComment) {
			if (current === "\n") lineComment = false;
			else output[index] = " ";
			continue;
		}
		if (blockComment) {
			if (current === "*" && next === "/") {
				output[index] = " ";
				output[++index] = " ";
				blockComment = false;
			} else if (current !== "\n") output[index] = " ";
			continue;
		}
		if (quote) {
			if (current === "\\") {
				output[index] = " ";
				if (index + 1 < output.length && output[index + 1] !== "\n")
					output[++index] = " ";
			} else if (current === quote) quote = undefined;
			else if (current !== "\n") output[index] = " ";
			continue;
		}
		if (current === "/" && next === "/") {
			output[index++] = " ";
			output[index] = " ";
			lineComment = true;
		} else if (current === "/" && next === "*") {
			output[index++] = " ";
			output[index] = " ";
			blockComment = true;
		} else if (["'", '"', "`"].includes(current)) quote = current;
	}
	return output.join("");
}

function sourceFiles(root) {
	return walkFiles(
		join(root, TESTS_ROOT),
		(entry) => entry.isFile() && TEST_FILE.test(entry.name),
		(directory) => recordVanishedPath(directory, "its descent"),
	);
}

/**
 * Paths this process already warned about, so one vanished file is one
 * warning however many times the population is rebuilt. Matches the TypeScript seam's
 * once-per-distinct-path rule; bounded for the same reason it is there.
 *
 * Backed by the same {@link BoundedSet} the TypeScript seam uses (imported
 * from the build output, since `scripts/` cannot import from `tests/` but
 * can import from `clients/` — see `scripts/lib/astgrep-self-scan.mjs` for
 * precedent) rather than a hand-rolled `Set` with its own eviction: a second,
 * divergent eviction policy here (#3104 review F6 found this copy warning
 * once per OCCURRENCE instead of once per distinct path; a later hand-rolled
 * `clear()`-on-overflow policy would have been a second divergence of the
 * same shape) is exactly the drift a shared bounded-collection primitive
 * exists to prevent.
 */
export const VANISHED_PATH_RECORD_CAP = 256;
const vanishedBetweenWalkAndRead = new BoundedSet(VANISHED_PATH_RECORD_CAP);

/** Test seam: the cap is only observable through many recorded paths. */
export function recordedVanishedPathCount() {
	return vanishedBetweenWalkAndRead.size;
}

/**
 * Read a file this module's own walk just produced, tolerating the file
 * vanishing between the walk and the read (#3082): a concurrently running
 * test that creates a source file under `tests/` and removes it again makes
 * this read throw ENOENT in whichever walker was mid-enumeration. `undefined`
 * means "no longer part of the population" — a gone file has no gates.
 *
 * The TypeScript-side seam for the same rule is `readWalkedFile` in
 * tests/support/sweep-kit.ts, which every other walker in the repo now uses;
 * scripts/ cannot import from tests/, so this one repeats it rather than
 * inverting the layering. Behaviour is IDENTICAL, including the
 * once-per-distinct-path record and its bound (both now backed by the same
 * {@link BoundedSet}, oldest-first eviction) and the channel: a raw
 * `process.stderr.write`, not `console.warn` (#3107) — Vitest's default
 * reporter (every `npm test` script uses it) intercepts a worker's
 * `console.warn` and can drop it entirely on a passing run, so this line
 * would never reach CI's job log through `console.warn`.
 */
export function readWalkedFile(absolute) {
	try {
		return readFileSync(absolute, "utf8");
	} catch (error) {
		if (error?.code !== "ENOENT") throw error;
		recordVanishedPath(absolute, "the read");
		return undefined;
	}
}

function recordVanishedPath(absolute, phase) {
	if (vanishedBetweenWalkAndRead.has(absolute)) return;
	vanishedBetweenWalkAndRead.add(absolute);
	process.stderr.write(
		`[win32-gate-population] ${absolute} vanished between the walk and ${phase}; skipped (#3082)\n`,
	);
}

function isWindowsOnlyGate(match, rawSpan) {
	if (!/["']win32["']/.test(rawSpan)) return false;
	return (
		(match.includes("skipIf") && match.includes("!==")) ||
		(match.includes("runIf") && match.includes("==="))
	);
}

function scanWindowsTests(root) {
	const gates = [];
	const files = new Set();
	for (const absolute of sourceFiles(root)) {
		if (absolute.startsWith(join(root, TESTS_ROOT, "fixtures") + sep)) continue;
		const raw = readWalkedFile(absolute);
		if (raw === undefined) continue;
		const file = relative(root, absolute).replaceAll("\\", "/");
		// A platform mention in a fixture or comment may add a rerun, never remove one.
		if (
			file.startsWith("tests/config/") &&
			/\b(?:win32|process\.platform)\b/.test(raw)
		)
			files.add(file);
		for (const match of blankSource(raw).matchAll(GATE_PATTERN)) {
			const offset = match.index ?? 0;
			if (
				!isWindowsOnlyGate(
					match[0],
					raw.slice(offset, offset + match[0].length),
				)
			)
				continue;
			files.add(file);
			gates.push({
				file,
				line: raw.slice(0, offset).split("\n").length,
			});
		}
	}
	return { gates, files };
}

export function findWin32Gates(cwd = process.cwd()) {
	return scanWindowsTests(resolve(cwd)).gates;
}

export function getWin32GateFiles(cwd = process.cwd()) {
	return [...new Set(findWin32Gates(cwd).map((gate) => gate.file))].sort(
		(a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0),
	);
}

export function getWin32LaneFiles(cwd = process.cwd()) {
	const root = resolve(cwd);
	const { files } = scanWindowsTests(root);
	for (const admission of WINDOWS_LANE_ADMISSIONS) files.add(admission.file);
	if (existsSync(join(root, "tests/clients/tool-cwd.test.ts")))
		files.add("tests/clients/tool-cwd.test.ts");
	return [...files].sort((a, b) =>
		String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
	);
}

export const WINDOWS_PR_EXTRA_FILE_CAP = 12;

const PR_TEST_FILE = /^tests\/(?!fixtures\/).+\.test\.ts$/;

function isPrTestFile(file) {
	return (
		typeof file === "string" &&
		PR_TEST_FILE.test(file) &&
		!file.split("/").includes("..")
	);
}

function sourceComments(source) {
	const comments = [];
	let index = 0;
	let quote;
	while (index < source.length) {
		const current = source[index];
		const next = source[index + 1];
		if (quote) {
			if (current === "\\") index += 2;
			else {
				if (current === quote) quote = undefined;
				index++;
			}
			continue;
		}
		if (current === "'" || current === '"' || current === "`") {
			quote = current;
			index++;
			continue;
		}
		if (current === "/" && next === "/") {
			const end = source.indexOf("\n", index + 2);
			const stop = end < 0 ? source.length : end;
			comments.push(source.slice(index + 2, stop));
			index = stop;
			continue;
		}
		if (current === "/" && next === "*") {
			const end = source.indexOf("*/", index + 2);
			const stop = end < 0 ? source.length : end;
			comments.push(source.slice(index + 2, stop).replace(/^\s*\*\s?/gm, " "));
			index = end < 0 ? source.length : end + 2;
			continue;
		}
		index++;
	}
	return comments;
}

function codeWithoutComments(source) {
	const output = source.split("");
	let index = 0;
	let quote;
	while (index < output.length) {
		const current = output[index];
		const next = output[index + 1];
		if (quote) {
			if (current === "\\") index += 2;
			else {
				if (current === quote) quote = undefined;
				index++;
			}
			continue;
		}
		if (current === "'" || current === '"' || current === "`") {
			quote = current;
			index++;
			continue;
		}
		if (current === "/" && next === "/") {
			const end = source.indexOf("\n", index + 2);
			const stop = end < 0 ? source.length : end;
			for (let at = index; at < stop; at++) output[at] = " ";
			index = stop;
			continue;
		}
		if (current === "/" && next === "*") {
			const end = source.indexOf("*/", index + 2);
			const stop = end < 0 ? source.length : end + 2;
			for (let at = index; at < stop; at++)
				if (source[at] !== "\n") output[at] = " ";
			index = stop;
			continue;
		}
		index++;
	}
	return output.join("");
}

function readLaneRegistry(root, name) {
	const configPath = join(root, "vitest.config.ts");
	if (!existsSync(configPath)) return new Set();
	const source = readFileSync(configPath, "utf8");
	const files = new Set();
	const marker = `const ${name} = [`;
	let collecting = false;
	for (const line of source.split("\n")) {
		if (!collecting) {
			if (line.includes(marker)) collecting = true;
			continue;
		}
		if (line.trim() === "];") break;
		const match = /^\s*"([^"]+)"/.exec(line);
		if (match) files.add(match[1]);
	}
	return files;
}

function readPosixOnlyCensus(root) {
	const censusPath = join(root, "scripts/skip-census.json");
	if (!existsSync(censusPath)) return new Set();
	try {
		const parsed = JSON.parse(readFileSync(censusPath, "utf8"));
		const rows = Array.isArray(parsed?.rows) ? parsed.rows : [];
		return new Set(
			rows
				.filter(
					(row) =>
						row?.lane === "win32" &&
						/POSIX-only/i.test(String(row?.reason ?? "")),
				)
				.map((row) => row.file)
				.filter((file) => typeof file === "string"),
		);
	} catch {
		return new Set();
	}
}

function loadLaneMetadata(root) {
	return {
		lspSpawnHeavy: readLaneRegistry(root, "lspSpawnHeavyInclude"),
		integration: readLaneRegistry(root, "integrationInclude"),
		realHarness: readLaneRegistry(root, "realHarnessInclude"),
		posixOnlyCensus: readPosixOnlyCensus(root),
	};
}

export function parseGitNameStatus(output) {
	const tokens = String(output ?? "").split("\0");
	if (tokens.length > 0 && tokens[tokens.length - 1] === "") tokens.pop();
	const entries = [];
	let index = 0;
	while (index < tokens.length) {
		const status = tokens[index++];
		const match = /^([ACDMRTUXB])(\d*)$/.exec(status);
		if (!match) {
			throw new Error(
				`unreadable git name-status token ${JSON.stringify(status)}`,
			);
		}
		const kind = match[1];
		if (kind === "R" || kind === "C") {
			if (index + 1 >= tokens.length)
				throw new Error("truncated git name-status rename record");
			const oldFile = tokens[index++];
			const file = tokens[index++];
			entries.push({ status, oldFile, file });
		} else {
			if (index >= tokens.length)
				throw new Error("truncated git name-status path record");
			entries.push({ status, file: tokens[index++] });
		}
	}
	return entries;
}

export function classifyChangedTestFile(root, file, laneMetadata) {
	const metadata = laneMetadata ?? loadLaneMetadata(root);
	let raw;
	try {
		raw = readFileSync(resolve(root, file), "utf8");
	} catch {
		return undefined;
	}
	const laneTexts = [];
	for (const comment of sourceComments(raw)) {
		for (const match of comment.matchAll(
			/(?:^|\n)\s*\*?\s*lane:\s*([^\n]+)/gi,
		)) {
			laneTexts.push(match[1].trim());
		}
	}
	if (laneTexts.some((text) => /\bwindows-vitest\b/i.test(text))) {
		return undefined;
	}
	if (metadata.posixOnlyCensus?.has(file)) {
		return {
			category: "POSIX-only",
			reason: "POSIX-only (win32 skip census row)",
		};
	}
	if (
		metadata.realHarness.has(file) ||
		file.startsWith("tests/real-harness/")
	) {
		return {
			category: "real harness",
			reason: "needs the real harness lane",
		};
	}
	if (file.endsWith(".integration.test.ts")) {
		return {
			category: "real servers",
			reason: "needs real servers (real-server integration lane)",
		};
	}
	if (metadata.lspSpawnHeavy.has(file)) {
		return {
			category: "real servers",
			reason: "needs real servers (lsp-spawn-heavy language-server lane)",
		};
	}
	if (metadata.integration.has(file)) {
		return {
			category: "real servers",
			reason: "needs real servers (integration lane)",
		};
	}
	if (laneTexts.length > 0) {
		const joined = laneTexts.join("; ");
		const lower = joined.toLowerCase();
		const excerpt = joined.replace(/\s+/g, " ").slice(0, 140);
		if (/\breal[- ]harness\b/.test(lower)) {
			return {
				category: "real harness",
				reason: `needs the real harness lane (// lane: ${excerpt})`,
			};
		}
		if (
			/real-bytes tool tree|captured-real-output|\breal servers?\b|\breal-server\b/.test(
				lower,
			)
		) {
			return {
				category: "real servers",
				reason: `needs real servers (// lane: ${excerpt})`,
			};
		}
		if (
			/(?:\bmacos\b|\bdarwin\b)/.test(lower) &&
			!/(?:\blinux\b|\bubuntu\b|\bposix\b)/.test(lower)
		) {
			return {
				category: "macOS",
				reason: `macOS-only (// lane: ${excerpt})`,
			};
		}
		if (/(?:\bposix\b|\bubuntu\b|\blinux\b|\bdev-box-only\b)/.test(lower)) {
			return {
				category: "POSIX-only",
				reason: `POSIX-only (// lane: ${excerpt})`,
			};
		}
	}
	const code = codeWithoutComments(raw);
	if (
		/describe\.(?:skipIf|runIf)\(\s*process\.platform\s*(?:!==|===)\s*["']darwin["']/.test(
			code,
		)
	) {
		return {
			category: "macOS",
			reason: "macOS-only (process.platform darwin describe gate)",
		};
	}
	if (
		/describe\.skipIf\(\s*process\.platform\s*===\s*["']win32["']/.test(code) ||
		/describe\.skipIf\(\s*process\.platform\s*!==\s*["']linux["']/.test(code) ||
		/describe\.runIf\(\s*process\.platform\s*===\s*["']linux["']/.test(code)
	) {
		return {
			category: "POSIX-only",
			reason: "POSIX-only (process.platform win32/linux describe gate)",
		};
	}
	return undefined;
}

function compareStrings(a, b) {
	if (String(a) < String(b)) return -1;
	if (String(a) > String(b)) return 1;
	return 0;
}

function byFile(a, b) {
	return compareStrings(a.file, b.file);
}

export function planChangedTestSelection({
	root,
	changes = [],
	baseFiles = [],
	cap = WINDOWS_PR_EXTRA_FILE_CAP,
} = {}) {
	if (!Number.isInteger(cap) || cap < 0)
		throw new Error(`cap must be a non-negative integer, got ${String(cap)}`);
	const baseSet = new Set(baseFiles);
	const laneMetadata = loadLaneMetadata(root);
	const metadata = {
		cap,
		added: [],
		changed: [],
		deleted: [],
		excluded: [],
		notRun: [],
		selected: [],
	};
	const seen = new Set();
	const candidates = [];
	for (const change of changes) {
		if (change.status === "D") {
			if (isPrTestFile(change.file) && !metadata.deleted.includes(change.file))
				metadata.deleted.push(change.file);
			continue;
		}
		if (!isPrTestFile(change.file)) continue;
		if (seen.has(change.file)) continue;
		seen.add(change.file);
		const kind = change.status.startsWith("A") ? "added" : "changed";
		const entry = { file: change.file, kind, status: change.status };
		if (kind === "added") metadata.added.push(entry);
		else metadata.changed.push(entry);
		if (baseSet.has(change.file)) continue;
		const classification = classifyChangedTestFile(
			root,
			change.file,
			laneMetadata,
		);
		if (classification) {
			metadata.excluded.push({
				...entry,
				reason: classification.reason,
			});
			continue;
		}
		candidates.push(entry);
	}
	const ordered = [
		...candidates.filter((entry) => entry.kind === "added").sort(byFile),
		...candidates.filter((entry) => entry.kind === "changed").sort(byFile),
	];
	const selected = ordered.slice(0, cap);
	metadata.selected = selected;
	metadata.notRun = ordered.slice(cap).map((entry) => ({
		...entry,
		reason: `over the cap of ${cap} added/changed test files`,
	}));
	const runFiles = [
		...new Set([...baseFiles, ...selected.map((entry) => entry.file)]),
	].sort(compareStrings);
	return { runFiles, metadata };
}

export function formatPrSelectionSummary(metadata) {
	if (!metadata) return [];
	const added = Array.isArray(metadata.added) ? metadata.added : [];
	const changed = Array.isArray(metadata.changed) ? metadata.changed : [];
	const excluded = Array.isArray(metadata.excluded) ? metadata.excluded : [];
	const notRun = Array.isArray(metadata.notRun) ? metadata.notRun : [];
	const all = [...added, ...changed].sort(byFile);
	const lines = [];
	if (all.length === 0) {
		lines.push("PR changed tests: none");
		return lines;
	}
	const excludedFiles = new Set(excluded.map((entry) => entry.file));
	const notRunFiles = new Set(notRun.map((entry) => entry.file));
	const run = all.filter(
		(entry) => !excludedFiles.has(entry.file) && !notRunFiles.has(entry.file),
	);
	lines.push(
		`PR changed tests: ${all.length} changed, ${run.length} run, ${excluded.length} excluded, ${notRun.length} not run (cap ${metadata.cap})`,
	);
	lines.push("PR changed tests run:");
	for (const entry of run) lines.push(`  ${entry.kind}: ${entry.file}`);
	if (excluded.length > 0) {
		lines.push(`PR changed tests excluded (${excluded.length}):`);
		for (const entry of excluded)
			lines.push(`  ${entry.file}: ${entry.reason}`);
	}
	if (notRun.length > 0) {
		lines.push(
			`PR changed tests not run (cap ${metadata.cap}, ${notRun.length}):`,
		);
		for (const entry of notRun) lines.push(`  ${entry.file}: ${entry.reason}`);
	}
	return lines;
}

function defaultGit(args, { cwd }) {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		timeout: 60_000,
		maxBuffer: 64 * 1024 * 1024,
	});
}

function parseCliArgs(argv) {
	const values = new Set();
	const withValue = new Map();
	let index = 0;
	while (index < argv.length) {
		const arg = argv[index++];
		if (["--files", "--summary"].includes(arg)) {
			values.add(arg);
			continue;
		}
		if (
			["--executed-file-list", "--event", "--base", "--metadata"].includes(arg)
		) {
			const value = argv[index++];
			if (value === undefined || value.startsWith("--"))
				throw new Error(`${arg} requires a value`);
			withValue.set(arg, value);
			continue;
		}
		throw new Error(`unknown argument ${arg}`);
	}
	return { values, withValue };
}

export function main(
	argv = process.argv.slice(2),
	root = process.cwd(),
	io = console,
	deps = {},
) {
	try {
		const { values, withValue } = parseCliArgs(argv);
		const resolvedRoot = resolve(root);
		const files = getWin32LaneFiles(resolvedRoot);
		if (files.length === 0) throw new Error("win32-gate population is empty");
		if (values.has("--summary")) {
			const listPath = withValue.get("--executed-file-list");
			const executedFiles = listPath
				? readFileSync(resolve(resolvedRoot, listPath), "utf8")
						.split(/\r?\n/)
						.filter(Boolean)
				: files;
			const executed = new Set(executedFiles);
			const testsExecuted = findWin32Gates(resolvedRoot).filter((gate) =>
				executed.has(gate.file),
			).length;
			io.log(
				`win32-gate population: ${executed.size} files, ${testsExecuted} tests executed`,
			);
			const metadataPath = withValue.get("--metadata");
			if (metadataPath && existsSync(resolve(resolvedRoot, metadataPath))) {
				const metadata = JSON.parse(
					readFileSync(resolve(resolvedRoot, metadataPath), "utf8"),
				);
				if (metadata?.event === "pull_request") {
					for (const line of formatPrSelectionSummary(metadata)) io.log(line);
				}
			}
			return 0;
		}
		if (values.has("--files")) {
			let runFiles = files;
			if (withValue.get("--event") === "pull_request") {
				const base = withValue.get("--base");
				if (!base) throw new Error("pull request enumeration requires --base");
				const git = deps.git ?? defaultGit;
				let mergeBase;
				let diff;
				try {
					mergeBase = String(
						git(["merge-base", base, "HEAD"], { cwd: resolvedRoot }),
					).trim();
					if (!mergeBase)
						throw new Error(`git merge-base ${base} HEAD returned no commit`);
					diff = git(["diff", "--name-status", "-M", "-z", mergeBase, "HEAD"], {
						cwd: resolvedRoot,
					});
				} catch (error) {
					throw new Error(
						`diff unavailable (merge-base ${base}): ${error instanceof Error ? error.message : String(error)}`,
					);
				}
				const changes = parseGitNameStatus(diff);
				const selection = planChangedTestSelection({
					root: resolvedRoot,
					changes,
					baseFiles: files,
				});
				runFiles = selection.runFiles;
				const metadataPath = withValue.get("--metadata");
				if (metadataPath) {
					writeFileSync(
						resolve(resolvedRoot, metadataPath),
						`${JSON.stringify(
							{
								event: "pull_request",
								base,
								mergeBase,
								...selection.metadata,
							},
							null,
							2,
						)}\n`,
					);
				}
			}
			io.log(runFiles.join("\n"));
			return 0;
		}
		return 0;
	} catch (error) {
		io.error(
			`[win32-gate-population] ${error instanceof Error ? error.message : String(error)}`,
		);
		return 1;
	}
}

if (isMainModule(import.meta.url)) process.exitCode = main();
