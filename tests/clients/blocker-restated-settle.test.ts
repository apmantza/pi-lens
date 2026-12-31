/**
 * #6603: when a recorded blocker whose own tool went silent is released. The
 * rows are the state table of PR #6778: what the row is held by, and the next
 * answer about the same bytes.
 *
 * Recurrences they prevent: a late, silent answer of the row's own server
 * retired it while the linter still reported the problem; a waiting row left on
 * the strength of a row that left in the same pass (V2); a check of the holder
 * without the problem left the commit blocked (V3); a run about another file
 * confirmed it (V5), and one that withheld the problem released it (V6).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hashContentBytes } from "../../clients/content-stamp.js";
import { retireSettledRunnerBlockers } from "../../clients/deferred-runner-blockers.js";
import type {
	BlockerHolder,
	Diagnostic,
	RunnerResult,
} from "../../clients/dispatch/types.js";
import { restatementClause } from "../../clients/inline-blocker-fields.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { makeRunnerCtx } from "../support/runner-ctx.js";
import { setupTestEnvironment } from "./test-utils.js";

const child = vi.hoisted(() => ({ stdout: "" }));
// The process boundary: only mypy's own output is doubled.
vi.mock("../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/safe-spawn.js")>()),
	safeSpawnAsync: vi.fn(async (_cmd: string, args: readonly string[] = []) =>
		args[0] === "--version"
			? { error: null, status: 0, stdout: "mypy 1.10.0\n", stderr: "" }
			: { error: null, status: 1, stdout: child.stdout, stderr: "" },
	),
}));

const TS: BlockerHolder = { runnerId: "lsp", serverId: "typescript" };
const BIOME: BlockerHolder = { runnerId: "biome-check-json" };
const owes = (h: BlockerHolder): BlockerHolder => ({ ...h, owes: true });
const FILE = path.resolve("/p/a.ts");

/** ESLint's dead-code blocker, and TypeScript's and Biome's rows for it. */
const own: Diagnostic = {
	id: "eslint",
	message: "Unreachable code.",
	filePath: FILE,
	line: 1,
	column: 1,
	severity: "error",
	semantic: "blocking",
	tool: "eslint",
	runnerId: "eslint",
	rule: "no-unreachable",
};
const tsRow: Diagnostic = {
	...own,
	message: "Unreachable code detected.",
	tool: "lsp",
	runnerId: "lsp",
	serverId: "typescript",
	rule: "typescript:7027",
};
const hint: Diagnostic = { ...tsRow, severity: "hint", semantic: "none" };

const ledger = (rows: Diagnostic[], file = FILE, root?: string) => {
	const runtime = new RuntimeCoordinator();
	if (root) runtime.projectRoot = root;
	const text = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.from("");
	runtime.blockers.recordInlineBlockers(
		file,
		"STOP",
		1,
		[...new Set(rows.map((d) => d.tool))],
		[1],
		{ size: text.length, sha256: hashContentBytes(text) },
		rows,
		undefined,
		1,
	);
	const rowsNow = () =>
		runtime.blockers.peekInlineBlockers().flatMap((r) => r.diagnostics ?? []);
	return {
		runtime,
		/** A late answer of one server, or a settled run of one runner. */
		settle: (
			source: { serverId: string } | { runnerId: string },
			reported: Diagnostic[],
			over: { reported?: undefined } = {},
		) =>
			runtime.blockers.retireUnobservedRunnerBlockers(file, {
				...(source as { serverId: string }),
				observed: reported.filter((d) => d.semantic === "blocking"),
				reported,
				markedAtMs: 2,
				sha256: hashContentBytes(text),
				...over,
			}),
		/** `lens_diagnostics` read the file: no blocker, these rows. */
		check: (covered: string[], reported?: Diagnostic[]) =>
			runtime.blockers.retireInlineBlockerOnConfirmedClean(
				file,
				undefined,
				covered,
				reported,
			),
		rows: rowsNow,
		/** Each recorded row: its tool, and why it stands. */
		state: () => rowsNow().map((d) => restatementClause(d) ?? d.tool),
	};
};
const held = (...heldBy: BlockerHolder[]): Diagnostic => ({ ...own, heldBy });
const STILL = "eslint is silent; typescript still reports it";
const WAITS = "eslint is silent; waiting for typescript";

