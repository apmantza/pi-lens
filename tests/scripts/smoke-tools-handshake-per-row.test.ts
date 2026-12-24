// flake-shape: real-process-spawn — #6129/F7: the defect is the CLI handshake
// phase's own process abort: one row's FixtureCommandResolutionError escaped
// the fixture loop and main().catch exited 2 before shutdown, the census write
// and the report, and only a real `node scripts/smoke-tools.mjs --lsp` child
// shows that exit code and the missing report; an in-process call of the
// script's helpers cannot reproduce the abort's blast radius.
/**
 * #6129 F7 (CodeRabbit thread DccXH): `runLspHandshake` bootstrapped each
 * fixture BEFORE its per-row try, so the round-3 `serverOverrides` callback's
 * `FixtureCommandResolutionError` for one row escaped the loop, exited 2, and
 * stopped every later fixture plus the shutdown, census write and report. The
 * gate path (`runLspGate`) already wrapped the same bootstrap in its per-row
 * try and reported one named fail row; the fold mirrors that shape, and this
 * case pins the two lanes' shared contract through the real entry point.
 *
 * The case drives the exact nightly `--lsp` entry point over two rows with the
 * first unresolvable: `python-explicit-command` (without `--install` the
 * private home has no managed pyright, and this host has no pyright on PATH) followed by `typescript-clean` (its server is a pinned
 * devDependency bin in `node_modules/.bin`, so the row runs on every host).
 *
 * After the fold: exit 1 (one failed row), the first row is ONE named fail row
 * carrying the resolution error, the second row still runs and reports, and
 * the handshake census still carries both rows. On 836f581d8 the same run
 * exits 2 with the raw class name and stack in stderr and no report at all.
 *
 * The child gets a production-shaped env: the test harness's own `PI_LENS_*`
 * variables are stripped — `PI_LENS_DISABLE_TOOL_INSTALL=1` alone short-
 * circuits the second row's client wait into an instant ⚠ skip (measured:
 * 796 ms vs 3.6 s with the real tsserver handshake) — and the home pins are
 * re-added. `withScratchHome` honours a caller-set `PI_LENS_HOME` (#2506), so
 * the census is read back from the home the test pinned, not a scratch dir.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { mergeWindowsEnvironment } from "../../clients/safe-spawn.js";
import { requireBuiltDist } from "../support/require-built-dist.js";

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);
const SMOKE_ENTRY = path.join(repoRoot, "scripts", "smoke-tools.mjs");
// The two-row run is a few seconds on a quiet host (row 1 throws at bootstrap,
// row 2 handshakes the pinned tsserver); the kill guard leaves headroom for a
// loaded runner without letting a wedged child hang the suite.
const CHILD_TIMEOUT_MS = 45_000;

beforeAll(() => {
	requireBuiltDist(
		repoRoot,
		"clients/lsp/index.js",
		"clients/lsp/session-roots.js",
		"clients/command-path.js",
	);
});

const tmpDirs: string[] = [];
function freshTmpDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tmpDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function hasPyrightLauncher(dir: string): boolean {
	return ["pyright", "pyright.cmd", "pyright.exe"].some((name) =>
		fs.existsSync(path.join(dir, name)),
	);
}

function runHandshake(
	entry = SMOKE_ENTRY,
	args = ["--lsp", "python-explicit-command", "typescript-clean"],
	prepareHome?: (home: string) => void,
): {
	status: number | null;
	stdout: string;
	stderr: string;
	home: string;
} {
	const home = freshTmpDir("pi-lens-6129-home-");
	const dataDir = freshTmpDir("pi-lens-6129-data-");
	prepareHome?.(home);
	// The child must see a production-shaped env: every harness PI_LENS_*/
	// PILENS_* variable is stripped first (the suite's own tool template,
	// install-disable flag and config path would otherwise shape the child's
	// server resolution), then the home pins go through the shared composer
	// (#4590): one PATH spelling over the inherited base, Windows-safe.
	const inherited: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value === undefined) continue;
		if (key.startsWith("PI_LENS_") || key.startsWith("PILENS_")) continue;
		inherited[key] = value;
	}
	const env = mergeWindowsEnvironment(inherited, {
		// #6129 F9: drop every inherited PATH directory that holds a pyright
		// launcher, so "unresolvable" holds on a host with a global pyright.
		PATH: [
			path.join(repoRoot, "node_modules", ".bin"),
			...(inherited.PATH ?? "")
				.split(path.delimiter)
				.filter((dir) => dir && !hasPyrightLauncher(dir)),
		].join(path.delimiter),
		HOME: home,
		USERPROFILE: home,
		PI_LENS_HOME: home,
		PILENS_DATA_DIR: dataDir,
	});
	// Report CLIs write docs relative to their entry; use a scratch repo.
	if (entry !== SMOKE_ENTRY) {
		const scratch = freshTmpDir("pi-lens-report-cli-");
		fs.mkdirSync(path.join(scratch, "scripts"));
		fs.mkdirSync(path.join(scratch, "docs"));
		fs.copyFileSync(entry, path.join(scratch, "scripts", path.basename(entry)));
		for (const name of ["dist", "tests"])
			fs.symlinkSync(
				path.join(repoRoot, name),
				path.join(scratch, name),
				"junction",
			);
		for (const name of ["lib", "smoke-tools.mjs"])
			fs.symlinkSync(
				path.join(repoRoot, "scripts", name),
				path.join(scratch, "scripts", name),
			);
		entry = path.join(scratch, "scripts", path.basename(entry));
	}
	const result = spawnSync(process.execPath, [entry, ...args], {
		cwd: repoRoot,
		env,
		encoding: "utf8",
		timeout: CHILD_TIMEOUT_MS,
	});
	if (result.error) {
		throw new Error(
			`smoke-tools --lsp child failed to run: ${result.error.message}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
		);
	}
	if (result.signal) {
		throw new Error(
			`smoke-tools --lsp child was killed by ${result.signal} (likely the ${CHILD_TIMEOUT_MS}ms timeout)\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
		);
	}
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
		home,
	};
}

