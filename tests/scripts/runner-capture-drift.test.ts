/**
 * The nightly re-capture stages only fixtures whose content moved (#5951).
 *
 * Recurrence this prevents: helm 4 (#4453), golangci-lint v2 (#4455), vitest 5
 * (#5257), ast-grep 0.51.1 (#5424) and credo's exit bitmask (#5608) reached
 * users while the replay suite stayed green on bytes frozen at an older tool
 * version. Two failures would make the nightly useless: a date-only difference
 * counted as drift (a PR every night, so it is ignored), and a real change
 * read as no drift (the frozen bytes win again). The capture itself is the
 * seam this suite replaces: it needs real tools, so the nightly runs it and
 * this suite drives the comparison, staging and restore around it.
 */

import * as fs from "node:fs";
import nodeFs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	diffFixtureTrees,
	envelopeChanges,
	FIXTURE_ROOT,
	renderDriftBody,
	runCaptureDrift,
	stableText,
} from "../../scripts/runner-capture-drift.mjs";
import {
	CAPTURES,
	selectCaptures,
} from "../../scripts/capture-runner-fixtures.mjs";
import { markdownTokens } from "../../scripts/lib/markdown-lexer.mjs";
import { setupTestEnvironment } from "../clients/test-utils.js";
import { listCapturedOutputs } from "../helpers/captured-runner-output.js";
import { assertNonEmptyScan } from "../support/sweep-kit.js";

type Envelope = Record<string, unknown> & {
	provenance: Record<string, unknown>;
};

function envelope(over: Partial<Envelope> = {}): Envelope {
	const { provenance, ...rest } = over;
	return {
		provenance: {
			runner: "taplo",
			tool: "taplo",
			version: "0.9.3",
			capturedAt: "2026-10-15",
			...provenance,
		},
		file: "bad.toml",
		exitCode: 1,
		stdout: "error: expected value\nline 2\n",
		stderr: "",
		availability: [{ command: "taplo", argv: ["--version"], version: "0.9.3" }],
		clean: { exitCode: 0, stdout: "", stderr: "" },
		...rest,
	};
}

let root: string;
let cleanup: () => void;
const fixturePath = (runner: string, name: string) =>
	path.join(root, FIXTURE_ROOT, runner, `${name}.captured.json`);

