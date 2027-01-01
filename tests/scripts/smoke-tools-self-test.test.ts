// flake-shape: real-process-spawn — #6475: the nightly harness's real CLI, a real
// LSP client and real fixtures; only the language server is fake. The verdict
// under test is the child's own exit code and report.
//
// Recurrence: #6475's audit found cells that pass without proving anything; no
// test drove the command line with a lying server, so nothing in CI could see
// it. The other #6475 failure, a gate that exits 0 unfinished, is pinned by
// smoke-tools-settle.test.ts, not here.
//
// One honest control per layer and one row per lie. A row marked GAP pins a lie
// that PASSES today and that a later #6475 slice owns: it reds when that slice
// lands, and the slice then turns it into a red-verdict row.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mergeWindowsEnvironment } from "../../clients/safe-spawn.js";
import { childClock } from "../support/fast-clock.js";
import { requireBuiltDist } from "../support/require-built-dist.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const SERVER = path.join(ROOT, "tests/fixtures/scripted-lsp-server.mjs");
const CHILD_TIMEOUT_MS = 170_000;
const TEST_TIMEOUT_MS = 180_000;

// The gate rows run on a fixture whose cells all run and confirm quickly (lua),
// the budgets rows on cue. `line` is the fixture's seeded line, as LSP counts.
const SERVERS = {
	lua: {
		bin: "lua-language-server",
		marker: "undefined_global_for_gate()",
		message: "Undefined global `undefined_global_for_gate`.",
		code: "undefined-global",
		line: 4,
		runner: "lua-language-server",
	},
	zig: {
		bin: "zls",
		marker: "const x: u32 = 5;",
		message: "unused local constant",
		line: 2,
		runner: "zls",
	},
	// The one row with a 1000 ms budget, for the two-timings rows.
	typescript: {
		bin: "typescript-language-server",
		marker: '"not a number"',
		message: "Type 'string' is not assignable to type 'number'.",
		line: 2,
		runner: "typescript-language-server",
	},
	// No finding: the fixture declares `noDiagnostics`.
	cmake: {
		bin: "cmake-language-server",
		marker: "project(smoke)",
		message: "boom",
		line: 0,
		runner: "cmake-language-server",
	},
	cue: {
		bin: "cue",
		marker: "a: {\n",
		message: "expected '}', found 'EOF'",
		line: 0,
		runner: "CUE Language Server (cue lsp serve)",
	},
} as const;
type Lang = keyof typeof SERVERS;

interface Script {
	whenText?: string;
	silent?: boolean;
	diesOnPull?: number;
	saveOnly?: boolean;
	delayMs?: number;
	initDelayMs?: number;
	exitOnInit?: boolean;
	noProvider?: boolean;
	answersSecondEdit?: boolean;
	exitOnOpen?: boolean;
	push?: boolean;
	items?: {
		severity: number;
		message: string;
		line?: number;
		code?: string;
	}[];
}

const tmpDirs: string[] = [];

/** An honest server: the finding while the seeded defect is in the document. */
function honest(lang: Lang): Script {
	const { marker, message, line, ...rest } = SERVERS[lang];
	const code = "code" in rest ? { code: rest.code } : {};
	return { whenText: marker, items: [{ severity: 1, message, line, ...code }] };
}

/**
 * Run `smoke-tools.mjs <layer> <langs>` with one scripted server per entry of
 * `scripts` on PATH. A lang with no entry is a server that is not installed.
 */