describe("smoke-tools --lsp: one unresolvable row fails by name and the run still completes (#6129 F7)", () => {
	it(
		"reports the unresolvable row as one named fail row, runs the next row, and still writes the census",
		{ timeout: 60_000 },
		() => {
			const { status, stdout, stderr, home } = runHandshake();

			// The 836f581d8 abort shape: exit 2, the raw class name and stack in
			// stderr, and no row report at all.
			expect(
				status,
				`child exited ${status}; stdout:\n${stdout}\nstderr:\n${stderr}`,
			).toBe(1);
			expect(stderr).not.toMatch(/FixtureCommandResolutionError:/);
			expect(stderr).not.toMatch(/at async runLspHandshake/);

			// The first row: ONE named fail row carrying the resolution error.
			const failedRow = stdout
				.split("\n")
				.find(
					(line) =>
						line.trimStart().startsWith("✗") &&
						line.includes("python-explicit-command"),
				);
			expect(
				failedRow,
				`expected a named failed python-explicit-command row:\n${stdout}\nstderr:\n${stderr}`,
			).toBeDefined();
			expect(failedRow).toContain(
				"fixture command resolution failed: pyright was not found on PATH",
			);

			// The second row still ran and reported (a pass, fail or an
			// unavailable skip all prove the loop continued; the row's own
			// verdict is the nightly's claim, not this case's).
			const secondRow = stdout
				.split("\n")
				.find(
					(line) =>
						/^[✓✗⚠≈]/.test(line.trimStart()) &&
						line.includes("typescript-clean"),
				);
			expect(
				secondRow,
				`expected the typescript-clean row to run and report:\n${stdout}\nstderr:\n${stderr}`,
			).toBeDefined();

			// The census write is reached: both rows are in it. The child honours
			// the caller's PI_LENS_HOME (#2506), so the census is where this test
			// pinned it.
			const census = JSON.parse(
				fs.readFileSync(path.join(home, "lsp-handshake-census.json"), "utf8"),
			);
			expect(census["python-explicit-command"]?.state).toBe("fail");
			expect(census["typescript-clean"]).toBeDefined();
		},
	);
});

