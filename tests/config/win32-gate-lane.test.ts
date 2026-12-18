import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";
import {
	findWin32Gates,
	getWin32GateFiles,
	getWin32LaneFiles,
	readWalkedFile,
	recordedVanishedPathCount,
	VANISHED_PATH_RECORD_CAP,
	WINDOWS_LANE_ADMISSIONS,
} from "../../scripts/lib/win32-gate-population.mjs";
import {
	assertNonEmptyScan,
	listSourceFiles,
	readWalkedFiles,
	relativePosix,
	stripSource,
} from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

const ROOT = resolve(import.meta.dirname, "../..");
const TESTS_ROOT = resolve(ROOT, "tests");
const WORKFLOW_PATH = resolve(ROOT, ".github/workflows/ci.yml");
const LANE_HEADER = "// lane: windows-vitest";

// POSIX-only skips are the mirror of a Windows-only gate: a suite or case that
// needs a POSIX shell, symlink, /tmp or bash fixture and cannot run on win32.
// Shrink-only admissions for maintainer-script tests: every file carrying one
// must say why there. A skip call is admitted only in the known-good platform
// form below or through an explicit reasoned exemption, and every other form
// is refused as unrecognized (#6122).
const POSIX_ONLY_SKIP_ADMISSIONS: Readonly<Record<string, string>> = {
	"tests/scripts/changelog-cli.test.ts":
		"#5357: backfill CLI fixture uses POSIX shell and symlink shapes",
	"tests/scripts/check-ci-job-p90.test.ts":
		"#4691: fake gh is a POSIX shebang script on a colon PATH",
	"tests/scripts/check-pr-body.test.ts":
		"#4827: git shim and POSIX shell fixtures",
	"tests/scripts/guard-bash-hook.test.ts":
		"#6122: POSIX symlink, /tmp, HOME, pkill and bash fixtures; 85 Windows-red cases carry per-test skips",
	"tests/scripts/guard-bash-probe.test.ts":
		"#4071: real hook corpus runs through a POSIX shell",
	"tests/scripts/pre-commit-hook.test.ts":
		"#3451: real POSIX shell hook on the staged set",
	"tests/scripts/pre-push-targeted-tests.test.ts":
		"#5630: real .husky POSIX shell hook",
	"tests/scripts/probe-matrix-write-gate.test.ts":
		"#5348, #5960: POSIX shell probe fixtures and symlinked scratch roots",
	"tests/scripts/prune-agent-worktrees.test.ts":
		"#3694: /proc fixture built from symlinks",
	"tests/scripts/rpc-load-check-spawn.test.ts":
		"#4401: shebang fixture script has no Windows exec shape",
	"tests/scripts/setup-git-hooks.test.ts":
		"#3674: POSIX shell stubs and symlinks",
	"tests/scripts/smoke-tools-genuine-install-failure.test.ts":
		"#2661: POSIX shell shims for installer probes",
	"tests/scripts/smoke-tools-resolution.test.ts":
		"#1513: POSIX sh stubs under bin-dir spellings",
	"tests/scripts/stryker-diff.test.ts":
		"#3856: real Stryker fixtures run on the ubuntu mutation lane",
	"tests/scripts/test-smells-check.test.ts":
		"#3927: symlink fixture on an unreadable diff-named file",
	"tests/scripts/with-memory-watch.test.ts":
		"#3141: mkfifo kernel FIFO fixture is POSIX-only",
};

