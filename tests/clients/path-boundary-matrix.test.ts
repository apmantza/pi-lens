/**
 * The boundary matrix (#6375): each path boundary, run through its real entry,
 * against the spellings that have broken path handling. A boundary is data: a
 * later boundary adds one row to `BOUNDARIES`. Recurrence: #6761 (a report read
 * from the wrong folder), #4689 (`..` after a link), and a network path from a
 * tool reaching `realpathSync.native`.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const realpaths: string[] = [];
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const native = (...args: Parameters<typeof actual.realpathSync.native>) => {
		realpaths.push(String(args[0]));
		return actual.realpathSync.native(...args);
	};
	const realpathSync = Object.assign(
		(...args: Parameters<typeof actual.realpathSync>) =>
			actual.realpathSync(...args),
		{ native },
	);
	return { ...actual, realpathSync, default: { ...actual, realpathSync } };
});

import {
	createDispatchContext,
	dispatchForFile,
	RunnerRegistry,
} from "../../clients/dispatch/dispatcher.js";
import { FactStore } from "../../clients/dispatch/fact-store.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { resolveRunnerPath } from "../../clients/dispatch/runner-context.js";
import { parseGitleaksReport } from "../../clients/gitleaks-client.js";
import { deadCodeResultToProjectDiagnostics } from "../../clients/project-diagnostics/runner-adapters/dead-code.js";
import { gitleaksFindingToProjectDiagnostic } from "../../clients/project-diagnostics/runner-adapters/gitleaks.js";
import { govulncheckFindingToProjectDiagnostic } from "../../clients/project-diagnostics/runner-adapters/govulncheck.js";
import { jscpdResultToProjectDiagnostics } from "../../clients/project-diagnostics/runner-adapters/jscpd.js";
import { knipIssuesToProjectDiagnostics } from "../../clients/project-diagnostics/runner-adapters/knip.js";
import { circularDepsToProjectDiagnostics } from "../../clients/project-diagnostics/runner-adapters/madge.js";
import { opengrepResultToProjectDiagnostics } from "../../clients/project-diagnostics/runner-adapters/opengrep.js";
import {
	trivyFindingToProjectDiagnostic,
	trivySecretFindingToProjectDiagnostic,
} from "../../clients/project-diagnostics/runner-adapters/trivy.js";
import { asRunner } from "../support/runner-double.js";
import { parseCredoJson } from "../../clients/dispatch/runners/credo.js";
import { parseMypyOutput } from "../../clients/dispatch/runners/mypy.js";
import { parsePhpstanJson } from "../../clients/dispatch/runners/phpstan.js";
import { parseClippyOutput } from "../../clients/dispatch/runners/rust-clippy.js";
import {
	readReport,
	reportedPath,
} from "../../clients/dispatch/runners/utils/tool-failure.js";
import type { Diagnostic } from "../../clients/dispatch/types.js";
import {
	parseTrackedFilesOutput,
	parseUntrackedIgnoredOutput,
} from "../../clients/git-tracked-ignore.js";
import {
	snapshotAdvisoryProvenance,
	validateAdvisoryProvenance,
} from "../../clients/advisory-provenance.js";
import { captureSnapshots } from "../../clients/metrics-history.js";
import { complexityBaselineKey } from "../../clients/metrics/complexity-baseline.js";
import { normalizeOpengrepConfigArg } from "../../clients/opengrep-config.js";
import { toolBaseDir } from "../../clients/path-types.js";
import { resolveGitCheckout } from "../../clients/review-graph/git-identity.js";
import { yamllintConfigIgnoresFiles } from "../../clients/tool-config-presence.js";
import {
	clearTsconfigPathsCache,
	parseTsconfigPaths,
} from "../../clients/review-graph/tsconfig-paths.js";
import {
	normalizeEphemeralMapKey,
	normalizeMapKey,
} from "../../clients/path-utils.js";
import { removeTempDirSync } from "./test-utils.js";

type Read = { filePath: string; message: string };

interface Boundary {
	name: string;
	/** What the boundary made of `reported`, printed by a tool that ran in `ranIn`. */
	read(ranIn: string, reported: string, fallback: string): Read[];
}

