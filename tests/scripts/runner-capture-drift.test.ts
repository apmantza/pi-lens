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
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	diffFixtureTrees,
	envelopeChanges,
	FIXTURE_ROOT,
	renderDriftBody,
	runCaptureDrift,
} from "../../scripts/runner-capture-drift.mjs";
import {
	CAPTURES,
	selectCaptures,
} from "../../scripts/capture-runner-fixtures.mjs";
import { setupTestEnvironment } from "../clients/test-utils.js";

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
});