function write(runner: string, name: string, value: unknown) {
	const file = fixturePath(runner, name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${JSON.stringify(value, null, "\t")}\n`);
}

beforeEach(() => {
	const env = setupTestEnvironment("pi-lens-drift-test-");
	root = env.tmpDir;
	cleanup = env.cleanup;
});
afterEach(() => cleanup());

describe("envelopeChanges", () => {
	it("reads a date-only difference as no drift", () => {
		const before = envelope();
		const after = envelope({
			provenance: { ...before.provenance, capturedAt: "2026-12-09" },
		});
		expect(envelopeChanges(before, after)).toEqual([]);
	});

	it("names each field that moved", () => {
		const before = envelope();
		const after = envelope({
			provenance: { ...before.provenance, version: "0.10.0" },
			exitCode: 2,
			stdout: "error: expected value\nline 2 changed\n",
			stderr: "warn\n",
			availability: [],
			clean: { exitCode: 1, stdout: "x", stderr: "" },
		});
		expect(envelopeChanges(before, after)).toEqual([
			"version 0.9.3 → 0.10.0",
			"exit 1 → 2",
			'stdout "line 2" → "line 2 changed"',
			'stderr "" → "warn"',
			"availability probe answers",
			"clean run",
		]);
	});

	it("reads a change in any other provenance field as drift", () => {
		const before = envelope();
		const after = envelope({
			provenance: { ...before.provenance, argv: ["lint", "--new-flag"] },
		});
		expect(envelopeChanges(before, after)).toEqual(["provenance or file"]);
	});
});

// Recurrence this prevents: the first branch dispatch of the nightly (run
// 48259608364, 2026-12-09) listed 21 of 36 comparable fixtures as drifted.
// ktlint's stdout opens with a wall-clock stamp and dotnet-build prints a
// restore duration, so an unchanged tool staged a refresh PR every night, the
// "a PR every night, so it is ignored" failure the script header names.
describe("volatile measurements are not drift", () => {
	// Each case carries its own inline input. A case that read its timing token
	// from a committed fixture would red on the nightly refresh that moves that
	// token (defect shape 59), so the value a case pins is the case's own.

	it("reads a wall-clock stamp that moved as no drift (ktlint)", () => {
		const stdout =
			"00:55:35.632 [main] WARN com.pinterest.ktlint.cli.internal.KtlintCommandLine -- Lint has found errors\n";
		const before = envelope({ stdout });
		const after = envelope({
			stdout: stdout.replace("00:55:35.632", "08:23:11.584"),
		});
		expect(after.stdout).not.toBe(before.stdout);
		expect(envelopeChanges(before, after)).toEqual([]);
	});

	it("reads a restore duration and an elapsed time that moved as no drift (dotnet-build, stdout and clean run)", () => {
		const stdout =
			"  Determining projects to restore...\n  Restored toolsmoke.csproj (in 1.92 sec).\nBuild FAILED.\n\nTime Elapsed 00:00:03.28\n";
		const clean =
			"  Determining projects to restore...\n  Restored toolsmoke.csproj (in 44 ms).\nBuild succeeded.\n\nTime Elapsed 00:00:00.75\n";
		const before = envelope({
			stdout,
			clean: { exitCode: 0, stdout: clean, stderr: "" },
		});
		const after = envelope({
			stdout: stdout
				.replace("(in 1.92 sec)", "(in 1 ms)")
				.replace("00:00:03.28", "00:00:00.51"),
			clean: {
				exitCode: 0,
				stdout: clean.replace("(in 44 ms)", "(in 2.5 sec)"),
				stderr: "",
			},
		});
		expect(after.stdout).not.toBe(before.stdout);
		expect(envelopeChanges(before, after)).toEqual([]);
	});

	it("reads a compile time in the clean run that moved as no drift (gleam-check)", () => {
		const stderr =
			"  Resolving versions\n   Checking smoke\n   Compiled in 0.27s\n";
		const before = envelope({ clean: { exitCode: 0, stdout: "", stderr } });
		const after = envelope({
			clean: {
				exitCode: 0,
				stdout: "",
				stderr: stderr.replace("0.27s", "0.31s"),
			},
		});
		expect(after.clean).not.toEqual(before.clean);
		expect(envelopeChanges(before, after)).toEqual([]);
	});

	it("reads ISO timestamps in JSON output and probes that moved as no drift (trivy-config)", () => {
		const stdout =
			'{"Results":[],"CreatedAt":"2026-10-18T01:25:59.688160453+03:00"}\n';
		const before = envelope({ stdout });
		const after = envelope({
			stdout: stdout.replace(
				/\d{4}-\d{2}-\d{2}T[\d:.]+\+03:00/g,
				"2026-12-09T08:23:11.584123456+00:00",
			),
		});
		expect(after.stdout).not.toBe(before.stdout);
		expect(envelopeChanges(before, after)).toEqual([]);
	});

	it("still reports a real change on the line that carries a timestamp", () => {
		const stdout =
			"00:55:35.632 [main] WARN com.pinterest.ktlint.cli.internal.KtlintCommandLine -- Lint has found errors\n";
		const before = envelope({ stdout });
		const after = envelope({
			stdout: stdout
				.replace("00:55:35.632", "08:23:11.584")
				.replace("Lint has found errors", "Lint found problems"),
		});
		const changes = envelopeChanges(before, after);
		expect(changes).toHaveLength(1);
		expect(changes[0]).toMatch(/^stdout /);
		expect(changes[0]).toContain("Lint found problems");
	});

	it("still reports a changed exit code or a changed diagnostic next to a duration", () => {
		const stderr =
			"  Resolving versions\n   Checking smoke\n   Compiled in 0.27s\n";
		const before = envelope({ clean: { exitCode: 0, stdout: "", stderr } });
		const after = envelope({
			clean: {
				exitCode: 0,
				stdout: "",
				stderr: stderr.replace(
					"Compiled in 0.27s",
					"Compiled with warnings in 0.31s",
				),
			},
		});
		expect(envelopeChanges(before, after)).toEqual(["clean run"]);
	});

	// Recurrence this prevents: the same branch run wrote provenance keys in a
	// different order than the committed ktlint and gleam fixtures
	// (`versionArgv` before `workspace`), and the whole-object compare read key
	// order as a "provenance or file" change once the timing was ignored.
	it("reads a different key order as no drift, in the provenance, the probes and the clean run", () => {
		const before = envelope({
			availability: [
				{ command: "taplo", argv: ["--version"], version: "0.9.3" },
			],
			clean: { exitCode: 0, stdout: "", stderr: "" },
		}) as Envelope & { clean: Record<string, unknown> };
		before.provenance = {
			...before.provenance,
			workspace: "w",
			versionArgv: ["--version"],
		};
		const after = {
			provenance: Object.fromEntries(
				Object.entries(before.provenance).reverse(),
			),
			clean: { stderr: "", stdout: "", exitCode: 0 },
			availability: [
				{ version: "0.9.3", argv: ["--version"], command: "taplo" },
			],
			stderr: before.stderr,
			stdout: before.stdout,
			exitCode: before.exitCode,
			file: before.file,
		} as Envelope;
		expect(envelopeChanges(before, after)).toEqual([]);
	});

	// The volatile set is read off the committed corpus, not typed from memory:
	// every timing-shaped token the corpus holds is either normalised away or
	// named here as a stable value. A fixture captured tomorrow with a new
	// timing shape reds this test, so the normaliser is extended before the
	// nightly turns that shape into a PR every night.
	it("leaves no timing-shaped token in the committed corpus that is not a named stable value", () => {
		const timingShaped =
			/\d{1,2}:\d{2}:\d{2}|\d{4}-\d{2}-\d{2}|\b\d+(?:\.\d+)?\s?(?:ms|msec|secs?|seconds?|minutes?|mins?)\b|\b\d+\.\d+s\b/g;
		const leftovers: string[] = [];
		let normalised = 0;
		const fixtures = listCapturedOutputs();
		assertNonEmptyScan("committed runner fixtures", fixtures.length, 40);
		for (const fixture of fixtures) {
			const records = [
				fixture,
				...fixture.availability,
				...(fixture.clean ? [fixture.clean] : []),
			] as Array<{ stdout?: string; stderr?: string }>;
			for (const record of records) {
				for (const text of [record.stdout, record.stderr]) {
					if (typeof text !== "string") continue;
					const stable = stableText(text);
					if (stable !== text) normalised++;
					for (const match of stable.matchAll(timingShaped))
						leftovers.push(`${fixture.relPath}: ${match[0]}`);
				}
			}
		}
		assertNonEmptyScan(
			"fixture streams the normaliser rewrote",
			normalised,
			10,
		);
		expect([...new Set(leftovers)].sort()).toEqual([
			// detekt's technical-debt estimate is a property of the rule, not a measurement.
			"tests/fixtures/runner-output/detekt/real.captured.json: 10min",
		]);
	});
});

describe("runCaptureDrift", () => {
	/** The tree before the night, and a capture that rewrites it. */
	function seed() {
		write("taplo", "real", envelope());
		write(
			"shellcheck",
			"real",
			envelope({
				provenance: {
					runner: "shellcheck",
					tool: "shellcheck",
					version: "0.10.0",
					capturedAt: "2026-10-15",
				},
			}),
		);
		write(
			"vale",
			"real",
			envelope({
				provenance: {
					runner: "vale",
					tool: "vale",
					version: "3.0.0",
					capturedAt: "2026-10-15",
				},
			}),
		);
	}
	const before = () =>
		Object.fromEntries(
			["taplo", "shellcheck", "vale"].map((runner) => [
				runner,
				fs.readFileSync(fixturePath(runner, "real"), "utf8"),
			]),
		);

	it("stages only the fixtures whose content moved and leaves the tree as committed", () => {
		seed();
		const committed = before();
		const stageDir = path.join(root, "stage");
		const result = runCaptureDrift({
			root,
			stageDir,
			capture: () => {
				// taplo: date only. shellcheck: a new version and bytes. vale: untouched
				// because its tool is not installed tonight.
				write(
					"taplo",
					"real",
					envelope({
						provenance: {
							runner: "taplo",
							tool: "taplo",
							version: "0.9.3",
							capturedAt: "2026-12-09",
						},
					}),
				);
				write(
					"shellcheck",
					"real",
					envelope({
						provenance: {
							runner: "shellcheck",
							tool: "shellcheck",
							version: "0.11.0",
							capturedAt: "2026-12-09",
						},
						stdout: "new format\n",
					}),
				);
				return {
					status: 0,
					output:
						"2 captured, 2 skipped\n  skipped vale/real: Command failed: node /home/runner/x\n  skipped vale/real: again\n  skipped fish/old: frozen: why\n",
				};
			},
		});
		expect(result.drifted.map((entry) => entry.rel)).toEqual([
			path.join("shellcheck", "real.captured.json"),
		]);
		expect(result.skipped).toEqual(["fish/old (frozen)", "vale/real"]);
		// Staged at its repository path, the shape tool-smoke-prs overlays.
		const staged = path.join(
			stageDir,
			"files",
			FIXTURE_ROOT,
			"shellcheck",
			"real.captured.json",
		);
		expect(JSON.parse(fs.readFileSync(staged, "utf8")).provenance.version).toBe(
			"0.11.0",
		);
		expect(
			fs.existsSync(
				path.join(
					stageDir,
					"files",
					FIXTURE_ROOT,
					"taplo",
					"real.captured.json",
				),
			),
		).toBe(false);
		const body = fs.readFileSync(
			path.join(stageDir, "runner-drift.md"),
			"utf8",
		);
		expect(body).toContain("version 0.10.0 → 0.11.0");
		expect(body).toContain("- vale/real");
		expect(body).not.toContain("/home/runner");
		// The recapture never reaches a later step's tree, even the date-only one.
		expect(before()).toEqual(committed);
	});

	it("stages nothing on a quiet night, and still restores the tree", () => {
		seed();
		const committed = before();
		const stageDir = path.join(root, "stage");
		const result = runCaptureDrift({
			root,
			stageDir,
			capture: () => {
				write(
					"taplo",
					"real",
					envelope({
						provenance: {
							runner: "taplo",
							tool: "taplo",
							version: "0.9.3",
							capturedAt: "2026-12-09",
						},
					}),
				);
				return { status: 0, output: "1 captured, 0 skipped\n" };
			},
		});
		expect(result.drifted).toEqual([]);
		expect(fs.existsSync(stageDir)).toBe(false);
		expect(before()).toEqual(committed);
	});

	it("lists a fixture the baseline lacks as added, and removes it on restore", () => {
		seed();
		const stageDir = path.join(root, "stage");
		const result = runCaptureDrift({
			root,
			stageDir,
			capture: () => {
				write("taplo", "extra-case", envelope());
				return { status: 0, output: "" };
			},
		});
		expect(result.drifted).toEqual([
			expect.objectContaining({
				kind: "added",
				rel: path.join("taplo", "extra-case.captured.json"),
			}),
		]);
		expect(fs.existsSync(fixturePath("taplo", "extra-case"))).toBe(false);
	});

	it("restores the tree when the capture throws", () => {
		seed();
		const committed = before();
		expect(() =>
			runCaptureDrift({
				root,
				stageDir: path.join(root, "stage"),
				capture: () => {
					write("taplo", "real", envelope({ stdout: "half written" }));
					throw new Error("capture crashed");
				},
			}),
		).toThrow("capture crashed");
		expect(before()).toEqual(committed);
	});

	// Recurrence this prevents: CodeRabbit's probe of the first cut. A snapshot
	// copy that failed after one runner directory (ENOSPC, EACCES) still reached
	// the restore, which removed the committed tree and copied the partial
	// snapshot back: two of three committed fixtures were gone. The failure
	// needs a full disk, so the copy is the one seam this test fails.
	it("leaves the committed fixtures alone when the snapshot copy fails part-way", () => {
		seed();
		const committed = before();
		const tmpDirs = () =>
			fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("pi-lens-drift-"));
		const leakedBefore = tmpDirs();
		const realCp = nodeFs.cpSync;
		const spy = vi.spyOn(nodeFs, "cpSync").mockImplementation((from, to) => {
			const first = fs.readdirSync(String(from)).sort()[0];
			realCp(path.join(String(from), first), path.join(String(to), first), {
				recursive: true,
			});
			throw Object.assign(new Error("ENOSPC: no space left on device"), {
				code: "ENOSPC",
			});
		});
		let captured = false;
		try {
			expect(() =>
				runCaptureDrift({
					root,
					stageDir: path.join(root, "stage"),
					capture: () => {
						captured = true;
						return { status: 0, output: "" };
					},
				}),
			).toThrow("ENOSPC");
		} finally {
			spy.mockRestore();
		}
		expect(captured).toBe(false);
		expect(before()).toEqual(committed);
		expect(tmpDirs()).toEqual(leakedBefore);
	});

	it("passes a failed capture through, so a night that captured nothing is not read as quiet", () => {
		seed();
		const result = runCaptureDrift({
			root,
			stageDir: path.join(root, "stage"),
			capture: () => ({ status: 1, output: "0 captured, 3 skipped\n" }),
		});
		expect(result.captureStatus).toBe(1);
		expect(result.drifted).toEqual([]);
	});
});

// Recurrence this prevents: replayed on the branch run's artifact (48259608364),
// 12 of the 19 drifted fixtures came from a runner whose tool was OLDER than the
// fixture's (fish 3.7 over 4.9, helm 3.22 over 4.3, go 1.26 over 1.27). A bot PR
// that pushes those bytes back would replace newer evidence with older output,
// every night. The rule admits three known-good classes and holds the rest.
describe("a nightly never replaces a fixture with an older tool's output", () => {
	const platform = "linux-x64";
	function seedVersion(runner: string, version: string | undefined) {
		write(
			runner,
			"real",
			envelope({
				provenance: { runner, tool: runner, version, platform },
				stdout: "old bytes\n",
			}),
		);
	}
	function recapture(
		runner: string,
		version: string | undefined,
		stdout = "new bytes\n",
	) {
		write(
			runner,
			"real",
			envelope({
				provenance: { runner, tool: runner, version, platform },
				stdout,
			}),
		);
	}
	function night(
		seeds: Record<string, [string | undefined, string | undefined]>,
		summaryFile?: string,
	) {
		for (const [runner, [fixtureVersion]] of Object.entries(seeds))
			seedVersion(runner, fixtureVersion);
		return runCaptureDrift({
			root,
			stageDir: path.join(root, "stage"),
			summaryFile,
			capture: () => {
				for (const [runner, [, runnerVersion]] of Object.entries(seeds))
					recapture(runner, runnerVersion);
				return { status: 0, output: "" };
			},
		});
	}
	const stagedRunners = () => {
		const dir = path.join(root, "stage", "files", FIXTURE_ROOT);
		return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
	};

	it("re-captures a same-version byte change and a newer runner, holds an older or unreadable one", () => {
		const result = night({
			same: ["1.4.0", "1.4.0"],
			newer: ["0.9.3", "0.10.0"],
			older: ["0.10.0", "0.9.3"],
			noRunner: ["1.0.0", undefined],
			noFixture: ["not-a-version", "1.0.0"],
			bothMissing: [undefined, undefined],
			rebuilt: ["1.2.0-1ubuntu1", "1.2.0-2ubuntu1"],
		});
		expect(result.drifted.map((entry) => entry.rel).sort()).toEqual([
			path.join("newer", "real.captured.json"),
			path.join("same", "real.captured.json"),
		]);
		expect(result.drifted.map((entry) => entry.versionClass).sort()).toEqual([
			"newer",
			"same-version",
		]);
		expect(
			result.held.map((entry) => [entry.rel, entry.reason]).sort(),
		).toEqual([
			[path.join("bothMissing", "real.captured.json"), "version unknown"],
			[path.join("noFixture", "real.captured.json"), "version unknown"],
			[path.join("noRunner", "real.captured.json"), "version unknown"],
			[path.join("older", "real.captured.json"), "CI tool older than fixture"],
			[path.join("rebuilt", "real.captured.json"), "version unknown"],
		]);
		expect(
			result.held.find((entry) => entry.rel.startsWith("older")),
		).toMatchObject({ fixtureVersion: "0.10.0", runnerVersion: "0.9.3" });
		// Only the admitted classes reach the bot PR.
		expect(stagedRunners()).toEqual(["newer", "same"]);
		const body = fs.readFileSync(
			path.join(root, "stage", "runner-drift.md"),
			"utf8",
		);
		expect(body).toContain("version 0.9.3 → 0.10.0");
		// Held fixtures are listed apart from the table of what moved.
		expect(body).not.toContain("| `" + path.join("older", "real"));
		expect(body).toContain("Held, not re-captured (5)");
		expect(body).toContain(
			"CI tool older than fixture (fixture 0.10.0, runner 0.9.3)",
		);
	});

	it("lists the held fixtures with both versions in the step summary, and stages nothing when only held ones moved", () => {
		const summaryFile = path.join(root, "summary.md");
		const result = night(
			{ older: ["4.9.3", "3.7.0"], noRunner: ["1.0.0", ""] },
			summaryFile,
		);
		expect(result.drifted).toEqual([]);
		expect(fs.existsSync(path.join(root, "stage"))).toBe(false);
		const summary = fs.readFileSync(summaryFile, "utf8");
		expect(summary).toContain("CI tool older than fixture");
		expect(summary).toContain(path.join("older", "real.captured.json"));
		expect(summary).toContain("fixture 4.9.3");
		expect(summary).toContain("runner 3.7.0");
		expect(summary).toContain("version unknown");
		expect(summary).toContain(path.join("noRunner", "real.captured.json"));
	});

	it("writes no step summary when nothing is held", () => {
		const summaryFile = path.join(root, "summary.md");
		night({ same: ["1.4.0", "1.4.0"] }, summaryFile);
		expect(fs.existsSync(summaryFile)).toBe(false);
	});
});