const listed = (answer: unknown): Read[] => (answer as Diagnostic[]) ?? [];

const BOUNDARIES: Boundary[] = [
	{
		name: "mypy text",
		read: (ranIn, reported, fallback) =>
			listed(parseMypyOutput(`${reported}:1: error: bad`, fallback, ranIn)),
	},
	{
		name: "credo JSON",
		read: (ranIn, reported, fallback) =>
			readReport(
				JSON.stringify({
					issues: [
						{
							check: "C",
							message: "bad",
							filename: reported,
							line_no: 1,
							column: 1,
							priority: 20,
						},
					],
				}),
				(out, sink) => parseCredoJson(out, fallback, ranIn, sink),
			).diagnostics,
	},
	{
		name: "phpstan JSON",
		read: (ranIn, reported, fallback) =>
			readReport(
				JSON.stringify({
					totals: { errors: 0, file_errors: 1 },
					files: {
						[reported]: { errors: 1, messages: [{ message: "bad", line: 1 }] },
					},
					errors: [],
				}),
				(out, sink) => parsePhpstanJson(out, fallback, ranIn, sink),
			).diagnostics,
	},
	{
		name: "clippy JSON",
		read: (ranIn, reported, fallback) =>
			readReport(
				JSON.stringify({
					reason: "compiler-message",
					message: {
						message: "bad",
						level: "warning",
						code: { code: "c" },
						spans: [{ file_name: reported, line_start: 1, column_start: 1 }],
					},
				}),
				(out, sink) => parseClippyOutput(out, fallback, ranIn, sink),
			).diagnostics,
	},
];

/**
 * What a project scanner printed from `ranIn`, read as the diagnostic
 * `lens_diagnostics` shows (the parser too, where it is exported). A refused
 * name lands on the scan folder, the only file a scan-wide report owns.
 */
const SCANNERS: Boundary[] = [
	{
		name: "gitleaks",
		read: (ranIn, reported) =>
			parseGitleaksReport(
				JSON.stringify([{ RuleID: "r", File: reported, StartLine: 1 }]),
			).map((f) => gitleaksFindingToProjectDiagnostic(ranIn, f)),
	},
	{
		name: "trivy CVE target",
		read: (ranIn, reported) => [
			trivyFindingToProjectDiagnostic(ranIn, {
				vulnerabilityId: "CVE-1",
				pkgName: "p",
				severity: "HIGH",
				target: reported,
			}),
		],
	},
	{
		name: "trivy secret",
		read: (ranIn, reported) => [
			trivySecretFindingToProjectDiagnostic(ranIn, {
				ruleId: "r",
				file: reported,
				line: 1,
			}),
		],
	},
	{
		name: "knip",
		read: (ranIn, reported) =>
			knipIssuesToProjectDiagnostics(ranIn, [
				{ type: "export", name: "x", file: reported },
			]),
	},
	{
		name: "vulture",
		read: (ranIn, reported) =>
			deadCodeResultToProjectDiagnostics("/elsewhere", {
				success: true,
				language: "python",
				scanRoot: ranIn,
				unusedExports: [
					{ category: "export", kind: "function", name: "x", file: reported },
				],
				unusedFiles: [],
				unusedDeps: [],
				unlistedDeps: [],
				summary: "",
			}),
	},
	{
		name: "jscpd",
		read: (ranIn, reported) =>
			jscpdResultToProjectDiagnostics(ranIn, {
				success: true,
				clones: [
					{
						fileA: reported,
						startA: 1,
						fileB: "sub/x.py",
						startB: 1,
						lines: 5,
						tokens: 50,
					},
				],
				duplicatedLines: 5,
				totalLines: 10,
				percentage: 50,
			}),
	},
	{
		name: "madge",
		read: (ranIn, reported) =>
			circularDepsToProjectDiagnostics(ranIn, [
				{ file: reported, path: [reported] },
			]),
	},
	{
		name: "opengrep",
		read: (ranIn, reported) =>
			opengrepResultToProjectDiagnostics(ranIn, {
				scannedAt: "",
				success: true,
				findings: [
					{
						checkId: "c",
						path: reported,
						startLine: 1,
						startCol: 1,
						endLine: 1,
						endCol: 1,
						message: "m",
						severity: "ERROR",
					},
				],
			}),
	},
	{
		name: "govulncheck",
		read: (ranIn, reported) => [
			govulncheckFindingToProjectDiagnostic(ranIn, {
				osv: "GO-1",
				trace: [{ module: "m", filename: reported, line: 1 }],
			}),
		],
	},
];