describe("#6603: the state table of a held blocker", () => {
	it("a recorded row with no holder leaves with its own tool's silence", () => {
		const l = ledger([own]);
		expect(l.settle({ runnerId: "eslint" }, [])).toBe(1);
		expect(l.state()).toEqual([]);
	});

	it.each([
		["waiting", held(owes(TS)), WAITS],
		["repeated", held(TS), STILL],
	] as const)("%s: its own tool never releases it", (_name, row, stands) => {
		const l = ledger([row]);
		expect(l.settle({ runnerId: "eslint" }, [])).toBe(0);
		expect(l.check(["eslint"], [])).toBe(false);
		expect(l.state()).toEqual([stands]);
	});

	it.each([
		["waiting", held(owes(TS))],
		["repeated", held(TS)],
	] as const)(
		"%s: its own tool's repeat makes it that tool's again",
		(_name, row) => {
			const l = ledger([row]);
			l.settle({ runnerId: "eslint" }, [own]);
			expect(l.state()).toEqual(["eslint"]);
			// The other tool's silence is no longer about this row.
			l.settle({ serverId: "typescript" }, []);
			expect(l.state()).toEqual(["eslint"]);
		},
	);

	it.each([
		["waiting", held(owes(TS))],
		["repeated", held(TS)],
	] as const)("%s: the holder's answer decides", (_name, row) => {
		const silent = ledger([row]);
		expect(silent.settle({ serverId: "typescript" }, [])).toBe(1);
		expect(silent.state()).toEqual([]);
		const checked = ledger([row]);
		expect(checked.check(["lsp"], [])).toBe(true);
		expect(checked.state()).toEqual([]);
		const again = ledger([row]);
		expect(again.settle({ serverId: "typescript" }, [hint])).toBe(0);
		expect(again.state()).toEqual([STILL]);
		const looked = ledger([row]);
		looked.check(["lsp"], [hint]);
		expect(looked.state()).toEqual([STILL]);
	});

	it("a check that did not pass its rows on releases nothing", () => {
		const l = ledger([held(TS)]);
		expect(l.check(["lsp"])).toBe(false);
		expect(l.settle({ serverId: "typescript" }, [], { reported: undefined })) //
			.toBe(0);
		expect(l.state()).toEqual([STILL]);
	});

	it("one answer speaks for its own source only", () => {
		const l = ledger([held(owes(TS), BIOME)]);
		l.settle({ serverId: "typescript" }, []);
		expect(l.rows()[0]?.heldBy).toEqual([BIOME]);
		l.settle({ runnerId: "biome-check-json" }, []);
		expect(l.state()).toEqual([]);
	});

	it.each([
		["waiting", held(owes(TS))],
		["repeated", held(TS)],
	] as const)(
		"%s: it stays when the row that states the problem leaves in the same pass (V2)",
		(_name, row) => {
			const l = ledger([row, tsRow]);
			// The server's error is now a hint: its own row retires.
			l.settle({ serverId: "typescript" }, [hint]);
			expect(l.state()).toEqual([STILL]);
		},
	);

	it("a recorded row that stands for the problem takes its place", () => {
		const l = ledger([held(owes(TS)), tsRow]);
		l.settle({ serverId: "typescript" }, [tsRow]);
		expect(l.state()).toEqual(["lsp"]);
	});

	it("a release needs its own tool's verdict too, when that one is missing", () => {
		const l = ledger([{ ...held(TS), unconfirmedBy: "eslint" }]);
		l.settle({ serverId: "typescript" }, []);
		expect(l.rows()).toEqual([{ ...own, unconfirmedBy: "eslint" }]);
		l.settle({ runnerId: "eslint" }, []);
		expect(l.state()).toEqual([]);
	});

	it("its own tool's answer ends 'not checked' and leaves the holder", () => {
		const l = ledger([{ ...held(TS), unconfirmedBy: "eslint" }]);
		l.settle({ runnerId: "eslint" }, []);
		expect(l.state()).toEqual([STILL]);
		l.settle({ serverId: "typescript" }, []);
		expect(l.state()).toEqual([]);
	});

	it("its holder's answer ends 'not checked' when the holder gave no verdict", () => {
		const l = ledger([{ ...held(TS), unconfirmedBy: "typescript" }]);
		l.settle({ serverId: "typescript" }, [hint]);
		expect(l.state()).toEqual([STILL]);
		expect(l.rows()[0]?.unconfirmedBy).toBeUndefined();
	});

	it("only a wait expires", () => {
		const l = ledger([held(owes(TS), BIOME)]);
		l.runtime.blockers.releaseUnowed(() => false);
		expect(l.rows()[0]?.heldBy).toEqual([BIOME]);
		l.runtime.blockers.releaseUnowed(() => false);
		expect(l.rows()[0]?.heldBy).toEqual([BIOME]);
	});
});

