import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { resolvePackagePath } from "../../clients/package-root.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";

// The autofix path must consume the SAME config-args seam as the lint runner
// (#1247). Mock the two seams it touches — tool resolution and the
// before/after diff — so we can assert the exact markdownlint invocation
// without a real binary.
vi.mock(
	"../../clients/dispatch/runners/utils/runner-helpers.js",
	async (importOriginal) => {
		const original =
			await importOriginal<
				typeof import("../../clients/dispatch/runners/utils/runner-helpers.js")
			>();
		return {
			...original,
			resolveToolCommandWithInstallFallback: vi
				.fn()
				.mockResolvedValue("markdownlint-cli2"),
		};
	},
);

vi.mock("../../clients/file-utils.js", async (importOriginal) => {
	const original =
		await importOriginal<typeof import("../../clients/file-utils.js")>();
	return {
		...original,
		detectFileChangedAfterCommand: vi
			.fn()
			.mockResolvedValue({ changed: false }),
	};
});

import { detectFileChangedAfterCommand } from "../../clients/file-utils.js";
import { runAutofix } from "../../clients/pipeline.js";
import { pinFixtureHome } from "./test-utils.js";

const markdownlintCoreJson = resolvePackagePath(
	import.meta.url,
	"config/markdownlint/core.json",
);