describe.each(SCANNERS)("$name scan", (scanner) => {
	it.each(CELLS.filter((c) => c.only !== false))("reads $name", (cell) => {
		const [got] = scanner.read(ran, cell.reported(), ran);
		expect(normalizeMapKey(got!.filePath)).toBe(normalizeMapKey(cell.is()));
	});

	it("shows a network path on the scan folder, unopened", () => {
		realpaths.length = 0;
		const [got] = scanner.read(ran, "//server/share/a.py", ran);
		expect(got!.filePath).toBe(ran);
		expect(got!.message).toContain(
			"[reported for network path //server/share/a.py, not opened] ",
		);
		expect(realpaths.filter((p) => p.includes("server"))).toEqual([]);
	});
});

describe("a resolved runner path", () => {
	// On Windows a rooted name takes the folder's drive (the CI Windows leg).
	it.each(CELLS.filter((c) => c.only !== false))("reads $name", (cell) => {
		expect(resolveRunnerPath(ran, cell.reported())).toBe(
			normalizeMapKey(cell.is()),
		);
	});
});

/** The one answer every line runner asks: is this report about the target? */
function names(ranIn: string, reported: string, target: string) {
	let answer = false;
	const { report } = readReport("x", (_out, sink) => {
		answer = sink.isTarget(ranIn, reported, target);
		return null;
	});
	return { answer, report };
}

let root: string;
let ran: string;

beforeAll(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-boundary-"));
	ran = path.join(root, "tool dir");
	for (const file of ["a.py", "sub/x.py", "my dir/a b.py"]) {
		fs.mkdirSync(path.dirname(path.join(ran, file)), { recursive: true });
		fs.writeFileSync(path.join(ran, file), "x\n");
	}
	fs.mkdirSync(path.join(root, "other", "deep"), { recursive: true });
	fs.writeFileSync(path.join(root, "other", "t.py"), "x\n");
	// A junction needs no privilege on Windows.
	fs.symlinkSync(
		path.join(root, "other", "deep"),
		path.join(ran, "link"),
		"junction",
	);
});

afterAll(() => removeTempDirSync(root));

interface Cell {
	name: string;
	reported: () => string;
	/** The file the report is about. */
	is: () => string;
	/** Windows-only cells run on the CI Windows leg. */
	only?: boolean;
}

const win = process.platform === "win32";
const CELLS: Cell[] = [
	{
		name: "relative",
		reported: () => "a.py",
		is: () => path.join(ran, "a.py"),
	},
	{
		name: "a `..`",
		reported: () => "sub/../a.py",
		is: () => path.join(ran, "a.py"),
	},
	{
		name: "a `..` after a link",
		reported: () => "link/../t.py",
		// Windows folds `..` before it follows the link.
		is: () => (win ? path.join(ran, "t.py") : path.join(root, "other", "t.py")),
	},
	{
		name: "a name with spaces",
		reported: () => "my dir/a b.py",
		is: () => path.join(ran, "my dir", "a b.py"),
	},
	{
		name: "a missing file",
		reported: () => "gone.py",
		is: () => path.join(ran, "gone.py"),
	},
	{
		name: "another letter case",
		reported: () => "A.py",
		// One file where the disk folds case, two where it does not.
		is: () =>
			path.join(ran, fs.existsSync(path.join(ran, "A.py")) ? "a.py" : "A.py"),
	},
	{
		// POSIX: the plain absolute path. Windows: rooted, the folder's drive.
		name: "an absolute path without a drive",
		reported: () => path.join(ran, "a.py").replace(/^[A-Za-z]:/, ""),
		is: () => path.join(ran, "a.py"),
	},
	{
		name: "a Windows drive and separators",
		reported: () =>
			path
				.join(ran, "a.py")
				.replace(/^./, (d) => d.toLowerCase())
				.replaceAll("\\", "/"),
		is: () => path.join(ran, "a.py"),
		only: win,
	},
];