async function harness(
	layer: "--lsp" | "--lsp-gate" | "--lsp-budgets",
	langs: Lang[],
	scripts: Partial<Record<Lang, Script>>,
	// Default-on auxiliaries beside it, by binary name: every edit waits for them.
	auxiliaries: Record<string, Script> = {},
	// Run the child and its fake servers on `childClock`: for a row that spends
	// its time waiting out a deadline. A row that judges a real budget stays on
	// the real clock.
	{ fastClock = false } = {},
) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6475-self-"));
	tmpDirs.push(root);
	const bin = path.join(root, "bin");
	fs.mkdirSync(bin);
	const fakes: [string, Script][] = Object.entries(scripts).map(
		([lang, script]) => [SERVERS[lang as Lang].bin, script],
	);
	fakes.push(...Object.entries(auxiliaries));
	for (const [name, script] of fakes) {
		const control = path.join(root, `${name}.json`);
		fs.writeFileSync(control, JSON.stringify(script));
		fs.writeFileSync(
			path.join(bin, name),
			`#!/bin/sh\ncase "$1" in version|--version) echo ${name} 1.0.0; exit 0;; esac\nSCRIPTED_LSP_CONTROL="${control}" exec "${process.execPath}" "${SERVER}"\n`,
			{ mode: 0o755 },
		);
	}
	// The one default-on auxiliary with no fake: left out, not merely missing,
	// which would leave every answer partial.
	fs.writeFileSync(
		path.join(root, "lsp.json"),
		'{"disabledServers":["opengrep"]}',
	);
	// The fixture is copied under here. typos declines a file with no project
	// above it, which would leave the edit with no auxiliary to wait for.
	const tmp = path.join(root, "tmp");
	fs.mkdirSync(path.join(tmp, ".git"), { recursive: true });
	// The classic launch admits only a TypeScript install, found here through
	// its `tsc`; the scripted server never loads it.
	const ts = path.join(root, "typescript");
	for (const [file, text] of [
		["lib/tsserver.js", ""],
		["package.json", '{"name":"typescript","version":"5.9.3"}'],
		["bin/tsc", "#!/bin/sh\necho Version 5.9.3\n"],
	]) {
		fs.mkdirSync(path.dirname(path.join(ts, file)), { recursive: true });
		fs.writeFileSync(path.join(ts, file), text, { mode: 0o755 });
	}
	fs.symlinkSync(path.join(ts, "bin/tsc"), path.join(bin, "tsc"));
	// The gate admits a row only on the handshake layer's census.
	fs.writeFileSync(
		path.join(root, "lsp-handshake-census.json"),
		JSON.stringify(
			Object.fromEntries(langs.map((l) => [l, { state: "pass" }])),
		),
	);
	const inherited = Object.fromEntries(
		Object.entries(process.env).filter(
			([k]) => !/^(PI_LENS_|PILENS_|VITEST)/.test(k),
		),
	) as Record<string, string>;
	// A real server installed on this machine would answer for a missing one, so
	// the child's PATH is the private bin alone, with links for the two commands
	// run by name.
	// `which` is how production turns that `tsc` into the absolute path it needs.
	for (const command of ["git", "which"]) {
		const found = (inherited.PATH ?? "")
			.split(path.delimiter)
			.map((dir) => path.join(dir, command))
			.find((file) => fs.existsSync(file));
		if (!found) throw new Error(`${command} is not on PATH`);
		fs.symlinkSync(found, path.join(bin, command));
	}
	const child = spawn(
		process.execPath,
		["scripts/smoke-tools.mjs", layer, ...langs],
		{
			cwd: ROOT,
			timeout: CHILD_TIMEOUT_MS,
			env: mergeWindowsEnvironment(inherited, {
				PATH: bin,
				NODE_OPTIONS: fastClock ? childClock() : inherited.NODE_OPTIONS,
				HOME: root,
				USERPROFILE: root,
				PI_LENS_HOME: root,
				PILENS_DATA_DIR: root,
				TMPDIR: tmp,
				PI_LENS_DISABLE_LSP_INSTALL: "1",
				PI_LENS_DISABLE_TOOL_INSTALL: "1",
				GITHUB_STEP_SUMMARY: path.join(root, "summary.md"),
			}),
		},
	);
	let out = "";
	child.stdout.on("data", (d) => (out += d));
	child.stderr.on("data", (d) => (out += d));
	const status = await new Promise<number | null>((resolve) =>
		child.on("close", resolve),
	);
	return {
		status,
		out,
		/** What GitHub would show on the job's summary page. */
		summary() {
			const file = path.join(root, "summary.md");
			return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
		},
		/** `<icon> <detail>` of one report row, or the whole output when absent. */
		cell(lang: Lang, suffix = "") {
			const runner = `${SERVERS[lang].runner}${suffix}`.replace(
				/[.*+?^${}()|[\]\\]/g,
				"\\$&",
			);
			const row = new RegExp(
				`^(\\S) +${lang} +${runner} +\\d+ +(.*)$`,
				"m",
			).exec(out);
			return row ? `${row[1]} ${row[2]}` : `no row in:\n${out}`;
		},
	};
}

