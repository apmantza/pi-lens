/**
 * The local LSP nightly's verdict (#6498). Each guard here keeps a run that did
 * not happen from reading as a pass, the shape of #6475: the nightly read green
 * for weeks while its harness had stopped before any row.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	compare,
	EXIT,
	exitCodeOf,
	outcomeOf,
	parseOptions,
	rateOf,
	tally,
	UsageError,
} from "../../scripts/lib/local-nightly.mjs";
import {
	addToolchainServers,
	programFixtures,
	refusal,
	select,
} from "../../scripts/local-nightly/select.mjs";
import { TOOLS } from "../../clients/installer/index.js";
import {
	frameReader,
	lineReader,
	textOfMessage,
} from "../../scripts/local-nightly/server-text.mjs";
import { report } from "../../scripts/smoke-tools.mjs";
import { readNdjsonRows } from "../support/ndjson-rows.js";

const ROOT = resolve(import.meta.dirname, "../..");
const plan = { layers: { lsp: ["go", "rust"] }, servers: ["go", "rust"] };
const row = (lang: string, state: string, extra = {}) => ({
	lang,
	runner: "server",
	state,
	detail: `${lang} ${state}`,
	diags: 0,
	...extra,
});
const pass = (rows: unknown[], exit: number | null = 0) => ({
	lsp: { exit, tables: rows.length > 0 ? [{ title: "T", rows }] : [] },
});
const verdict = (...passes: unknown[]) => exitCodeOf(tally(plan, passes));

describe("local nightly verdict", () => {
	it("passes only when every planned row ran and none is red", () => {
		expect(verdict(pass([row("go", "pass"), row("rust", "pass")]))).toBe(
			EXIT.ok,
		);
		expect(
			verdict(pass([row("go", "known-defect"), row("rust", "pass")])),
		).toBe(EXIT.ok);
	});

	it.each([
		["a skipped row", [row("go", "skip"), row("rust", "pass")], 0],
		[
			"a fixture that failed setup",
			[row("go", "setup-failed"), row("rust", "pass")],
			1,
		],
		[
			"a row the harness never got",
			[row("go", "fail", { noRow: true }), row("rust", "pass")],
			1,
		],
		["a planned fixture with no row", [row("rust", "pass")], 0],
		["a layer that died before its table", [], 1],
		[
			"a layer that never finished",
			[row("go", "pass"), row("rust", "pass")],
			null,
		],
		[
			"a layer that failed with every row green",
			[row("go", "pass"), row("rust", "pass")],
			1,
		],
	])("reads %s as not run", (_name, rows, exit) => {
		expect(verdict(pass(rows, exit))).toBe(EXIT.notRun);
	});

	it("reads a run with no rows at all as not run", () => {
		expect(exitCodeOf({ rows: [], problems: [] })).toBe(EXIT.notRun);
	});

	it("reads a state it does not know as a red", () => {
		expect(outcomeOf(row("go", "flaky"))).toBe("fail");
	});

	// Recurrence: #6475, a row with nothing to judge must not read as a pass, a
	// defect or a row that never ran.
	it("counts a no-diagnostics row as its own outcome", () => {
		expect(outcomeOf(row("cmake", "no-diagnostics"))).toBe("no-diagnostics");
		const run = pass([row("cmake", "no-diagnostics")]);
		const tallied = tally({ layers: { lsp: ["cmake"] } }, [run]);
		expect(exitCodeOf(tallied)).toBe(EXIT.ok);
		const [counted] = tallied.rows;
		expect(counted).toMatchObject({ passed: 0, failed: 0, notRun: 0, none: 1 });
		expect(rateOf(counted)).toBe("0/1 passed, 1 no-diagnostics");
	});

	// #6475 slice 5b: a late row is neither a pass nor a row that did not run.
	it("counts a late row as its own outcome", () => {
		expect(outcomeOf(row("go", "late"))).toBe("late");
		const tallied = tally({ layers: { lsp: ["go"] } }, [
			pass([row("go", "late")]),
		]);
		expect(exitCodeOf(tallied)).toBe(EXIT.ok);
		const [counted] = tallied.rows;
		expect(counted).toMatchObject({ passed: 0, notRun: 0, late: 1 });
		expect(rateOf(counted)).toBe("0/1 passed, 1 late");
	});

	// CodeRabbit on #6532: with --repeat a late row printed a passing run's
	// detail, so the report named no time and no budget for it.
	it("prints the late run's detail and the median time of a repeated row", () => {
		const took = (state: string, tookMs: number) =>
			pass([row("go", state, { tookMs, detail: `${state} ${tookMs}` })]);
		const [counted] = tally({ layers: { lsp: ["go"] } }, [
			took("pass", 100),
			took("late", 9000),
			took("pass", 200),
		]).rows;
		expect(counted).toMatchObject({ detail: "late 9000", tookMs: 200 });
	});

	// Recurrence: #6475, an attempt refused for invalid timing entered the
	// median, and the SLOWER label was read from it.
	it("times a row over its pass and late attempts only", () => {
		const attempt = (state: string, tookMs: number) =>
			pass([row("go", state, { tookMs })]);
		const median = (...passes: ReturnType<typeof pass>[]) =>
			tally({ layers: { lsp: ["go"] } }, passes).rows[0].tookMs;
		expect(
			median(
				attempt("pass", 100),
				attempt("fail", 9000),
				attempt("fail", 9000),
			),
		).toBe(100);
		expect(median(attempt("fail", 9000))).toBeUndefined();
		const invalid = tally({ layers: { lsp: ["go"] } }, [attempt("fail", 9000)]);
		const fine = tally({ layers: { lsp: ["go"] } }, [attempt("pass", 100)]);
		expect(compare(invalid, fine).map((r) => r.kind)).toEqual([undefined]);
	});

	it("reports a red over a row that did not run", () => {
		expect(verdict(pass([row("go", "fail"), row("rust", "skip")], 1))).toBe(
			EXIT.red,
		);
	});

	it("counts a row over the passes, and a pass that lacks it as not run", () => {
		const { rows } = tally(plan, [
			pass([row("go", "pass"), row("rust", "pass")]),
			pass([row("go", "fail"), row("rust", "pass")], 1),
			pass([row("rust", "pass")], 1),
		]);
		const go = rows.find((r) => r.runner === "server" && r.lang === "go");
		expect(go && rateOf(go)).toBe("1/2 passed, 1 failed, 1 not run");
		expect(go?.detail).toBe("go fail");
	});

	it("keeps two rows of one name in one table apart", () => {
		const { rows } = tally({ layers: { lsp: ["go"] } }, [
			pass([row("go", "fail"), row("go", "pass")], 1),
		]);
		expect(rows.map(rateOf)).toEqual(["0/1 passed, 1 failed", "1/1 passed"]);
	});

	const timed = (state: string, tookMs: number) =>
		tally({ layers: { lsp: ["go"] } }, [pass([row("go", state, { tookMs })])]);
	const kinds = (a: ReturnType<typeof tally>, b: ReturnType<typeof tally>) =>
		compare(a, b).map((r) => r.kind);

	// #6475: speed is judged against master on one machine, not a fixed table.
	it.each([
		[
			"a row that passed and is now late",
			"pass",
			100,
			"late",
			100,
			"pass-to-late",
		],
		["a row that takes much longer", "pass", 1000, "pass", 2000, "slower"],
		["a late row that takes much longer", "late", 1000, "late", 2000, "slower"],
	])("names %s", (_name, a, aMs, b, bMs, kind) => {
		expect(kinds(timed(b, bMs), timed(a, aMs))).toEqual([kind]);
	});

	it.each([
		["under the ratio", 4000, 5000],
		["under the floor", 100, 500],
		["faster", 2000, 1000],
	])("says nothing about a time %s", (_name, aMs, bMs) => {
		expect(kinds(timed("pass", bMs), timed("pass", aMs))).toEqual([]);
	});

	it("names each row whose counts differ between two commits", () => {
		const a = tally(plan, [pass([row("go", "pass"), row("rust", "pass")])]);
		const b = tally(plan, [pass([row("go", "fail")], 1)]);
		expect(compare(a, b)).toEqual([
			{
				key: "lsp | T | go | server",
				a: "1/1 passed",
				b: "0/1 passed, 1 failed",
			},
			{ key: "lsp | T | rust | server", a: "1/1 passed", b: "no such row" },
			{ key: "lsp | rust | (no row)", a: "no such row", b: "1 not run" },
		]);
	});
});

describe("local nightly options", () => {
	// #6475: the format layer runs alone, on the rows asked for.
	it("reads a formatter ask as the format layer alone", () => {
		expect(parseOptions(["--formatters=toml,go"])).toMatchObject({
			layers: ["format"],
			names: ["toml", "go"],
		});
	});

	it("reads servers and options", () => {
		expect(
			parseOptions([
				"go",
				"--repeat=5",
				"--slow=2",
				"--layers=lsp-gate",
				"--refresh=gopls",
			]),
		).toMatchObject({
			command: "run",
			names: ["go"],
			repeat: 5,
			slow: 2,
			refresh: "gopls",
			cpus: 4,
			memoryGb: 16,
			// The gate reads the handshake's census.
			layers: ["lsp", "lsp-gate"],
		});
	});

	it.each([
		[[]],
		[["--all", "go"]],
		[["go", "--repeat=0"]],
		[["go", "--repeat=1.5"]],
		[["go", "--slow=x"]],
		[["go", "--slow"]],
		[["go", "--refresh=../go"]],
		[["go", "--layers=lsp-gtae"]],
		[["go", "--repaet=5"]],
		// #6475: a second alone layer would be dropped without a word.
		[["--formatters=all", "--autofix=all"]],
		[["go", "--formatters=all"]],
		// #6475: `all` beside another name silently dropped that name.
		[["--formatters=all,typo"]],
		[["--autofix=all,"]],
		[["--linters=all,"]],
	])("refuses %j", (argv) => {
		expect(() => parseOptions(argv)).toThrow(UsageError);
	});
});

// A fixture the plan loses leaves no row behind, so the run would read green.
describe("local nightly plan", () => {
	const go = { lang: "go", runs: ["go"] };
	const rust = { lang: "rust", runs: ["rust"] };
	const borrow = { lang: "rust-borrow", runs: ["rust"] };
	const populations = { lsp: [go, rust, borrow], "lsp-gate": [go] };
	const pick = (names: string[], layers = ["lsp", "lsp-gate"]) =>
		select(populations, layers, names, (fx) => fx.runs);

	it("plans every fixture when no name is given", () => {
		expect(pick([])).toEqual({
			layers: { lsp: ["go", "rust", "rust-borrow"], "lsp-gate": ["go"] },
			servers: ["go", "rust"],
			unknown: [],
		});
	});

	it("picks one fixture by its name and all of a server by its id", () => {
		expect(pick(["rust-borrow"]).layers).toEqual({ lsp: ["rust-borrow"] });
		expect(pick(["rust"]).layers).toEqual({ lsp: ["rust", "rust-borrow"] });
		expect(pick(["rust-borrow"]).servers).toEqual(["rust"]);
	});

	it("reports each name that selects nothing", () => {
		expect(pick(["go", "nosuch"]).unknown).toEqual(["nosuch"]);
	});
});

// The linter layer starts no language server, but SwiftLint still loads its
// Swift runtime from the toolchain payload.
describe("local nightly row toolchains", () => {
	it.each([
		[{ linters: ["swiftlint"] }, [], ["swift"]],
		[{ linters: ["ruff-lint", "swiftlint"] }, ["swift"], ["swift"]],
		[{ linters: ["ruff-lint"] }, [], []],
		[{ lsp: ["swift"] }, ["swift", "elixir"], ["elixir", "swift"]],
	])("adds the payloads the selected rows need: %j", (layers, servers, out) => {
		expect(addToolchainServers(layers, servers)).toEqual(out);
	});
});

describe("local nightly refresh programs", () => {
	it("maps each installer program file to the fixtures that use it", () => {
		const fixtures = [
			{ lang: "expert", tools: ["expert"] },
			{ lang: "go", tools: ["gopls"] },
			{ lang: "html", tools: ["vscode-html-languageserver-bin"] },
			{ lang: "shuck", tools: [] },
			{ lang: "plain" },
		];
		expect(programFixtures(fixtures, TOOLS)).toEqual({
			expert: ["expert"],
			gopls: ["go"],
			"vscode-html-language-server": ["html"],
		});
	});
});

describe("the harness's rows as data", () => {
	const dirs: string[] = [];
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
	});

	it("writes each table, and marks a row nothing produced", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lens-rows-"));
		dirs.push(dir);
		const file = join(dir, "rows.jsonl");
		vi.stubEnv("PI_LENS_SMOKE_ROWS", file);
		vi.spyOn(console, "log").mockImplementation(() => {});
		report([row("go", "pass") as never], "T", {
			expected: [{ lang: "go" }, { lang: "rust" }],
		} as never);
		const { rows, skipped } = readNdjsonRows<{ title: string; rows: any[] }>(
			file,
		);
		expect(skipped).toBe(0);
		expect(rows).toHaveLength(1);
		expect(rows[0].title).toBe("T");
		expect(rows[0].rows.map(outcomeOf)).toEqual(["pass", "not-run"]);
	});
});

describe("what a server said", () => {
	it("reads an error line whole when it arrives in pieces", () => {
		// HLS writes its log in fragments of a few bytes; one row each hid the
		// line that named the missing server binary.
		const lines: string[] = [];
		const read = lineReader((line: string) => lines.push(line));
		for (const byte of Buffer.from("no é found\nlast"))
			read.push(Buffer.from([byte]));
		expect(lines).toEqual(["no é found"]);
		read.end();
		expect(lines).toEqual(["no é found", "last"]);
	});

	it("reads messages split across chunks", () => {
		const said: unknown[] = [];
		const read = frameReader((message: unknown) =>
			said.push(textOfMessage(message)),
		);
		const frame = (message: unknown) => {
			const body = Buffer.from(JSON.stringify(message));
			return Buffer.concat([
				Buffer.from(`Content-Length: ${body.length}\r\n\r\n`),
				body,
			]);
		};
		const stream = Buffer.concat([
			frame({ method: "window/logMessage", params: { message: "é ready" } }),
			frame({
				method: "textDocument/publishDiagnostics",
				params: {
					uri: "file:///w/main.rs",
					version: 2,
					diagnostics: [{ range: { start: { line: 2 } }, message: "borrowed" }],
				},
			}),
			frame({ id: 4, result: { kind: "full", items: [] } }),
			frame({ id: 5, result: { capabilities: {} } }),
		]);
		for (const byte of stream) read(Buffer.from([byte]));
		expect(said).toEqual([
			{ kind: "window/logMessage", text: "é ready" },
			{ kind: "diagnostics", text: "main.rs v2: line 3: borrowed" },
			{ kind: "diagnostics", text: "pull: none" },
			undefined,
		]);
	});
});

describe("the image", () => {
	it("is rebuilt when any file it copies changes", () => {
		// A copied file missing from the tag's digest would run a stale recipe.
		const read = (file: string) =>
			readFileSync(join(ROOT, "scripts", file), "utf8");
		const copied = read("local-nightly/Containerfile")
			.split("\n")
			.filter((line) => line.startsWith("COPY "))
			.flatMap((line) => line.split(" ").slice(1, -1));
		expect(copied.length).toBeGreaterThan(0);
		const cli = read("local-nightly.mjs");
		for (const file of copied) expect(cli).toContain(`"${file}"`);
	});
});

// #6808 review: the docs say an unknown row name is answered with the names.
describe("refusal", () => {
	const populations = {
		"test-runners": [{ lang: "go-test" }, { lang: "rspec" }],
	};

	it("lists a table layer's rows beside the unknown names", () => {
		expect(refusal(["bogus"], populations, true)).toBe(
			"no fixture and no server is named: bogus; there are go-test, rspec",
		);
	});

	it("lists none for the LSP layers, where a name can be a server", () => {
		expect(refusal(["bogus"], populations, false)).toBe(
			"no fixture and no server is named: bogus",
		);
	});
});