describe.each(BOUNDARIES)("$name", (boundary) => {
	it.each(CELLS.filter((c) => c.only !== false))("reads $name", (cell) => {
		const fallback = path.join(ran, "sub", "x.py");
		const [got] = boundary.read(ran, cell.reported(), fallback);
		expect(normalizeMapKey(got!.filePath)).toBe(normalizeMapKey(cell.is()));
	});

	it.each(["//server/share/a.py", "\\\\server\\share\\a.py"])(
		"shows a finding for the network path %s on the edited file, unopened",
		(unc) => {
			const fallback = path.join(ran, "a.py");
			realpaths.length = 0;
			const [got] = boundary.read(ran, unc, fallback);
			expect(got!.filePath).toBe(fallback);
			expect(got!.message).toContain(
				`[reported for network path ${unc}, not opened] `,
			);
			expect(realpaths.filter((p) => p.includes("server"))).toEqual([]);
		},
	);
});

describe("the target comparison", () => {
	it.each(CELLS.filter((c) => c.only !== false))("matches $name", (cell) => {
		expect(names(ran, cell.reported(), cell.is()).answer).toBe(true);
	});

	it.each(["//server/share/a.py", "\\\\server\\share\\a.py"])(
		"never opens %s, and does not read it as a clean file",
		(unc) => {
			realpaths.length = 0;
			const got = names(ran, unc, path.join(ran, "a.py"));
			expect(got.answer).toBe(false);
			expect(got.report.kind).toBe("unplaced");
			expect(realpaths.filter((p) => p.includes("server"))).toEqual([]);
		},
	);
});

/**
 * Which reports are refused: the tool's folder, pi-lens's target and the
 * report, each local or on a share. Recurrence: #6834 r1, where a file on a
 * share lost its findings.
 */
const FOLDERS = { local: "/proj", network: "//server/share" };
const REPORTS = {
	relative: "a.py",
	drive: "C:\\proj\\a.py",
	driveless: "/proj/a.py",
	network: "//server/share/a.py",
	device: "\\\\?\\C:\\proj\\a.py",
};
const GRID = Object.entries(FOLDERS).flatMap(([folderKind, folder]) =>
	Object.entries(FOLDERS).flatMap(([targetKind, targetFolder]) =>
		Object.entries(REPORTS).map(([reportKind, reported]) => ({
			folderKind,
			targetKind,
			reportKind,
			folder,
			target: `${targetFolder}/a.py`,
			reported,
			refused:
				reportKind === "network" &&
				folderKind === "local" &&
				targetKind === "local",
		})),
	),
);

describe("the network rule", () => {
	it.each(GRID)(
		"$folderKind folder, $targetKind target, $reportKind report",
		({ folder, target, reported, refused }) => {
			const got = reportedPath(toolBaseDir(folder), reported, target);
			expect(got.note !== "").toBe(refused);
		},
	);

	it.each([undefined, null, "", "  "])(
		"reads the report %j as the edited file",
		(blank) => {
			expect(reportedPath(toolBaseDir("/proj"), blank, "/proj/a.py")).toEqual({
				filePath: "/proj/a.py",
				note: "",
			});
		},
	);
});

describe("a file spelled as a network path, a tool in a local folder", () => {
	it("keeps its own findings through the dispatcher", async () => {
		const edited = `/${path.join(ran, "a.py").replaceAll("\\", "/")}`;
		const registry = new RunnerRegistry();
		registry.register(
			asRunner({
				id: "ast-grep",
				appliesTo: ["python"],
				priority: 10,
				async run(ctx) {
					const { diagnostics } = readReport(ctx.filePath, (out, sink) => {
						if (!sink.isTarget(ran, out, ctx.filePath)) return null;
						const placed = reportedPath(toolBaseDir(ran), out, ctx.filePath);
						return [
							{
								id: "f",
								message: `${placed.note}bad`,
								tool: "t",
								filePath: placed.filePath,
								severity: "warning" as const,
								semantic: "warning" as const,
							},
						];
					});
					return { status: "succeeded", semantic: "warning", diagnostics };
				},
			}),
		);
		const ctx = createDispatchContext(
			edited,
			ran,
			{ getFlag: (flag: string) => flag === "no-delta" },
			new FactStore(),
		);
		const result = await dispatchForFile(
			ctx,
			[{ mode: "all", runnerIds: ["ast-grep"] }],
			registry,
		);
		expect(result.diagnostics.map((d) => d.message)).toEqual(["bad"]);
	});
});