describe("platform and frozen rows", () => {
	// Recurrence: 23 of the 51 committed fixtures came from Windows. A Linux
	// night rewrites their paths and line endings whatever the tool did, so
	// comparing them would open a PR every night about nothing.
	it("never compares a fixture committed from another platform", () => {
		write("taplo", "real", envelope({ provenance: { platform: "win32-x64" } }));
		const stageDir = path.join(root, "stage");
		const result = runCaptureDrift({
			root,
			stageDir,
			capture: () => {
				write(
					"taplo",
					"real",
					envelope({
						provenance: { platform: "linux-x64", version: "9.9.9" },
						stdout: "linux bytes\n",
					}),
				);
				return { status: 0, output: "" };
			},
		});
		expect(result.drifted).toEqual([]);
		expect(result.otherPlatform).toEqual([
			path.join("taplo", "real.captured.json"),
		]);
		expect(fs.existsSync(stageDir)).toBe(false);
	});

	it("compares a fixture captured on the same platform", () => {
		write("taplo", "real", envelope({ provenance: { platform: "linux-x64" } }));
		const result = runCaptureDrift({
			root,
			stageDir: path.join(root, "stage"),
			capture: () => {
				write(
					"taplo",
					"real",
					envelope({
						provenance: { platform: "linux-x64", version: "9.9.9" },
					}),
				);
				return { status: 0, output: "" };
			},
		});
		expect(result.drifted.map((entry) => entry.changes)).toEqual([
			["version 0.9.3 → 9.9.9"],
		]);
	});

	// Recurrence: the manifest told a maintainer to run the fish 3.3.1 row
	// alone with a 3.3.1 binary; a nightly on a newer fish would have replaced
	// that evidence with its own bytes (#4454).
	it("skips a frozen manifest row unless it is asked for", () => {
		const rows = [
			{ runner: "a", tool: "a", workspace: "w", file: "f", argv: [] },
			{
				runner: "b",
				tool: "b",
				workspace: "w",
				file: "f",
				argv: [],
				frozen: "x",
			},
		];
		expect(selectCaptures(rows, [], false)).toEqual({
			selected: [rows[0]],
			frozen: [rows[1]],
		});
		expect(selectCaptures(rows, [], true)).toEqual({
			selected: rows,
			frozen: [],
		});
		expect(selectCaptures(rows, ["b"], false).selected).toEqual([]);
		const nightly = selectCaptures(CAPTURES, [], false);
		expect(nightly.frozen.map((row) => `${row.runner}/${row.case}`)).toEqual([
			"fish-indent/syntax-stray-end-fish-3.3.1",
		]);
	});
});