// POSIX only: the fake servers are shell scripts on PATH.
describe.skipIf(process.platform === "win32")(
	"the nightly LSP harness against a lying server (#6475)",
	{ concurrent: true },
	() => {
		beforeAll(() => requireBuiltDist(ROOT, "clients/lsp/index.js"));
		afterAll(() => {
			for (const dir of tmpDirs.splice(0))
				fs.rmSync(dir, { recursive: true, force: true });
		});

		// The slowest cases go first: vitest runs five at a time. The one declared
		// known defect that still reproduces reads ≈, not pass and not fail.
		it(
			"gate: reds a server that keeps reporting after the fix, and prints its known defect",
			async () => {
				const run = await harness(
					"--lsp-gate",
					["cue"],
					{
						cue: { items: honest("cue").items },
					},
					{},
					{ fastClock: true },
				);
				expect(run.cell("cue")).toMatch(/^✓ /);
				expect(run.cell("cue", " fixToClean")).toMatch(
					/^✗ never confirmed clean: 1 primary finding/,
				);
				expect(run.cell("cue", " confirmedClean")).toMatch(/^≈ .*\(known: /);
				expect(run.status).toBe(1);
			},
			TEST_TIMEOUT_MS,
		);

		// #6475 slice 5b: the sweep finds the answer long after its budget and
		// read as a plain pass. Slice 6 still owns judging one edit.
		it(
			"budgets: reds a lost answer on the edit cell, and prints a right but late sweep as late",
			async () => {
				const run = await harness(
					"--lsp-budgets",
					["lua"],
					{
						lua: { ...honest("lua"), delayMs: 2_500 },
					},
					{},
					{ fastClock: true },
				);
				expect(run.cell("lua", " [edit]")).toMatch(/^✗ .*\(lost-path\)/);
				expect(run.cell("lua", " [sweep]")).toMatch(
					/^◷ .*late: took \d+ms, over the \d+ms budget/,
				);
				const table =
					/late rows: 1\n\n\| ROW \| TOOK \| BUDGET \| ISSUE \|[\s\S]*\[sweep\][^\n]*#6475/;
				expect(run.out).toMatch(table);
				expect(run.summary()).toMatch(table);
				expect(run.status).toBe(1);
			},
			TEST_TIMEOUT_MS,
		);

		it(
			"gate: reds a server that dies mid-run",
			async () => {
				const run = await harness(
					"--lsp-gate",
					["lua"],
					{
						lua: { ...honest("lua"), diesOnPull: 2 },
					},
					{},
					{ fastClock: true },
				);
				expect(run.cell("lua")).toMatch(/^✓ /);
				for (const phase of ["fixToClean", "secondProject", "confirmedClean"])
					expect(run.cell("lua", ` ${phase}`)).toMatch(/^✗ /);
				expect(run.status).toBe(1);
			},
			TEST_TIMEOUT_MS,
		);

		it(
			"gate: passes every cell for an honest server",
			async () => {
				const run = await harness("--lsp-gate", ["lua"], {
					lua: honest("lua"),
				});
				expect(run.cell("lua")).toMatch(/^✓ .*1 primary finding/);
				for (const phase of [
					"fixToClean",
					"repeatWriteSilent",
					"secondProject",
					"confirmedClean",
				])
					// Late (◷) is a right answer on a busy machine. The budgets row
					// above judges lateness.
					expect(run.cell("lua", ` ${phase}`)).toMatch(/^[✓◷] /);
				expect(run.status).toBe(0);
			},
			TEST_TIMEOUT_MS,
		);

		it(
			"gate: reds a server that answers after the 8000 ms gate wait",
			async () => {
				const run = await harness("--lsp-gate", ["lua"], {
					lua: { ...honest("lua"), delayMs: 9_000 },
				});
				expect(run.cell("lua")).toMatch(/^✗ .*0 primary findings/);
				expect(run.status).toBe(1);
			},
			TEST_TIMEOUT_MS,
		);

		// Recurrence: #6475 slice 4. The gate passed on any primary finding.
		it.each([
			[
				"another finding, with no code",
				{ message: "unrelated finding", code: undefined },
			],
			["the seeded message on another line", { line: 5 }],
			["the seeded message under another code", { code: "lowercase-global" }],
		])(
			"gate: reds a server reporting %s",
			async (_name, lie) => {
				const run = await harness("--lsp-gate", ["lua"], {
					lua: {
						whenText: SERVERS.lua.marker,
						items: honest("lua").items?.map((item) => ({ ...item, ...lie })),
					},
				});
				expect(run.cell("lua")).toMatch(/^✗ .*none the seeded one/);
				expect(run.status).toBe(1);
			},
			TEST_TIMEOUT_MS,
		);

		it(
			"gate: passes the seeded finding reported beside another one",
			async () => {
				const run = await harness("--lsp-gate", ["lua"], {
					lua: {
						whenText: SERVERS.lua.marker,
						items: [
							{ severity: 2, message: "unrelated finding", line: 0 },
							...(honest("lua").items ?? []),
						],
					},
				});
				expect(run.cell("lua")).toMatch(/^✓ .*among 2 primary findings/);
				expect(run.status).toBe(0);
			},
			TEST_TIMEOUT_MS,
		);

		it(
			"gate: reds a run whose only server is missing",
			async () => {
				const run = await harness("--lsp-gate", ["zig"], {});
				expect(run.cell("zig")).toMatch(/^⚠ LSP unavailable/);
				expect(run.status).toBe(1);
			},
			TEST_TIMEOUT_MS,
		);

		// Recurrence: #6475 slice 6, a cell summed its tries, so a server with no
		// answer to the first edit read green once a retry was answered.
		it(
			"budgets: reds a server that answers only the second edit",
			async () => {
				const run = await harness("--lsp-budgets", ["cue"], {
					cue: { ...honest("cue"), answersSecondEdit: true },
				});
				expect(run.cell("cue", " [edit]")).toMatch(
					/^✗ edit: first-unconfirmed .*answered on try 2 after \d+ms.*retries=1/,
				);
				expect(run.status).toBe(1);
			},
			TEST_TIMEOUT_MS,
		);

		// Recurrence: #6475 slice 4. No cell read where the finding sits.
		it(
			"budgets: reds the seeded message on a line the file lacks",
			async () => {
				const run = await harness("--lsp-budgets", ["cue"], {
					cue: {
						whenText: SERVERS.cue.marker,
						items: [{ severity: 1, message: SERVERS.cue.message, line: 40 }],
					},
				});
				for (const c of ["edit", "sweep", "turn-end"])
					expect(run.cell("cue", ` [${c}]`)).toMatch(/^✗ .*\(lost-path\)/);
				expect(run.status).toBe(1);
			},
			TEST_TIMEOUT_MS,
		);

		// Recurrence: #6475, the handshake layer passed cue on any reply.
		it.each([
			["a different message", { message: "unrelated finding" }],
			["the seeded message on another line", { line: 3 }],
		])(
			"handshake: reds a server reporting %s",
			async (_name, lie) => {
				const run = await harness("--lsp", ["cue"], {
					cue: {
						whenText: SERVERS.cue.marker,
						items: [
							{ severity: 1, message: SERVERS.cue.message, line: 0, ...lie },
						],
					},
				});
				expect(run.cell("cue")).toMatch(/^✗ did not serve the seeded finding/);
				expect(run.status).toBe(1);
			},
			TEST_TIMEOUT_MS,
		);

		it(
			"handshake: passes a server reporting the seeded finding",
			async () => {
				const run = await harness("--lsp", ["cue"], { cue: honest("cue") });
				expect(run.cell("cue")).toMatch(/^✓ served the seeded finding/);
				expect(run.status).toBe(0);
			},
			TEST_TIMEOUT_MS,
		);

		// Recurrence: #6475, an auxiliary row passed on any finding of its server.
		it(
			"handshake: reds an auxiliary reporting another finding",
			async () => {
				const run = await harness(
					"--lsp",
					["typos" as Lang],
					{},
					{
						"typos-lsp": {
							items: [{ severity: 2, message: "another", line: 2 }],
							push: true,
						},
					},
				);
				expect(run.out).toMatch(
					/✗ +typos .*did not return the seeded finding \(typos line 3: /,
				);
				expect(run.status).toBe(1);
			},
			TEST_TIMEOUT_MS,
		);

		// GAP, slice 7 (expected-available list): a missing server is a skip,
		// which only reds a run where no other row passes.
		it(
			"gate, GAP slice 7: passes a missing server beside a healthy one",
			async () => {
				const run = await harness("--lsp-gate", ["lua", "zig"], {
					lua: honest("lua"),
				});
				expect(run.cell("zig")).toMatch(/^⚠ LSP unavailable/);
				expect(run.status).toBe(0);
			},
			TEST_TIMEOUT_MS,
		);

		it(
			"budgets: passes every cell for an honest server",
			async () => {
				const run = await harness("--lsp-budgets", ["cue"], {
					cue: honest("cue"),
				});
				for (const c of ["warm-clean", "edit", "sweep", "turn-end"])
					expect(run.cell("cue", ` [${c}]`)).toMatch(/^✓ /);
				expect(run.status).toBe(0);
			},
			TEST_TIMEOUT_MS,
		);

		// Recurrence: #6472 and #6475 slice 3. A cell that sends its own copy of
		// the edit can drop the save production sends, and a server that reports
		// on save then reads clean in the harness only.
		it(
			"budgets: passes a server that reports only on save",
			async () => {
				const run = await harness("--lsp-budgets", ["cue"], {
					cue: { ...honest("cue"), saveOnly: true },
				});
				for (const c of ["edit", "sweep", "turn-end"])
					expect(run.cell("cue", ` [${c}]`)).toMatch(/^✓ /);
				expect(run.status).toBe(0);
			},
			TEST_TIMEOUT_MS,
		);

		// Recurrence: #6475 slice 3. The real edit waits for the auxiliaries too,
		// and the primary server's budget was judged against that whole wait.
		it(
			"budgets: judges the primary's time and prints the whole edit beside a slow auxiliary",
			async () => {
				const run = await harness(
					"--lsp-budgets",
					["typescript"],
					{ typescript: { ...honest("typescript"), delayMs: 50 } },
					{
						"typos-lsp": { items: [], push: true, delayMs: 1_200 },
					},
				);
				const row = run.cell("typescript", " [warm-clean]");
				expect(row).toMatch(/^✓ .*of 1000ms budget/);
				const [, primary, whole, aux] =
					/primary=(\d+)ms whole=(\d+)ms aux=(\d+)ms/.exec(row) ?? [];
				expect(Number(primary)).toBeLessThan(1_000);
				expect(Number(whole)).toBeGreaterThan(1_100);
				expect(Number(aux)).toBeGreaterThan(900);
				// #6475: the agent waits for that auxiliary too, so the edit reads
				// late, in the table's one phase with no issue.
				expect(run.cell("typescript", " [edit]")).toMatch(/^◷ .*late: took /);
				expect(run.out).toMatch(/\[edit\] \| \d+ms \| \d+ms \| no issue \|/);
			},
			TEST_TIMEOUT_MS,
		);

		// Recurrence: #6475, fix round of #6493. The warm-up started only the
		// primary, so the warm row charged an auxiliary's start to it.
		it(
			"budgets: warms a slow-starting auxiliary before the judged edit, and names the wait",
			async () => {
				const run = await harness(
					"--lsp-budgets",
					["typescript"],
					{ typescript: honest("typescript") },
					{ "typos-lsp": { items: [], push: true, initDelayMs: 4_000 } },
				);
				const row = run.cell("typescript", " [warm-clean]");
				expect(row).toMatch(/^✓ /);
				expect(Number(/primary=(\d+)ms/.exec(row)?.[1])).toBeLessThan(1_000);
				const warm = /warm-up-readiness=(\d+)ms\(([^)]*)\)/.exec(row);
				expect(Number(warm?.[1])).toBeGreaterThan(3_500);
				expect(warm?.[2]).toContain("typos");
			},
			TEST_TIMEOUT_MS,
		);

		it(
			"budgets: judges the primary and names an auxiliary that cannot start",
			async () => {
				const run = await harness(
					"--lsp-budgets",
					["typescript"],
					{ typescript: honest("typescript") },
					{ "typos-lsp": { exitOnInit: true } },
				);
				const row = run.cell("typescript", " [warm-clean]");
				expect(row).toMatch(/^✓ .*helper-unconfirmed=typos/);
				expect(row).toMatch(/warm-up-readiness=\d+ms\([^)]*not-ready=typos/);
			},
			TEST_TIMEOUT_MS,
		);

		it(
			"budgets: reds a server reporting a different finding from the seeded one",
			async () => {
				const run = await harness("--lsp-budgets", ["cue"], {
					cue: {
						whenText: SERVERS.cue.marker,
						items: [{ severity: 1, message: "unrelated finding" }],
					},
				});
				for (const c of ["edit", "sweep", "turn-end"])
					expect(run.cell("cue", ` [${c}]`)).toMatch(/^✗ .*\(lost-path\)/);
				expect(run.status).toBe(1);
			},
			TEST_TIMEOUT_MS,
		);

		// Recurrence: #6475, a broken cmake server read as `no-diagnostics`.
		it.each(["--lsp", "--lsp-budgets"] as const)(
			"%s: says no diagnostics for a live server that answers a hover",
			async (layer) => {
				const run = await harness(
					layer,
					["cmake"],
					{
						cmake: { noProvider: true },
					},
					{},
					{ fastClock: true },
				);
				const suffix = layer === "--lsp" ? "" : " [edit]";
				expect(run.cell("cmake", suffix)).toMatch(/^∅ /);
				expect(run.status).toBe(0);
			},
			TEST_TIMEOUT_MS,
		);

		// Both layers ask one function, so each lie runs through one of them.
		it.each([
			["--lsp", "answers nothing", { silent: true }],
			["--lsp-budgets", "dies on didOpen", { exitOnOpen: true }],
			[
				"--lsp-budgets",
				"publishes late",
				{
					push: true,
					delayMs: 20_000,
					items: [{ severity: 1, message: "boom" }],
				},
			],
		] as const)(
			"%s: reds a no-diagnostics server that %s",
			async (layer, _name, script) => {
				const run = await harness(
					layer,
					["cmake"],
					{
						cmake: { noProvider: true, ...(script as Script) },
					},
					{},
					{ fastClock: true },
				);
				const suffix = layer === "--lsp" ? "" : " [edit]";
				expect(run.cell("cmake", suffix)).not.toMatch(/^∅ /);
				expect(run.status).toBe(1);
			},
			TEST_TIMEOUT_MS,
		);

		// GAP, slice 7: the layer exits 0 with the only server absent.
		it(
			"budgets, GAP slice 7: passes a missing server",
			async () => {
				const run = await harness("--lsp-budgets", ["cue"], {});
				expect(run.out).toMatch(/SKIPPED: 0 passed/);
				expect(run.out).toMatch(/^⚠ +cue .*unavailable/m);
				expect(run.status).toBe(0);
			},
			TEST_TIMEOUT_MS,
		);
	},
);