describe("a runner that hands the dispatcher a relative path", () => {
	const dispatch = async (filePath: string) => {
		const edited = path.join(ran, "a.py");
		const registry = new RunnerRegistry();
		registry.register(
			asRunner({
				id: "ast-grep",
				appliesTo: ["python"],
				priority: 10,
				async run() {
					const finding = { id: "f", message: "m", tool: "t", filePath };
					return {
						status: "succeeded",
						semantic: "warning",
						diagnostics: [
							{ ...finding, severity: "warning", semantic: "warning" },
						],
					};
				},
			}),
		);
		const ctx = createDispatchContext(
			edited,
			ran,
			{ getFlag: (flag: string) => flag === "no-delta" },
			new FactStore(),
		);
		await dispatchForFile(
			ctx,
			[{ mode: "all", runnerIds: ["ast-grep"] }],
			registry,
		);
	};
	const records = () =>
		getDegradationSummary().filter((g) => g.kind === "runner-relative-path");

	it("is recorded once for the runner and session", async () => {
		resetDegradationLedger();
		await dispatch(path.join(ran, "a.py"));
		// Absolute, and not the edited file: nothing to resolve, nothing recorded.
		await dispatch(path.join(ran, "other.py"));
		expect(records()).toEqual([]);
		await dispatch("a.py");
		await dispatch("sub/x.py");
		expect(records().map((g) => g.count)).toEqual([1]);
	});
});

// git: `ls-files -z` prints each name whole, relative to the folder it ran in.
describe.each([
	["tracked", parseTrackedFilesOutput, normalizeEphemeralMapKey],
	["untracked-ignored", parseUntrackedIgnoredOutput, (file: string) => file],
] as const)("git %s names", (_site, parse, folded) => {
	const names = ["a.py", "sp ace.py", " lead.py", "caf\u00e9.py", 'q"uote.py'];
	it("each id the file it names from the folder git ran in", () => {
		const printed = `${names.join("\0")}\0`;
		expect([...parse(printed, ran)]).toEqual(
			names.map((name) =>
				folded(normalizeMapKey(path.join(normalizeMapKey(ran), name))),
			),
		);
	});
});

// Config: `compilerOptions.paths` starts at `baseUrl`, else at the folder of the
// config that declares it (`extends` parent or child), as `tsc` reads it.
describe.each([
	{ name: "child paths, no baseUrl", base: {}, child: { paths: true }, at: "" },
	{ name: "parent paths", base: { paths: true }, child: {}, at: "base" },
	{
		name: "parent paths, child baseUrl",
		base: { paths: true },
		child: { baseUrl: "./other" },
		at: "other",
	},
	{
		name: "child paths, parent baseUrl",
		base: { baseUrl: "." },
		child: { paths: true },
		at: "base",
	},
])("tsconfig $name", ({ name, base, child, at }) => {
	it("anchors the target", () => {
		const dir = path.join(root, `ts-${name.replaceAll(/\W+/g, "-")}`);
		fs.mkdirSync(path.join(dir, "base"), { recursive: true });
		const options = ({
			paths,
			...rest
		}: {
			paths?: boolean;
			baseUrl?: string;
		}) => ({
			...rest,
			...(paths ? { paths: { "@x/*": ["./lib/*"] } } : {}),
		});
		fs.writeFileSync(
			path.join(dir, "base", "tsconfig.json"),
			JSON.stringify({ compilerOptions: options(base) }),
		);
		fs.writeFileSync(
			path.join(dir, "tsconfig.json"),
			JSON.stringify({
				extends: "./base/tsconfig.json",
				compilerOptions: options(child),
			}),
		);
		clearTsconfigPathsCache();
		expect(parseTsconfigPaths(dir, root)[0]?.targets).toEqual([
			path.resolve(dir, at, "lib", "*"),
		]);
	});
});