describe("runAutofix markdownlint config seam (#1247)", () => {
	let tmpDir: string;

	beforeEach(() => {
		setProjectTrustState("trusted");
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-autofix-md-"));
		// Keep the fixture aligned with the resolver's real package identity.
		fs.writeFileSync(
			path.join(tmpDir, "package.json"),
			JSON.stringify({ devDependencies: { "markdownlint-cli2": "^0.23.2" } }),
		);
		fs.writeFileSync(
			path.join(tmpDir, "package-lock.json"),
			JSON.stringify({
				lockfileVersion: 3,
				packages: {
					"": {},
					"node_modules/markdownlint-cli2": { version: "0.23.2" },
				},
			}),
		);
		vi.mocked(detectFileChangedAfterCommand).mockClear();
		vi.mocked(detectFileChangedAfterCommand).mockResolvedValue({
			changed: false,
		});
	});

	afterEach(() => {
		resetProjectTrust();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("passes the package-owned core.json to markdownlint --fix when the project has no config", async () => {
		const file = path.join(tmpDir, "doc.md");
		fs.writeFileSync(
			file,
			"# Title\n\nsome long line " + "x".repeat(200) + "\n",
		);

		await runAutofix(
			file,
			tmpDir,
			() => false,
			() => {},
			{
				biomeClient: {} as never,
				ruffClient: {} as never,
				fixedThisTurn: new Set<string>(),
			},
		);

		const calls = vi
			.mocked(detectFileChangedAfterCommand)
			.mock.calls.filter(([, , args]) => args.includes("--fix"));
		expect(calls.length).toBeGreaterThan(0);
		const args = calls[0][2];
		expect(args).toContain("--config");
		expect(args).toContain(markdownlintCoreJson);
		expect(args.indexOf("--config")).toBeLessThan(args.indexOf("--fix"));
	});

	// #5544 round 2: the autofix surface hands cli2 the same path string the lint
	// runner does, and cli2 matches `ignores` against it. With an absolute target
	// in a lane under `.claude/`, `--fix` reported `Linting: 0 files` and rewrote
	// nothing, so a fixable finding stayed fixable forever with no signal.
	it("hands --fix the project-relative target so the project's ignores can match it", async () => {
		const project = path.join(tmpDir, ".claude/worktrees/lane1");
		fs.mkdirSync(project, { recursive: true });
		// A worktree lane checks out the project's own package.json and
		// lockfile: the lane is its own project root, so autofix checks and
		// runs from it (#5891 r6).
		for (const name of ["package.json", "package-lock.json"]) {
			fs.copyFileSync(path.join(tmpDir, name), path.join(project, name));
		}
		fs.writeFileSync(
			path.join(project, ".markdownlint-cli2.jsonc"),
			'{ "ignores": ["**/.claude/**"] }\n',
		);
		const file = path.join(project, "doc.md");
		fs.writeFileSync(file, "# Title\n\n\n\nx\n");

		await runAutofix(
			file,
			project,
			() => false,
			() => {},
			{
				biomeClient: {} as never,
				ruffClient: {} as never,
				fixedThisTurn: new Set<string>(),
			},
		);

		const calls = vi
			.mocked(detectFileChangedAfterCommand)
			.mock.calls.filter(([, , args]) => args.includes("--fix"));
		expect(calls.length).toBeGreaterThan(0);
		const args = calls[0][2];
		// The change-detection target stays absolute; only the CLI argument moves.
		expect(calls[0][0]).toBe(file);
		expect(args).toContain("doc.md");
		expect(args).not.toContain(file);
	});

	it("does NOT pass --config when the project ships its own markdownlint config", async () => {
		fs.writeFileSync(path.join(tmpDir, ".markdownlint.json"), "{}");
		const file = path.join(tmpDir, "doc.md");
		fs.writeFileSync(file, "# Title\n");

		await runAutofix(
			file,
			tmpDir,
			() => false,
			() => {},
			{
				biomeClient: {} as never,
				ruffClient: {} as never,
				fixedThisTurn: new Set<string>(),
			},
		);

		const calls = vi
			.mocked(detectFileChangedAfterCommand)
			.mock.calls.filter(([, , args]) => args.includes("--fix"));
		expect(calls.length).toBeGreaterThan(0);
		const args = calls[0][2];
		expect(args).not.toContain("--config");
	});

	it("passes --no-globs on the lockfile route when a cli2 config defines positive globs (F2)", async () => {
		fs.writeFileSync(
			path.join(tmpDir, ".markdownlint-cli2.jsonc"),
			'{ "globs": ["*.md"] }\n',
		);
		const file = path.join(tmpDir, "doc.md");
		fs.writeFileSync(file, "# Title\n");

		await runAutofix(
			file,
			tmpDir,
			() => false,
			() => {},
			{
				biomeClient: {} as never,
				ruffClient: {} as never,
				fixedThisTurn: new Set<string>(),
			},
		);

		const calls = vi
			.mocked(detectFileChangedAfterCommand)
			.mock.calls.filter(([, , args]) => args.includes("--fix"));
		expect(calls.length).toBeGreaterThan(0);
		const args = calls[0][2];
		expect(args).toContain("--no-globs");
		expect(args.indexOf("--no-globs")).toBeLessThan(args.indexOf("--fix"));
	});

	it("declines on the lockfile route when a cli2 config defines negative globs (F2)", async () => {
		fs.writeFileSync(
			path.join(tmpDir, ".markdownlint-cli2.jsonc"),
			'{ "globs": ["!doc.md"] }\n',
		);
		const file = path.join(tmpDir, "doc.md");
		fs.writeFileSync(file, "# Title\n");

		await runAutofix(
			file,
			tmpDir,
			() => false,
			() => {},
			{
				biomeClient: {} as never,
				ruffClient: {} as never,
				fixedThisTurn: new Set<string>(),
			},
		);

		expect(detectFileChangedAfterCommand).not.toHaveBeenCalled();
	});

	it("declines on the lockfile route when the target filename contains glob metacharacters (F2)", async () => {
		const file = path.join(tmpDir, "[R]EADME.md");
		fs.writeFileSync(file, "# Title\n");

		await runAutofix(
			file,
			tmpDir,
			() => false,
			() => {},
			{
				biomeClient: {} as never,
				ruffClient: {} as never,
				fixedThisTurn: new Set<string>(),
			},
		);

		expect(detectFileChangedAfterCommand).not.toHaveBeenCalled();
	});

	function declineReasons(): string[] {
		const out: string[] = [];
		for (const entry of getDegradationSummary()) {
			for (const r of entry.latestReasons) {
				if (r.subject === "node:markdownlint") out.push(r.reason);
			}
		}
		return out;
	}

	it("declines when the rules file exceeds the 1 MiB cap, with its own reason (F13)", async () => {
		resetDegradationLedger();
		fs.writeFileSync(
			path.join(tmpDir, ".markdownlint.json"),
			`{"x": "${"a".repeat(1024 * 1024)}"}\n`,
		);
		const file = path.join(tmpDir, "doc.md");
		fs.writeFileSync(file, "# Title\n");

		await runAutofix(
			file,
			tmpDir,
			() => false,
			() => {},
			{
				biomeClient: {} as never,
				ruffClient: {} as never,
				fixedThisTurn: new Set<string>(),
			},
		);

		expect(detectFileChangedAfterCommand).not.toHaveBeenCalled();
		expect(declineReasons()).toEqual([
			"the markdownlint rules config exceeds the 1 MiB admission cap",
		]);
	});

	it("declines an executable cli2 config with its own reason (F13)", async () => {
		resetDegradationLedger();
		fs.writeFileSync(
			path.join(tmpDir, ".markdownlint-cli2.cjs"),
			"module.exports = {};\n",
		);
		const file = path.join(tmpDir, "doc.md");
		fs.writeFileSync(file, "# Title\n");

		await runAutofix(
			file,
			tmpDir,
			() => false,
			() => {},
			{
				biomeClient: {} as never,
				ruffClient: {} as never,
				fixedThisTurn: new Set<string>(),
			},
		);

		expect(detectFileChangedAfterCommand).not.toHaveBeenCalled();
		expect(declineReasons()).toEqual([
			"the markdownlint-cli2 executable config (.cjs/.mjs) cannot be evaluated safely",
		]);
	});

	// Recurrence: #5891 r4 (Greptile P1). The admission sent a plain executable
	// rules file through the JSON parser, so a trusted project whose only rules
	// file is `module.exports = {…}` lost the autofix master runs for it. The
	// trust gate upstream already decided this project's code may run.
	it.each([
		[".markdownlint.cjs", "module.exports = { MD013: false };\n"],
		[".markdownlint.mjs", "export default { MD013: false };\n"],
	])(
		"runs --fix in a trusted project whose only rules file is %s",
		async (name, body) => {
			resetDegradationLedger();
			fs.writeFileSync(path.join(tmpDir, name), body);
			const file = path.join(tmpDir, "doc.md");
			fs.writeFileSync(file, "# Title\n");

			await runAutofix(
				file,
				tmpDir,
				() => false,
				() => {},
				{
					biomeClient: {} as never,
					ruffClient: {} as never,
					fixedThisTurn: new Set<string>(),
				},
			);

			const calls = vi
				.mocked(detectFileChangedAfterCommand)
				.mock.calls.filter(([, , args]) => args.includes("--fix"));
			expect(calls.length).toBeGreaterThan(0);
			expect(calls[0][2]).not.toContain("--config");
			expect(declineReasons()).toEqual([]);
		},
	);

	it("declines an executable plain rules file over the 1 MiB cap, with the cap reason", async () => {
		resetDegradationLedger();
		fs.writeFileSync(
			path.join(tmpDir, ".markdownlint.cjs"),
			`module.exports = { x: "${"a".repeat(1024 * 1024)}" };\n`,
		);
		const file = path.join(tmpDir, "doc.md");
		fs.writeFileSync(file, "# Title\n");

		await runAutofix(
			file,
			tmpDir,
			() => false,
			() => {},
			{
				biomeClient: {} as never,
				ruffClient: {} as never,
				fixedThisTurn: new Set<string>(),
			},
		);

		expect(detectFileChangedAfterCommand).not.toHaveBeenCalled();
		expect(declineReasons()).toEqual([
			"the markdownlint rules config exceeds the 1 MiB admission cap",
		]);
	});

	it("declines on the lockfile route when the plain rules file is unparseable, with its record (AFCMD)", async () => {
		resetDegradationLedger();
		fs.writeFileSync(path.join(tmpDir, ".markdownlint.json"), "{ not json\n");
		const file = path.join(tmpDir, "doc.md");
		fs.writeFileSync(file, "# Title\n");

		await runAutofix(
			file,
			tmpDir,
			() => false,
			() => {},
			{
				biomeClient: {} as never,
				ruffClient: {} as never,
				fixedThisTurn: new Set<string>(),
			},
		);

		expect(detectFileChangedAfterCommand).not.toHaveBeenCalled();
		// #5891 r4 (CodeRabbit AKWZc): a file that reads but does not parse
		// names the parse cause, not the read failure it was reported as.
		expect(declineReasons()).toEqual([
			"the markdownlint rules config cannot be parsed",
		]);
	});

	function fixDoc(file: string) {
		return runAutofix(
			file,
			tmpDir,
			() => false,
			() => {},
			{
				biomeClient: {} as never,
				ruffClient: {} as never,
				fixedThisTurn: new Set<string>(),
			},
		);
	}

	// Recurrence: #5891 r4 (CodeRabbit AKWZf). CLI2 loads its options file and
	// its plain rules file separately, but admission checked only the first
	// file found, so an empty options file let an oversized rules file through.
	it("checks the plain rules file too when a cli2 options file exists", async () => {
		resetDegradationLedger();
		fs.writeFileSync(path.join(tmpDir, ".markdownlint-cli2.jsonc"), "{}\n");
		fs.writeFileSync(
			path.join(tmpDir, ".markdownlint.json"),
			`{"x": "${"a".repeat(1024 * 1024)}"}\n`,
		);
		const file = path.join(tmpDir, "doc.md");
		fs.writeFileSync(file, "# Title\n");

		await fixDoc(file);

		expect(detectFileChangedAfterCommand).not.toHaveBeenCalled();
		expect(declineReasons()).toEqual([
			"the markdownlint rules config exceeds the 1 MiB admission cap",
		]);
	});

	// Recurrence: #5891 r4 (CodeRabbit AKWZe). Presence counted
	// `.markdownlint-cli2.yml` but discovery skipped it, so the lockfile route
	// ran --fix with no admission of that file while the PATH route declined.
	// CLI2 (0.23.3 through 0.24.2) never reads that name, so --fix would run
	// with no project config: both routes now decline it.
	it("declines a .markdownlint-cli2.yml on the lockfile route too", async () => {
		resetDegradationLedger();
		fs.writeFileSync(
			path.join(tmpDir, ".markdownlint-cli2.yml"),
			"config:\n  MD013: false\n",
		);
		const file = path.join(tmpDir, "doc.md");
		fs.writeFileSync(file, "# Title\n");

		await fixDoc(file);

		expect(detectFileChangedAfterCommand).not.toHaveBeenCalled();
		expect(declineReasons()).toEqual([
			"markdownlint-cli2 does not read .markdownlint-cli2.yml",
		]);
	});

	// Recurrence: #5891 r4 (CodeRabbit AKWZO). On POSIX `docs\README.md` is
	// one file name; the target builder turned the backslash into a separator,
	// so --fix named the nested `docs/README.md` instead.
	it.skipIf(process.platform === "win32")(
		"declines a POSIX target whose name holds a backslash",
		async () => {
			resetDegradationLedger();
			fs.mkdirSync(path.join(tmpDir, "docs"));
			fs.writeFileSync(path.join(tmpDir, "docs", "README.md"), "# Nested\n");
			const file = path.join(tmpDir, "docs\\README.md");
			fs.writeFileSync(file, "# Title\n");

			await fixDoc(file);

			expect(detectFileChangedAfterCommand).not.toHaveBeenCalled();
			expect(declineReasons()).toEqual([
				"the markdownlint target cannot be passed as a safe glob",
			]);
		},
	);

	// Recurrence: #5891 r5 (CodeRabbit ALcJU). A directory at the plain
	// family's name erased the cli2 options file already selected, so the
	// lockfile route read "no config" and ran --fix with nothing admitted.
	it("declines when a config name is a directory, keeping the selected config", async () => {
		resetDegradationLedger();
		fs.writeFileSync(
			path.join(tmpDir, ".markdownlint-cli2.cjs"),
			"module.exports = {};\n",
		);
		fs.mkdirSync(path.join(tmpDir, ".markdownlint.json"));
		const file = path.join(tmpDir, "doc.md");
		fs.writeFileSync(file, "# Title\n");

		await fixDoc(file);

		expect(detectFileChangedAfterCommand).not.toHaveBeenCalled();
		expect(declineReasons()).toEqual([
			"the markdownlint config .markdownlint.json is not a regular file",
		]);
	});

	// Same recurrence: a stat that throws (here a symlink loop) is a discovery
	// failure, not an absent config.
	it.skipIf(process.platform === "win32")(
		"declines when a config name cannot be stat'ed",
		async () => {
			resetDegradationLedger();
			fs.symlinkSync(
				".markdownlint.yaml",
				path.join(tmpDir, ".markdownlint.yaml"),
			);
			const file = path.join(tmpDir, "doc.md");
			fs.writeFileSync(file, "# Title\n");

			await fixDoc(file);

			expect(detectFileChangedAfterCommand).not.toHaveBeenCalled();
			expect(declineReasons()).toEqual([
				expect.stringMatching(
					/^failed to stat markdownlint-cli2 config: ELOOP/,
				),
			]);
		},
	);

	// Same recurrence (AMtns): discovery never checks a home-level base, so
	// --fix must not run from it (or from a cwd under it) unchecked.
	// The home lives outside the fixture root teardown deletes (#5891 r7,
	// Greptile AS8VY: AGENTS.md's pinFixtureHome rule).
	it("declines when the project base is the home directory", async () => {
		resetDegradationLedger();
		const { home, restore } = pinFixtureHome("md-home-base");
		for (const name of ["package.json", "package-lock.json"]) {
			fs.copyFileSync(path.join(tmpDir, name), path.join(home, name));
		}
		const file = path.join(home, "doc.md");
		fs.writeFileSync(file, "# Title\n");

		try {
			await runAutofix(
				file,
				home,
				() => false,
				() => {},
				{
					biomeClient: {} as never,
					ruffClient: {} as never,
					fixedThisTurn: new Set<string>(),
				},
			);
		} finally {
			restore();
		}

		expect(detectFileChangedAfterCommand).not.toHaveBeenCalled();
		// F15: the decline is the agreement kind, not only its reason text.
		expect(
			getDegradationSummary().filter((group) =>
				group.latestReasons.some((r) => r.subject === "node:markdownlint"),
			),
		).toEqual([
			expect.objectContaining({
				kind: "autofix-agreement-unavailable",
				latestReasons: [
					{
						subject: "node:markdownlint",
						reason:
							"the markdownlint project base is at or above the home directory",
					},
				],
			}),
		]);
	});

	// Recurrence: #5891 r6 (CodeRabbit AMtns). Discovery checked the project
	// base, but with no config there --fix ran from the nested session cwd,
	// where CLI2 took that directory's unchecked options file as its
	// top-level one (here negative globs, which --no-globs drops).
	it("runs --fix from the base discovery checked, not a nested session cwd", async () => {
		const docs = path.join(tmpDir, "docs");
		fs.mkdirSync(docs);
		fs.writeFileSync(
			path.join(docs, ".markdownlint-cli2.jsonc"),
			'{ "globs": ["!doc.md"] }\n',
		);
		const file = path.join(docs, "doc.md");
		fs.writeFileSync(file, "# Title\n");

		await runAutofix(
			file,
			docs,
			() => false,
			() => {},
			{
				biomeClient: {} as never,
				ruffClient: {} as never,
				fixedThisTurn: new Set<string>(),
			},
		);

		const fixes = vi
			.mocked(detectFileChangedAfterCommand)
			.mock.calls.filter(([, , args]) => args.includes("--fix"));
		expect(fixes.map(([, , args, cwd]) => [args.at(-1), cwd])).toEqual([
			["docs/doc.md", fs.realpathSync(tmpDir)],
		]);
	});
});
