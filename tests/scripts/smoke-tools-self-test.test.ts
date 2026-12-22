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
import { requireBuiltDist } from "../support/require-built-dist.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const SERVER = path.join(ROOT, "tests/fixtures/scripted-lsp-server.mjs");
const CHILD_TIMEOUT_MS = 170_000;
const TEST_TIMEOUT_MS = 180_000;

// The gate has no finding identity, so its rows run on a fixture whose cells all
// run and confirm quickly (lua). The budgets rows need a fixture that names its
// finding, which only `cue` does among the single-binary ones.
const SERVERS = {
	lua: {
		bin: "lua-language-server",
		marker: "undefined_global_for_gate()",
		message: "Undefined global `undefined_global_for_gate`.",
		runner: "lua-language-server",
	},
	zig: {
		bin: "zls",
		marker: "const x: u32 = 5;",
		message: "unused local constant",
		runner: "zls",
	},
	cue: {
		bin: "cue",
		marker: "a: {\n",
		message: "expected '}', found 'EOF'",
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
	items?: { severity: number; message: string; line?: number }[];
}

const tmpDirs: string[] = [];

/** An honest server: the finding while the seeded defect is in the document. */
function honest(lang: Lang): Script {
	const { marker, message } = SERVERS[lang];
	return { whenText: marker, items: [{ severity: 1, message }] };
}

/**
 * Run `smoke-tools.mjs <layer> <langs>` with one scripted server per entry of
 * `scripts` on PATH. A lang with no entry is a server that is not installed.
 */
async function harness(
	layer: "--lsp-gate" | "--lsp-budgets",
	langs: Lang[],
	scripts: Partial<Record<Lang, Script>>,
) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6475-self-"));
	tmpDirs.push(root);
	const bin = path.join(root, "bin");
	fs.mkdirSync(bin);
	for (const [lang, script] of Object.entries(scripts)) {
		const { bin: name } = SERVERS[lang as Lang];
		const control = path.join(root, `${lang}.json`);
		fs.writeFileSync(control, JSON.stringify(script));
		fs.writeFileSync(
			path.join(bin, name),
			`#!/bin/sh\ncase "$1" in version|--version) echo ${name} 1.0.0; exit 0;; esac\nSCRIPTED_LSP_CONTROL="${control}" exec "${process.execPath}" "${SERVER}"\n`,
			{ mode: 0o755 },
		);
	}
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
	// the child's PATH is the private bin alone, with a link for `git`, the one
	// command the harness runs by name.
	const git = (inherited.PATH ?? "")
		.split(path.delimiter)
		.map((dir) => path.join(dir, "git"))
		.find((file) => fs.existsSync(file));
	if (!git) throw new Error("git is not on PATH");
	fs.symlinkSync(git, path.join(bin, "git"));
	const child = spawn(
		process.execPath,
		["scripts/smoke-tools.mjs", layer, ...langs],
		{
			cwd: ROOT,
			timeout: CHILD_TIMEOUT_MS,
			env: mergeWindowsEnvironment(inherited, {
				PATH: bin,
				HOME: root,
				USERPROFILE: root,
				PI_LENS_HOME: root,
				PILENS_DATA_DIR: root,
				PI_LENS_DISABLE_LSP_INSTALL: "1",
				PI_LENS_DISABLE_TOOL_INSTALL: "1",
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

		// The three slowest cases go first: vitest runs five at a time.
		it(
			"gate: reds a server that keeps reporting after the fix",
			async () => {
				const run = await harness("--lsp-gate", ["lua"], {
					lua: { items: honest("lua").items },
				});
				expect(run.cell("lua")).toMatch(/^✓ /);
				expect(run.cell("lua", " fixToClean")).toMatch(
					/^✗ never confirmed clean: 1 primary finding/,
				);
				expect(run.status).toBe(1);
			},
			TEST_TIMEOUT_MS,
		);

		// The sweep half is a GAP, slice 6 (judge one edit against its budget):
		// the sweep finds the answer long after its budget and passes.
		it(
			"budgets: reds a late answer on the edit cell; GAP slice 6: the sweep passes it",
			async () => {
				const run = await harness("--lsp-budgets", ["cue"], {
					cue: { ...honest("cue"), delayMs: 4_000 },
				});
				expect(run.cell("cue", " [edit]")).toMatch(/^✗ .*\(lost-path\)/);
				const sweep = run.cell("cue", " [sweep]");
				const taken = /in (\d+)ms \(budget (\d+)ms\)/.exec(sweep);
				expect(sweep).toMatch(/^✓ /);
				expect(Number(taken?.[1])).toBeGreaterThan(Number(taken?.[2]));
				expect(run.status).toBe(1);
			},
			TEST_TIMEOUT_MS,
		);

		it(
			"gate: reds a server that dies mid-run",
			async () => {
				const run = await harness("--lsp-gate", ["lua"], {
					lua: { ...honest("lua"), diesOnPull: 2 },
				});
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
					expect(run.cell("lua", ` ${phase}`)).toMatch(/^✓ /);
				expect(run.status).toBe(0);
			},
			TEST_TIMEOUT_MS,
		);

		it(
			"gate: reds a server that says nothing",
			async () => {
				const run = await harness("--lsp-gate", ["lua"], {
					lua: { silent: true },
				});
				expect(run.cell("lua")).toMatch(/^✗ .*0 primary findings/);
				expect(run.status).toBe(1);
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

		// GAP, slice 4 (every fixture names its finding): the gate counts
		// primary findings and never reads which one it got.
		it(
			"gate, GAP slice 4: passes a server reporting a different finding",
			async () => {
				const run = await harness("--lsp-gate", ["lua"], {
					lua: {
						whenText: SERVERS.lua.marker,
						items: [{ severity: 1, message: "unrelated finding" }],
					},
				});
				expect(run.cell("lua")).toMatch(/^✓ .*1 primary finding/);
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

		// GAP, slice 4 (every fixture names its finding): no cell reads where the
		// finding sits, so the right message on a line the file lacks passes.
		it(
			"budgets, GAP slice 4: passes a server reporting the seeded finding in the wrong place",
			async () => {
				const run = await harness("--lsp-budgets", ["cue"], {
					cue: {
						whenText: SERVERS.cue.marker,
						items: [{ severity: 1, message: SERVERS.cue.message, line: 40 }],
					},
				});
				for (const c of ["warm-clean", "edit", "sweep", "turn-end"])
					expect(run.cell("cue", ` [${c}]`)).toMatch(/^✓ /);
				expect(run.status).toBe(0);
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
