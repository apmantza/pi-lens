import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { realpathOrResolve } from "../../clients/path-utils.js";
import { runnerRetirementDecision } from "../../tools/lens-diagnostics.js";
import type { WidgetDiagnostic } from "../../clients/widget-state.js";

const diagnostic = (tool: string): WidgetDiagnostic => ({
	tool,
	severity: "warning",
	message: "retained",
	uri: "",
	rule: `${tool}:finding`,
});
/** As the scan records its root and files (on Windows `/proj` has a drive). */
const real = realpathOrResolve;
const covered = (runnerId: string, files?: string[]) => [
	{ runnerId, root: real("/proj"), files: new Set(files ?? []) },
];

describe("project runner coverage state space (#2887)", () => {
	it("coverage state: scanned-set ok stale retires when contained", () => {
		expect(
			runnerRetirementDecision(
				diagnostic("opengrep"),
				real("/proj/retained.py"),
				covered("opengrep", [real("/proj/retained.py")]),
			),
		).toBe("retire");
	});
	it("coverage state: scanned-set ok fresh keeps", () => {
		expect(
			runnerRetirementDecision(
				diagnostic("opengrep"),
				real("/proj/clean.ts"),
				covered("opengrep", [real("/proj/other.ts")]),
			),
		).toBe("keep");
	});
	// Recurrence (#2962): a producer that analysed the root and declared ZERO
	// scanned files used to select itself out of its own coverage arm
	// (`entry.files.size > 0`) and land in the whole-root id-only arm, retiring
	// every retained finding of that runner although no file was scanned.
	it("coverage state: an empty declared scanned set keeps, it does not retire by name", () => {
		expect(
			runnerRetirementDecision(
				diagnostic("opengrep"),
				real("/proj/retained.py"),
				covered("opengrep"),
			),
		).toBe("keep");
	});
	// The other direction of the same guard: the empty declaration belongs to ONE
	// runner. A runner that states no file list covers its stated root.
	it("coverage state: an empty declared set does not change another runner's decision", () => {
		expect(
			runnerRetirementDecision(diagnostic("knip"), real("/proj/retained.ts"), [
				{ runnerId: "knip", root: real("/proj") },
				...covered("opengrep"),
			]),
		).toBe("retire");
	});
	it("coverage state: scanned-set error stale keeps", () => {
		expect(
			runnerRetirementDecision(
				diagnostic("opengrep"),
				real("/proj/retained.py"),
				undefined,
			),
		).toBe("keep");
	});
	it("coverage state: scanned-set error fresh keeps", () => {
		expect(
			runnerRetirementDecision(
				diagnostic("opengrep"),
				real("/proj/clean.ts"),
				undefined,
			),
		).toBe("keep");
	});
	it("coverage state: no evidence ok stale retires under the stated root", () => {
		expect(
			runnerRetirementDecision(diagnostic("knip"), real("/proj/retained.ts"), [
				{ runnerId: "knip", root: real("/proj") },
			]),
		).toBe("retire");
	});
	// Recurrence: a cold producer must not use the completed-empty fallback.
	it("coverage state: partial cold producer keeps retained finding", () => {
		expect(
			runnerRetirementDecision(
				diagnostic("opengrep"),
				real("/proj/retained.py"),
				undefined,
			),
		).toBe("keep");
	});

	it("coverage state: no evidence ok fresh retires under the stated root", () => {
		expect(
			runnerRetirementDecision(
				diagnostic("gitleaks"),
				real("/proj/clean.txt"),
				[{ runnerId: "gitleaks", root: real("/proj") }],
			),
		).toBe("retire");
	});
	it("coverage state: no evidence error stale keeps", () => {
		expect(
			runnerRetirementDecision(
				diagnostic("trivy"),
				real("/proj/retained.json"),
				undefined,
			),
		).toBe("keep");
	});
	it("coverage state: no evidence error fresh keeps", () => {
		expect(
			runnerRetirementDecision(
				diagnostic("govulncheck"),
				real("/proj/clean.go"),
				undefined,
			),
		).toBe("keep");
	});
	// Recurrence (#6591): a scan of another checkout retired this project's
	// findings by runner name alone.
	it.each([
		["another checkout", real("/other"), real("/proj/a.ts"), "keep"],
		[
			"a sibling that shares the prefix",
			real("/proj-2"),
			real("/proj/a.ts"),
			"keep",
		],
		[
			"a worktree inside the project",
			real("/proj/wt"),
			real("/proj/a.ts"),
			"keep",
		],
		[
			"a file of that worktree",
			real("/proj/wt"),
			real("/proj/wt/a.ts"),
			"retire",
		],
		[
			"a project scan over a nested file",
			real("/proj"),
			real("/proj/wt/a.ts"),
			"retire",
		],
	])("a run with no file list, %s", (_name, root, file, expected) => {
		expect(
			runnerRetirementDecision(diagnostic("knip"), file, [
				{ runnerId: "knip", root },
			]),
		).toBe(expected);
	});

	it("coverage state: symlink path matches scanned-set realpath", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-coverage-"));
		const real = path.join(root, "real");
		const link = path.join(root, "link");
		fs.mkdirSync(real);
		fs.writeFileSync(path.join(real, "a.py"), "x");
		fs.symlinkSync(real, link, "dir");
		try {
			expect(
				runnerRetirementDecision(
					diagnostic("opengrep"),
					path.join(link, "a.py"),
					[
						{
							runnerId: "opengrep",
							root: real,
							files: new Set([fs.realpathSync(path.join(real, "a.py"))]),
						},
					],
				),
			).toBe("retire");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	it("coverage state: scanned path resolves outside recorded root keeps", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-coverage-"));
		const outside = path.join(root, "outside.ts");
		const link = path.join(root, "inside.ts");
		fs.writeFileSync(outside, "x");
		fs.symlinkSync(outside, link, "file");
		try {
			expect(
				runnerRetirementDecision(diagnostic("opengrep"), link, [
					{
						runnerId: "opengrep",
						root: path.join(root, "project"),
						files: new Set([outside]),
					},
				]),
			).toBe("keep");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
