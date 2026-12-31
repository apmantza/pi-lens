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
import { asRunner } from "../support/runner-double.js";
import { parseCredoJson } from "../../clients/dispatch/runners/credo.js";
import { parseMypyOutput } from "../../clients/dispatch/runners/mypy.js";
import { parsePhpstanJson } from "../../clients/dispatch/runners/phpstan.js";
import { parseClippyOutput } from "../../clients/dispatch/runners/rust-clippy.js";
import { readReport } from "../../clients/dispatch/runners/utils/tool-failure.js";
import type { Diagnostic } from "../../clients/dispatch/types.js";
import { normalizeMapKey } from "../../clients/path-utils.js";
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