describe("#6603: which rows of a settled run are about the held row", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		resetProjectTrust();
	});

	const pyRow = (file: string): Diagnostic => ({
		...own,
		message: "Undefined name `gone`",
		filePath: file,
		tool: "ruff",
		runnerId: "ruff-lint",
		rule: "F821",
		heldBy: [owes({ runnerId: "mypy" })],
	});
	const settleRun = async (
		result: (
			file: string,
			root: string,
		) => Promise<RunnerResult> | RunnerResult,
		recordedAs: (file: string) => string = (file) => file,
	) => {
		const env = setupTestEnvironment("pi-lens-6603-run-");
		const file = path.join(env.tmpDir, "a.py");
		fs.writeFileSync(file, "gone\n");
		const l = ledger([pyRow(recordedAs(file))], file, env.tmpDir);
		retireSettledRunnerBlockers(
			l.runtime,
			{
				filePath: file,
				cwd: env.tmpDir,
				projectRoot: env.tmpDir,
				runnerId: "mypy",
				markedAtMs: 2,
				result: await result(file, env.tmpDir),
			},
			{ kept: [], stale: [] },
		);
		return l.state();
	};
	/** The real runner, its spawn answering with `report`. */
	const mypy = (report: string) => async (file: string, root: string) => {
		fs.writeFileSync(path.join(root, "mypy.ini"), "[mypy]\n");
		const bin = path.join(
			root,
			".venv",
			process.platform === "win32" ? "Scripts" : "bin",
		);
		fs.mkdirSync(bin, { recursive: true });
		for (const name of ["mypy", "python"]) {
			const exe = path.join(
				bin,
				process.platform === "win32" ? name + ".exe" : name,
			);
			fs.writeFileSync(exe, "#!/bin/sh\n");
			fs.chmodSync(exe, 0o755);
		}
		vi.stubEnv("PATH", bin);
		setProjectTrustState("trusted");
		child.stdout = report;
		const runner = (await import("../../clients/dispatch/runners/mypy.js"))
			.default;
		return (await runner.run(
			makeRunnerCtx(file, root, {
				kind: "python",
				projectRoot: root,
			}) as never,
		)) as unknown as RunnerResult;
	};
	const says = (file: string) =>
		`${file}:1:1: error: Name "gone" is not defined  [name-defined]\n`;

	it("mypy's error in an imported file, at the same place, does not hold it (V5)", async () => {
		expect(await settleRun(mypy(says("other.py")))).toEqual([]);
	});

	it("mypy's error in this file holds it, by either spelling of the path", async () => {
		const stands = ["ruff is silent; mypy still reports it"];
		expect(await settleRun(mypy(says("a.py")))).toEqual(stands);
		expect(await settleRun(mypy(says("a.py")), () => "a.py")).toEqual(stands);
	});

	it("a copy the run withheld as outside the edit holds it (V6)", async () => {
		expect(
			await settleRun((file) => ({
				status: "succeeded",
				semantic: "blocking",
				diagnostics: [],
				outOfEditScope: [
					{
						...own,
						filePath: file,
						tool: "mypy",
						runnerId: undefined,
						rule: "name-defined",
					},
				],
			})),
		).toEqual(["ruff is silent; mypy still reports it"]);
	});
});