// The body's pipe table as the lexer the PR body lint reads places it:
// the header is not a row, a backslash escapes the next character.
function tableRows(body: string): { text: string }[][] {
	const table = markdownTokens(body)
		.map(({ token }) => token)
		.find((token) => token.type === "table");
	return (table?.rows as { text: string }[][] | undefined) ?? [];
}

describe("diffFixtureTrees and renderDriftBody", () => {
	it("caps the table and counts the rest", () => {
		const drifted = Array.from({ length: 45 }, (_, i) => ({
			rel: `r${i}/real.captured.json`,
			kind: "changed" as const,
			tool: `t${i}`,
			changes: ["exit 0 → 1"],
		}));
		const body = renderDriftBody(drifted, [], 51);
		expect(body).toContain("45 of 51 comparable fixture(s) differ");
		expect(body).toContain("5 more");
		expect(body).toContain("Every fixture was re-captured.");
		expect(diffFixtureTrees(root, root).total).toBe(0);
	});

	// Recurrence: #6011. The PR body lint caps visible text at 5000 characters
	// and a bad night lists dozens of rows with 100-character diffs, so the body
	// that listed them all was refused as generated. The lists shrink, and the
	// rows not shown stay counted.
	it("shrinks the lists to fit the body cap and counts the rows not shown", () => {
		const drifted = Array.from({ length: 45 }, (_, i) => ({
			rel: `r${i}/real.captured.json`,
			kind: "changed" as const,
			tool: `t${i}`,
			changes: [`stdout ${"x".repeat(150)}`],
		}));
		const body = renderDriftBody(drifted, [], 51);
		const rows = tableRows(body);
		const more = /^\| … \| \| (\d+) more \|$/m.exec(body);
		expect(more).not.toBeNull();
		// The last row is the "N more" row, not a fixture.
		expect(rows.length - 1 + Number(more?.[1])).toBe(45);
		expect(rows.length - 1).toBeLessThan(45);
		expect(body.length).toBeLessThanOrEqual(4800);
	});

	// Recurrence: CodeQL alert #88 (js/incomplete-sanitization): the cell escape
	// handled `|` and not `\`, so a `\|` already in the text came out as an
	// escaped backslash plus a bare pipe, and the row grew a cell. The lexer is
	// the one the PR body lint reads (a backslash escapes the next character).
	it("keeps three cells when a change holds `\\|` and ends in a backslash", () => {
		const changes = ["stdout a\\|b | c", "path C:\\tmp\\"];
		const body = renderDriftBody(
			[
				{
					rel: "taplo/real.captured.json",
					kind: "changed",
					tool: "taplo",
					changes,
				},
			],
			[],
			1,
		);
		const rows = tableRows(body);
		expect(rows).toHaveLength(1);
		const row = rows[0];
		expect(row).toHaveLength(3);
		// The lexer keeps the escapes; a renderer reverses them.
		expect(row[2].text.replace(/\\([\\|])/g, "$1")).toBe(changes.join("; "));
	});
});