// #6129 DfYeO: report producers must reach their report after bootstrap fails.
describe.each([
	["characterize-lsp.mjs", "Diagnostic-mode matrix"],
	["server-capabilities.mjs", "Wrote docs/servercapabilities.md"],
])("report producer %s", (script, report) => {
	it(
		"contains an unresolvable explicit command in its named row",
		{ timeout: 60_000 },
		() => {
			const result = runHandshake(path.join(repoRoot, "scripts", script), [
				"python-explicit-command",
			]);
			expect(result.status, result.stderr).toBe(0);
			expect(result.stderr).not.toContain("FixtureCommandResolutionError:");
			expect(result.stdout + result.stderr).toContain(report);
			expect(result.stdout + result.stderr).toContain(
				"fixture command resolution failed:",
			);
			expect(result.stdout + result.stderr).toContain(
				"python-explicit-command",
			);
		},
	);
});

// DfYeO: exercise the real installed-tool lookup without starting an LSP.
it(
	"discovers managed pyright outside PATH without a resolvedTools map",
	{ timeout: 60_000 },
	() => {
		const entry = path.join(
			freshTmpDir("pi-lens-override-probe-"),
			"override.mjs",
		);
		fs.writeFileSync(
			entry,
			`import { LSP_FIXTURES } from ${JSON.stringify(new URL("../../scripts/smoke-tools.mjs", import.meta.url).href)};
console.log(JSON.stringify(await LSP_FIXTURES.find(f => f.lang === "python-explicit-command").serverOverrides({})));`,
		);
		const result = runHandshake(entry, [], (home) => {
			const bin = path.join(home, "tools", "node_modules", ".bin");
			fs.mkdirSync(bin, { recursive: true });
			// Version-only process boundary fixture: copied from real pyright --version.
			fs.writeFileSync(
				path.join(bin, "pyright"),
				`#!${process.execPath}\nconsole.log("pyright 1.1.407");\n`,
				{ mode: 0o755 },
			);
			// Windows finds a managed bin by its shim, never the bare name, so
			// without `pyright.cmd` the store lookup missed and the fixture read
			// "pyright was not found on PATH" (#6122, weekly run 50021718199).
			if (process.platform === "win32")
				fs.writeFileSync(
					path.join(bin, "pyright.cmd"),
					"@echo pyright 1.1.407\r\n",
				);
			fs.writeFileSync(path.join(bin, "pyright-langserver"), "", {
				mode: 0o755,
			});
		});
		expect(result.status, result.stderr).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual({
			python: {
				command: path.join(
					result.home,
					"tools",
					"node_modules",
					".bin",
					"pyright-langserver",
				),
			},
		});
	},
);

describe("smoke-tools --lsp: a named server must still report the declared message (#6501)", () => {
	it(
		"fails a row that names its server and finds no matching diagnostic",
		{ timeout: 60_000 },
		() => {
			// Recurrence: the identity check ended the row with a pass, so the
			// OmniSharp row never read its declared finding.
			// `runHandshake` runs an entry beside links to `lib`, `dist` and `tests`.
			const copy = path.join(freshTmpDir("pi-lens-6501-"), "smoke-copy.mjs");
			const source = fs.readFileSync(SMOKE_ENTRY, "utf8");
			const changed = source.replace(
				'expectServerId: "typescript",',
				'expectServerId: "typescript",\n\t\tfinding: { server: "typescript", line: 1, message: "no such diagnostic" },\n\t\thandshakeJudgesFinding: true,',
			);
			expect(changed).not.toBe(source);
			fs.writeFileSync(copy, changed);
			const { status, stdout, stderr } = runHandshake(copy, [
				"--lsp",
				"typescript",
			]);
			expect(stdout, stderr).toContain(
				"did not serve the seeded finding (typescript line 1: no such diagnostic)",
			);
			expect(status).toBe(1);
		},
	);
});