const POSIX_ONLY_GATE_PATTERN =
	/(?:it|describe)\.(?:skipIf|runIf)\(\s*process\.platform\s*(?:===|!==)\s*["']\s*["']\s*\)/g;

// Known-good skip forms: exactly `it|test|describe.skipIf(process.platform ===
// "win32")`. The repo has no named platform helper to admit beside it. Every
// other skip form is refused unless it is one of the reasoned, shrink-only
// site exemptions below; the detector admits the good shape and fails closed
// on any spelling it does not know.
const KNOWN_GOOD_SKIP_CALLEES = new Set(["it", "test", "describe"]);
const KNOWN_GOOD_SKIP_CONDITION =
	/^\s*process\.platform\s*===\s*["']win32["']\s*$/;
const SKIP_TOKEN_PATTERN = /(?<![\w$])(skipIf|runIf|skip)\b/g;

// Existing maintainer-script skips outside the known-good platform form, each
// admitted by exact `(file, form)` content identity with its reason.
// Condition-based skips such as `process.platform !== "linux"` and the
// intentionally skipped mutate fixture are reasoned exceptions, not a
// spelling whitelist: a new file or a new form is refused.
const SKIP_FORM_EXEMPTIONS: ReadonlyArray<{
	file: string;
	form: string;
	reason: string;
}> = [
	{
		file: "tests/scripts/astgrep-self-scan.test.ts",
		form: "describe.skip",
		reason:
			"#1718: missing ast-grep CLI switches the self-scan suite to describe.skip while the CLI-installed pin still runs",
	},
	{
		file: "tests/scripts/changelog.test.ts",
		form: 'ctx.skip( tags.length === 0, "no v3.* tags in this checkout (CI clones shallow, without tags)", )',
		reason:
			"#2089: visible ctx.skip with a reason when a shallow CI clone has no v3.* tags",
	},
	{
		file: "tests/scripts/check-pr-body-bug-references.test.ts",
		form: 'it.skipIf( !existsSync( "/home/akis/.cache/pi-lens-orchestrator/bin/refs-remainder-check.sh", ), )',
		reason:
			"#4907: orchestrator refs-remainder script exists only on the maintainer host",
	},
	{
		file: "tests/scripts/guard-bash-hook.test.ts",
		form: 'it.skipIf(process.platform !== "linux")',
		reason: "#6122: Linux-only /proc fixture outside the win32-safe cases",
	},
	{
		file: "tests/scripts/guard-bash-hook.test.ts",
		form: 'it.skipIf(typeof process.getuid !== "function")',
		reason: "#6122: getuid-based permission fixture has no Windows equivalent",
	},
	{
		file: "tests/scripts/mutate-not-run.test.ts",
		form: 'it.skip("mutation not-run fixture case one", () => { expect(true).toBe(true); })',
		reason:
			"#6154: intentionally skipped fixture proving mutate.test.ts classifies an unrun file as NOT-RUN",
	},
	{
		file: "tests/scripts/mutate-not-run.test.ts",
		form: 'it.skip("mutation not-run fixture case two", () => { expect(true).toBe(true); })',
		reason:
			"#6154: intentionally skipped fixture proving mutate.test.ts classifies an unrun file as NOT-RUN",
	},
	{
		file: "tests/scripts/nightly-known-red.test.ts",
		form: 'skip("one")',
		reason:
			"#6122: local report fixture helper named skip, not a Vitest skip call",
	},
	{
		file: "tests/scripts/probe-pi-host-tiers.test.ts",
		form: "it.skipIf(installedHost === undefined)",
		reason:
			"#4719: installed host absent when node_modules is not installed in the checkout",
	},
	{
		file: "tests/scripts/probe-pi-host-tiers.test.ts",
		form: "describe.skipIf(installedHost === undefined)",
		reason:
			"#4719: installed host absent when node_modules is not installed in the checkout",
	},
	{
		file: "tests/scripts/process-scan.test.ts",
		form: 'it.skipIf(process.platform !== "linux")',
		reason: "#6122: /proc/self/root process scan fixture is Linux-only",
	},
	{
		file: "tests/scripts/prove-diff.test.ts",
		form: "it.skipIf(process.getuid?.() === 0)",
		reason: "#4005: unreadable-file fixture needs a non-root uid",
	},
	{
		file: "tests/scripts/prune-agent-worktrees.test.ts",
		form: 'it.skipIf(process.platform !== "linux")',
		reason: "#3694: /proc symlink fixture is Linux-only",
	},
	{
		file: "tests/scripts/prune-agent-worktrees.test.ts",
		form: 'it.skipIf(process.platform !== "win32")',
		reason: "#6122: Windows symlink and junction case runs only on win32",
	},
	{
		file: "tests/scripts/rekey-hook-await-exemptions.test.ts",
		form: "it.skipIf(nodeHasTypeScriptSupport())",
		reason:
			"#3363: skips where the Node build ships the optional TypeScript stripping feature",
	},
	{
		file: "tests/scripts/smoke-tools-lsp-budgets.test.ts",
		form: 'it.skipIf( !fs.existsSync( path.join(process.cwd(), "dist/clients/lsp/wait-policy/strategies.js"), ), )',
		reason:
			"#6122: skips when the built dist strategy file is absent, matching the beforeAll guard",
	},
	{
		file: "tests/scripts/stryker-diff.test.ts",
		form: "describe.skipIf(underStryker)",
		reason: "#4005: Stryker-instrumented runtime runs only the mutation lane",
	},
	{
		file: "tests/scripts/test-smells-check.test.ts",
		form: 'it.skipIf(mode === "spawn failure" && process.platform === "win32")',
		reason:
			"#3927: on win32 the spawn-failure probe reports unavailable without POSIX shell errors",
	},
];

function isPosixOnlyGate(match: string, rawSpan: string): boolean {
	if (!/["']win32["']/.test(rawSpan)) return false;
	return (
		(match.includes("skipIf") && match.includes("===")) ||
		(match.includes("runIf") && match.includes("!=="))
	);
}

type Step = { name?: string; run?: string; shell?: string };

function windowsJobSteps(): Step[] {
	const workflow = yaml.load(readFileSync(WORKFLOW_PATH, "utf8")) as {
		jobs?: Record<string, { steps?: Step[] }>;
	};
	return workflow.jobs?.["unit-tests-windows"]?.steps ?? [];
}

function windowsGatePattern(): RegExp {
	// String contents are blanked by stripSource, so match the quote pair and
	// validate the raw span separately. This keeps comments and strings inert.
	return new RegExp(
		`(?:it|describe)\\.(?:skipIf|runIf)\\(\\s*process\\.platform\\s*(?:!==|===)\\s*["']\\s*["']\\s*\\)`,
		"g",
	);
}

function isWindowsOnlyGate(match: string, rawSpan: string): boolean {
	if (!/["']win32["']/.test(rawSpan)) return false;
	return (
		(match.includes("skipIf") && match.includes("!==")) ||
		(match.includes("runIf") && match.includes("==="))
	);
}

// One walk and read of tests/ for every case in this file. Each tests/-tree
// walk measured 22.8 s under Stryker's dry run (#3104 review F4), so the
// cases below share the walk, the library's lane population and its gates.
let walkedTests: Array<{ file: string; source: string }> | undefined;
let laneFiles: string[] | undefined;
let gateFiles: string[] | undefined;
let gates: Array<{ file: string; line: number }> | undefined;

function walkedTestSources(): Array<{ file: string; source: string }> {
	// readWalkedFiles: a path that vanished between the walk and the read is
	// out of the population, not a finding (#3082).
	walkedTests ??= readWalkedFiles(
		listSourceFiles(TESTS_ROOT, {
			extensions: [".ts"],
			exclude: (file) => file.includes("/fixtures/"),
		}),
	);
	return walkedTests;
}

function libraryLaneFiles(): string[] {
	laneFiles ??= getWin32LaneFiles(ROOT);
	return laneFiles;
}

function libraryGateFiles(): string[] {
	gateFiles ??= getWin32GateFiles(ROOT);
	return gateFiles;
}

function libraryGates(): Array<{ file: string; line: number }> {
	gates ??= findWin32Gates(ROOT);
	return gates;
}

function posixOnlySkipGateCounts(): Map<string, number> {
	const found = new Map<string, number>();
	for (const { file: absolute, source: raw } of walkedTestSources()) {
		const file = relativePosix(ROOT, absolute);
		if (!file.startsWith("tests/scripts/")) continue;
		const stripped = stripSource(raw);
		for (const match of stripped.matchAll(POSIX_ONLY_GATE_PATTERN)) {
			const offset = match.index ?? 0;
			if (
				!isPosixOnlyGate(match[0], raw.slice(offset, offset + match[0].length))
			)
				continue;
			found.set(file, (found.get(file) ?? 0) + 1);
		}
	}
	return found;
}

type SkipSite = {
	file: string;
	line: number;
	form: string;
	knownGood: boolean;
};

function previousIdentifier(
	stripped: string,
	index: number,
): { name: string; start: number } | undefined {
	let cursor = index - 1;
	while (cursor >= 0 && /\s/.test(stripped[cursor] ?? "")) cursor--;
	if (stripped[cursor] !== ".") return undefined;
	cursor--;
	while (cursor >= 0 && /\s/.test(stripped[cursor] ?? "")) cursor--;
	const end = cursor + 1;
	while (cursor >= 0 && /[\w$]/.test(stripped[cursor] ?? "")) cursor--;
	const start = cursor + 1;
	const name = stripped.slice(start, end);
	return name ? { name, start } : undefined;
}

function matchingCloseParen(stripped: string, open: number): number {
	let depth = 0;
	for (let index = open; index < stripped.length; index++) {
		if (stripped[index] === "(") depth++;
		else if (stripped[index] === ")") {
			depth--;
			if (depth === 0) return index;
		}
	}
	return -1;
}

function skipSitesInSource(file: string, raw: string): SkipSite[] {
	const stripped = stripSource(raw);
	const sites: SkipSite[] = [];
	for (const match of stripped.matchAll(SKIP_TOKEN_PATTERN)) {
		const token = match[1] ?? "";
		const index = match.index ?? 0;
		const tokenEnd = index + token.length;
		const receiver = previousIdentifier(stripped, index);
		let cursor = tokenEnd;
		while (cursor < stripped.length && /\s/.test(stripped[cursor] ?? ""))
			cursor++;
		const isCall = stripped[cursor] === "(";
		if (!isCall && !receiver) continue;
		let end = tokenEnd;
		let knownGood = false;
		if (isCall) {
			const open = cursor;
			const close = matchingCloseParen(stripped, open);
			end = (close < 0 ? stripped.length - 1 : close) + 1;
			if (
				token === "skipIf" &&
				receiver &&
				KNOWN_GOOD_SKIP_CALLEES.has(receiver.name) &&
				close >= 0
			) {
				knownGood = KNOWN_GOOD_SKIP_CONDITION.test(raw.slice(open + 1, close));
			}
		}
		const start = receiver?.start ?? index;
		const form = raw.slice(start, end).replace(/\s+/g, " ").trim();
		sites.push({
			file,
			line: raw.slice(0, index).split("\n").length,
			form,
			knownGood,
		});
	}
	return sites;
}

function unrecognizedSkipSitesInSources(
	sources: ReadonlyArray<{ file: string; source: string }>,
): string[] {
	const found: string[] = [];
	for (const { file, source } of sources) {
		for (const site of skipSitesInSource(file, source)) {
			if (site.knownGood) continue;
			const admitted = SKIP_FORM_EXEMPTIONS.some(
				(row) => row.file === site.file && row.form === site.form,
			);
			if (!admitted) found.push(`${site.file}:${site.line}: ${site.form}`);
		}
	}
	return found;
}

function unrecognizedSkipSites(): string[] {
	return unrecognizedSkipSitesInSources(
		walkedTestSources()
			.map(({ file: absolute, source }) => ({
				file: relativePosix(ROOT, absolute),
				source,
			}))
			.filter(({ file }) => file.startsWith("tests/scripts/")),
	);
}

function staleSkipFormExemptions(): string[] {
	const present = new Set<string>();
	for (const { file: absolute, source: raw } of walkedTestSources()) {
		const file = relativePosix(ROOT, absolute);
		if (!file.startsWith("tests/scripts/")) continue;
		for (const site of skipSitesInSource(file, raw)) {
			present.add(`${site.file}\0${site.form}`);
		}
	}
	return SKIP_FORM_EXEMPTIONS.filter(
		(row) => !present.has(`${row.file}\0${row.form}`),
	).map((row) => `${row.file}: ${row.form}`);
}

function detectedWin32GateFiles(): string[] {
	const detected = new Set<string>();
	for (const { file: absolute, source: raw } of walkedTestSources()) {
		const stripped = stripSource(raw);
		for (const match of stripped.matchAll(windowsGatePattern())) {
			const offset = match.index ?? 0;
			if (
				isWindowsOnlyGate(match[0], raw.slice(offset, offset + match[0].length))
			)
				detected.add(relativePosix(ROOT, absolute));
		}
	}
	return [...detected].sort();
}

describe("win32 gate lane governance (#2536)", () => {
	it(
		"admits every POSIX-only skip gate in maintainer-script tests with a reason",
		() => {
			const found = [...posixOnlySkipGateCounts().keys()].sort();
			assertNonEmptyScan(
				"posix-only skip gate scan",
				found.length + Object.keys(POSIX_ONLY_SKIP_ADMISSIONS).length,
				1,
			);
			expect(found).toEqual(Object.keys(POSIX_ONLY_SKIP_ADMISSIONS).sort());
			for (const [file, reason] of Object.entries(POSIX_ONLY_SKIP_ADMISSIONS)) {
				expect(reason.length, file).toBeGreaterThan(20);
				expect(reason, file).toMatch(/#\d+/);
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses every skip form except the known-good platform skip in maintainer-script tests",
		() => {
			expect(unrecognizedSkipSites()).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"admits every non-platform skip exemption with a reason and drops stale rows",
		() => {
			for (const row of SKIP_FORM_EXEMPTIONS) {
				expect(row.reason.length, row.file).toBeGreaterThan(20);
				expect(row.reason, row.file).toMatch(/#\d+/);
			}
			expect(staleSkipFormExemptions()).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"admits the known-good win32 platform skip form, including through each",
		() => {
			for (const body of [
				'it.skipIf(process.platform === "win32")("case", () => {});',
				'describe.skipIf(process.platform === "win32")("suite", () => {});',
				'test.skipIf(process.platform === "win32")("case", () => {});',
				'it.skipIf(process.platform === "win32").each([1])("case", () => {});',
			]) {
				const sites = skipSitesInSource("tests/scripts/zz-probe.test.ts", body);
				expect(sites, body).toHaveLength(1);
				expect(sites[0]?.knownGood, body).toBe(true);
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"ignores skip spellings inside comments and strings",
		() => {
			const body = [
				'// it.skipIf(true)("comment", () => {});',
				'/* describe.skip("block", () => {}); */',
				'const inString = "it.skip(true)";',
				"const inTemplate = `skipIf(true)`;",
			].join("\n");
			expect(skipSitesInSource("tests/scripts/zz-probe.test.ts", body)).toEqual(
				[],
			);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	const refusedInProbe = (body: string) =>
		skipSitesInSource("tests/scripts/zz-probe.test.ts", body)
			.filter((site) => !site.knownGood)
			.map((site) => site.form);

	it(
		"refuses skipIf(true) in a maintainer-script probe",
		() => {
			expect(refusedInProbe('it.skipIf(true)("case", () => {});')).toContain(
				"it.skipIf(true)",
			);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses skipIf(1) in a maintainer-script probe",
		() => {
			expect(refusedInProbe('it.skipIf(1)("case", () => {});')).toContain(
				"it.skipIf(1)",
			);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses skipIf(!0) in a maintainer-script probe",
		() => {
			expect(refusedInProbe('it.skipIf(!0)("case", () => {});')).toContain(
				"it.skipIf(!0)",
			);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses a const alias condition in a maintainer-script probe",
		() => {
			expect(
				refusedInProbe(
					'const always = true;\nit.skipIf(always)("case", () => {});',
				),
			).toContain("it.skipIf(always)");
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses an alias condition named win in a maintainer-script probe",
		() => {
			expect(
				refusedInProbe('const win = true;\nit.skipIf(win)("case", () => {});'),
			).toContain("it.skipIf(win)");
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses an aliased skipIf callee in a maintainer-script probe",
		() => {
			const refused = refusedInProbe(
				'const skipIf = it.skipIf;\nskipIf(true)("case", () => {});',
			);
			expect(refused).toContain("it.skipIf");
			expect(refused).toContain("skipIf(true)");
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses describe.skip in a maintainer-script probe",
		() => {
			expect(refusedInProbe('describe.skip("suite", () => {});')).toContain(
				'describe.skip("suite", () => {})',
			);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses it.skip in a maintainer-script probe",
		() => {
			expect(refusedInProbe('it.skip("case", () => {});')).toContain(
				'it.skip("case", () => {})',
			);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses a helper wrapper around it.skip in a maintainer-script probe",
		() => {
			expect(
				refusedInProbe(
					'const skipCase = (name, fn) => it.skip(name, fn);\nskipCase("case", () => {});',
				),
			).toContain("it.skip(name, fn)");
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses an unexempted skip form in a new file even when exemptions exist",
		() => {
			expect(
				unrecognizedSkipSitesInSources([
					{
						file: "tests/scripts/zz-probe.test.ts",
						source: 'it.skipIf(1)("case", () => {});',
					},
				]),
			).toEqual(["tests/scripts/zz-probe.test.ts:1: it.skipIf(1)"]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"names the lane for every Windows-only declarative gate",
		() => {
			const missing: string[] = [];
			let gateCount = 0;

			for (const { file: absolute, source: raw } of walkedTestSources()) {
				const stripped = stripSource(raw);
				for (const match of stripped.matchAll(windowsGatePattern())) {
					const offset = match.index ?? 0;
					if (
						!isWindowsOnlyGate(
							match[0],
							raw.slice(offset, offset + match[0].length),
						)
					)
						continue;
					gateCount++;
					const line = raw.slice(0, offset).split("\n").length;
					const previousLine = raw.split("\n")[line - 2] ?? "";
					if (!previousLine.trim().startsWith(LANE_HEADER)) {
						missing.push(`${relativePosix(ROOT, absolute)}:${line}`);
					}
				}
			}

			assertNonEmptyScan("win32 gate detection", gateCount, 1);
			expect(
				missing,
				"every Windows-only gate must name windows-vitest",
			).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"keeps the workflow population and execution filter wired",
		() => {
			const steps = windowsJobSteps();
			const runner = steps.find(
				(step) => step.name === "Run Windows Vitest subset",
			);
			const runnerRun = runner?.run ?? "";

			// Recurrence: #2536's gates can be documented yet omitted from the only
			// Windows job, leaving the platform-specific assertions unexecuted. The
			// enumeration step's command is pinned by windows-vitest-workflow.test.ts.
			const detectedFiles = detectedWin32GateFiles();
			const population = libraryLaneFiles();
			expect(population).toContain(
				"tests/clients/dispatch/runners/go-vet.test.ts",
			);
			// #5182: keep the platform cases and implicit Windows regressions, not every config sweep.
			expect(population).toEqual(
				expect.arrayContaining([
					"tests/config/ambient-python-env-scrub.test.ts",
					"tests/config/allow-scripts-ci-gate.test.ts",
					"tests/config/tmp-fixture-hygiene.test.ts",
					"tests/clients/tool-cwd.test.ts",
				]),
			);
			expect(population).not.toContain(
				"tests/config/escape-regexp-fold-sweep.test.ts",
			);
			expect(libraryGates().length).toBeGreaterThan(0);
			expect(libraryGateFiles()).toEqual(expect.arrayContaining(detectedFiles));
			expect(population).toEqual(expect.arrayContaining(detectedFiles));
			expect(runnerRun).toContain('vitest run "${FILES[@]}"');
			expect(runner?.shell).toBe("bash");
		},
		TREE_WALK_TIMEOUT_MS,
	);

	// #3278 made this the SECOND admission: two tests/-tree walks blew vitest's
	// 5 s default under Stryker. Same 60 s budget and the same
	// reason as the sibling: walk time, not wall-clock waiting.
	it("keeps every explicit Windows admission live and reasoned (#3277)", () => {
		const population = libraryLaneFiles();
		for (const admission of WINDOWS_LANE_ADMISSIONS) {
			const source = readFileSync(resolve(ROOT, admission.file), "utf8");
			expect(source).toContain(LANE_HEADER);
			expect(admission.reason).toMatch(/#\d+/);
			expect(population).toContain(admission.file);
		}
	}, 60_000);

	// #3104 review F6: this module walks the tests/ tree and reads what the walk
	// returned, so it carries the #3082 tolerant read. It cannot import
	// tests/support/sweep-kit.ts (scripts/ must not depend on tests/), so the
	// behaviour parity — including once per DISTINCT path, not once per
	// occurrence — is pinned here instead of assumed.
	it("tolerates a vanished walked file and warns once per distinct path (#3082)", () => {
		const gone = resolve(ROOT, "tests/definitely-not-a-real-file-3082.ts");
		// The record goes through a raw stderr write, not console.warn (#3107):
		// Vitest's default reporter swallows a worker's console.warn on a
		// passing run, so the record would never reach CI's job log otherwise.
		const write = vi
			.spyOn(process.stderr, "write")
			.mockImplementation(() => true);
		try {
			expect(readWalkedFile(gone)).toBeUndefined();
			expect(readWalkedFile(gone)).toBeUndefined();
			expect(write).toHaveBeenCalledTimes(1);
			expect(write.mock.calls[0]?.[0]).toMatch(/vanished between the walk/);
		} finally {
			write.mockRestore();
		}
		// A directory is EISDIR, not a vanished file: a real failure must not be
		// laundered into "this file left the population".
		expect(() => readWalkedFile(resolve(ROOT, "tests"))).toThrow();
	});

	// #3107: the parity comment above readWalkedFile in
	// win32-gate-population.mjs claims the bound is identical to the
	// TypeScript seam's oldest-first BoundedSet eviction. Pin that claim here
	// too, the same way the TypeScript seam's own
	// "bounds the vanished-path record" test pins it — a hand-rolled
	// clear()-on-overflow Set (the pre-fix shape) passes every other test in
	// this file but caps below VANISHED_PATH_RECORD_CAP after clearing, so
	// this is the one assertion that would catch that regression.
	it("bounds the vanished-path record at VANISHED_PATH_RECORD_CAP (#3107)", () => {
		const before = recordedVanishedPathCount();
		const write = vi
			.spyOn(process.stderr, "write")
			.mockImplementation(() => true);
		try {
			for (let index = 0; index < VANISHED_PATH_RECORD_CAP + 50; index++)
				readWalkedFile(resolve(ROOT, `tests/absent-3107-${index}.ts`));
		} finally {
			write.mockRestore();
		}
		expect(before).toBeLessThanOrEqual(VANISHED_PATH_RECORD_CAP);
		expect(recordedVanishedPathCount()).toBe(VANISHED_PATH_RECORD_CAP);
	});
});