// Config and git pointer files: a `..` after a linked folder is followed by the
// system, as git and yamllint open it, not folded out of the text.
describe.skipIf(process.platform === "win32")(
	"a config value read through a linked folder",
	() => {
		let linked: string;
		beforeAll(() => {
			const top = path.join(root, "linked", "top");
			linked = path.join(root, "linked", "link");
			fs.mkdirSync(path.join(top, "mod"), { recursive: true });
			fs.mkdirSync(path.join(top, "modules", "mod"), { recursive: true });
			fs.writeFileSync(
				path.join(top, "mod", ".git"),
				"gitdir: ../modules/mod\n",
			);
			fs.writeFileSync(path.join(top, "base.yaml"), "ignore: x\n");
			fs.writeFileSync(
				path.join(top, "mod", ".yamllint"),
				"extends: ../base.yaml\n",
			);
			fs.symlinkSync(path.join(top, "mod"), linked, "dir");
		});

		it("finds the git folder a `.git` file names", () => {
			expect(resolveGitCheckout(linked)?.commonDir).toBe(
				normalizeMapKey(path.join(root, "linked", "top", "modules", "mod")),
			);
		});

		it("reads the file a yamllint `extends` names", () => {
			expect(yamllintConfigIgnoresFiles(linked, linked)).toBe(true);
		});

		it("names the opengrep config the system opens", () => {
			const named = normalizeOpengrepConfigArg("../base.yaml", linked) ?? "";
			expect(fs.existsSync(named)).toBe(true);
		});
	},
);

// Stored records: the writer and the reader name one file for each spelling.
// Recurrence: a link spelling of the project made one file two entries, and
// `lnk/..` folded out of the text named the neighbour of the link, not the file
// the system opens.
describe.skipIf(process.platform === "win32")("a stored record", () => {
	let project: string;
	let linked: string;
	/** `<project>/lnk/../a.ts` is this file; folded as text it is `<project>/a.ts`. */
	let behind: string;
	beforeAll(() => {
		project = path.join(root, "stored", "project");
		linked = path.join(root, "stored", "link");
		const other = path.join(root, "stored", "other");
		fs.mkdirSync(path.join(other, "d"), { recursive: true });
		fs.mkdirSync(project, { recursive: true });
		fs.symlinkSync(project, linked, "dir");
		fs.symlinkSync(path.join(other, "d"), path.join(project, "lnk"), "dir");
		behind = path.join(other, "a.ts");
		fs.writeFileSync(behind, "behind\n");
		fs.writeFileSync(path.join(project, "a.ts"), "beside\n");
	});

	it("keys a complexity baseline by the file the system opens", () => {
		expect(complexityBaselineKey(project + "/lnk/../a.ts")).toBe(
			normalizeMapKey(behind),
		);
	});

	it("goes stale when the stamped file changes", () => {
		const runtime = { telemetrySessionId: "s", projectSeq: 1, turnIndex: 1 };
		const provenance = snapshotAdvisoryProvenance({
			cwd: project,
			runtime,
			generation: 0,
			files: [{ path: "lnk/../a.ts", role: "affected" }],
		});
		const validate = () =>
			validateAdvisoryProvenance({ provenance }, project, runtime).status;
		expect(validate()).toBe("current");
		fs.writeFileSync(behind, "changed since the stamp\n");
		expect(validate()).toBe("superseded");
	});

	it("keeps one metrics entry for two spellings of a file", () => {
		const metrics = {
			maintainabilityIndex: 50,
			cognitiveComplexity: 1,
			maxNestingDepth: 1,
			linesOfCode: 1,
			maxCyclomatic: 1,
			entropy: 1,
		};
		const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
		try {
			const history = captureSnapshots(
				[project, linked].map((folder) => ({
					filePath: path.join(folder, "a.ts"),
					metrics,
				})),
			);
			expect(Object.keys(history.files)).toEqual(["a.ts"]);
		} finally {
			cwd.mockRestore();
		}
	});
});
