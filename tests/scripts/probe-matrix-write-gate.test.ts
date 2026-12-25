// flake-shape: real-process-spawn — scripts/probe-clean-signal.mjs executes on import (it spawns language servers and ends in process.exit), so the write gate is observable only by running the real script and reading the doc it leaves; a source scan restated the gate's text and stayed green with the call removed (#5348).
import { execFile, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { childClock } from "../support/fast-clock.js";
import yaml from "../../clients/deps/js-yaml.js";
import { requireBuiltDist } from "../support/require-built-dist.js";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const DOC = path.join("docs", "lsp-capability-matrix.md");
const FOOTNOTE_HEADING = "## silentOnClean drift (nightly-generated)";
const STALE_FOOTNOTE = "STALE-FOOTNOTE-SENTINEL";

// The script derives its repo root from its own file URL, so it runs from a
// scratch root that holds a real copy of the script, links to everything else
// it imports (scripts/lib, smoke-tools, dist) and its own copy of the doc.
// The roots, the pinned homes and the tmpdir all sit under one scratch dir:
// the run writes a drift summary and stale-cell files to os.tmpdir().
describe.skipIf(process.platform === "win32")(
	"the probe leaves the tracked matrix alone unless asked (#5348)",
	() => {
		// Recurrence it prevents: the first run of scripts/probe-clean-signal.mjs
		// in a checkout rewrote the tracked docs/lsp-capability-matrix.md (the
		// measurement lane had to `git checkout --` it). The write is now behind
		// `--write-matrix`; a source scan of that gate stayed green with the
		// `updateMatrix(rows)` call removed, which would stop the nightly refresh
		// PR without a red anywhere.
		let scratch = "";
		let seed = "";

		beforeAll(() => {
			requireBuiltDist(
				repoRoot,
				"clients/lsp/index.js",
				"clients/lsp/config.js",
				"clients/path-utils.js",
				"clients/lsp/wait-policy/strategies.js",
			);
			scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-write-gate-"));
			fs.mkdirSync(path.join(scratch, "scripts"));
			fs.mkdirSync(path.join(scratch, "docs"));
			fs.mkdirSync(path.join(scratch, "tmp"));
			fs.copyFileSync(
				path.join(repoRoot, "scripts", "probe-clean-signal.mjs"),
				path.join(scratch, "scripts", "probe-clean-signal.mjs"),
			);
			for (const rel of ["scripts/lib", "scripts/smoke-tools.mjs", "dist"]) {
				fs.symlinkSync(
					path.join(repoRoot, rel),
					path.join(scratch, rel),
					rel === "scripts/smoke-tools.mjs" ? "file" : "dir",
				);
			}
			// The committed footnote varies with the last nightly; a sentinel in
			// its place makes "the flagged run rewrote the doc" independent of it.
			const tracked = fs.readFileSync(path.join(repoRoot, DOC), "utf8");
			const at = tracked.indexOf(FOOTNOTE_HEADING);
			seed = `${at < 0 ? tracked : tracked.slice(0, at)}${FOOTNOTE_HEADING}\n\n${STALE_FOOTNOTE}\n`;
		});

		afterAll(() => {
			fs.rmSync(scratch, { recursive: true, force: true });
		});

		// A lang no fixture has: the run spawns no language server, reaches the
		// real report and `updateMatrix`, and exits 0.
		const runProbe = (flags: string[]) => {
			fs.writeFileSync(path.join(scratch, DOC), seed);
			const result = spawnSync(
				process.execPath,
				[
					path.join(scratch, "scripts", "probe-clean-signal.mjs"),
					"no-such-lang",
					...flags,
				],
				{
					cwd: scratch,
					encoding: "utf8",
					timeout: 120_000,
					env: {
						...process.env,
						PI_LENS_HOME: path.join(scratch, "home"),
						PILENS_DATA_DIR: path.join(scratch, "home"),
						TMPDIR: path.join(scratch, "tmp"),
						TEMP: path.join(scratch, "tmp"),
						TMP: path.join(scratch, "tmp"),
					},
				},
			);
			return {
				status: result.status,
				stdout: result.stdout,
				stderr: result.stderr,
				doc: fs.readFileSync(path.join(scratch, DOC), "utf8"),
			};
		};

		it("leaves the doc byte-identical and says so when the flag is absent", () => {
			const run = runProbe([]);
			expect(run.status).toBe(0);
			expect(run.stderr).toContain(
				"matrix update skipped: docs/lsp-capability-matrix.md is written only with --write-matrix",
			);
			expect(run.stderr).not.toContain("Updated docs/lsp-capability-matrix.md");
			expect(run.doc).toBe(seed);
			// #5960: the same real run prints the silence columns, and `unknown` is
			// its own count. Recurrence it prevents: an unreached row folded into a
			// yes/no tally would read as a measurement.
			expect(run.stdout).toContain("WITHDRAWAL");
			expect(run.stdout).toContain("OPEN-CLEAN");
			expect(run.stdout).toContain(
				"withdrawal (fix publishes the empty set):  yes=0 no=0 unknown=0",
			);
			expect(run.stdout).toContain(
				"open-clean (clean open publishes):         publishes=0 silent=0 unknown=0",
			);
		}, 130_000);

		it("rewrites the doc when --write-matrix is passed", () => {
			const run = runProbe(["--write-matrix"]);
			expect(run.status).toBe(0);
			expect(run.stderr).toContain("Updated docs/lsp-capability-matrix.md");
			expect(run.doc).not.toBe(seed);
			expect(run.doc).not.toContain(STALE_FOOTNOTE);
		}, 130_000);
	},
);

describe("the nightly passes the write flag (#5348)", () => {
	it("keeps the nightly step on --write-matrix", () => {
		// Recurrence it prevents: gating the write without passing the flag in
		// the nightly would leave the refresh PR carrying no matrix.
		const workflow = yaml.load(
			fs.readFileSync(
				path.join(repoRoot, ".github/workflows/tool-smoke.yml"),
				"utf8",
			),
		) as { jobs: Record<string, { steps: Array<{ run?: string }> }> };
		const probeRuns = workflow.jobs["tool-smoke"].steps
			.map((step) => step.run ?? "")
			.filter((run) => run.includes("probe-clean-signal.mjs"));
		expect(probeRuns).toHaveLength(1);
		expect(probeRuns[0]).toContain("--write-matrix");
	});
});

// #5960 r2 F1. Recurrence it prevents: a live server that said it was still
// loading was measured `open-clean=silent`, because the silence phases threw the
// touch's result away and an empty publish trace read as a quiet server; the
// withdrawal read `no` for the same reason. The driver runs the production
// `createProbeFixture` over the production `LSPService` and a real stdio child
// (the shared fake server, publishing on a change of its set, the way marksman
// does), with the extension log live so the trace is the production sink. The
// ready server is the control: its own quiet deadline is silence and must still
// be measured, or every row would blank.
describe.skipIf(process.platform === "win32")(
	"the silence columns over a real server's own touch result (#5960 r2)",
	() => {
		let scratch = "";
		const driver = path.join(
			repoRoot,
			"tests",
			"fixtures",
			"probe-silence-live-driver.mjs",
		);

		beforeAll(() => {
			requireBuiltDist(
				repoRoot,
				"clients/lsp/index.js",
				"clients/lsp/config.js",
				"clients/path-utils.js",
			);
			scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-silence-live-"));
		});

		afterAll(() => {
			fs.rmSync(scratch, { recursive: true, force: true });
		});

		type Touch = { file?: string; inconclusive?: boolean; reason?: string };
		const measure = async (name: string, serverEnv: Record<string, string>) => {
			const root = path.join(scratch, name);
			fs.mkdirSync(path.join(root, "home"), { recursive: true });
			const env: NodeJS.ProcessEnv = {
				...process.env,
				PI_LENS_HOME: path.join(root, "home"),
				PILENS_DATA_DIR: path.join(root, "home"),
				PI_LENS_DISABLE_LSP_INSTALL: "1",
				PI_LENS_TEST_MODE: "0",
				PILENS_PUB_DEBUG: "1",
				NODE_OPTIONS: childClock(),
				TMPDIR: path.join(scratch, "tmp"),
			};
			delete env.VITEST;
			fs.mkdirSync(path.join(scratch, "tmp"), { recursive: true });
			const { stdout } = await promisify(execFile)(
				process.execPath,
				[driver, repoRoot, root, JSON.stringify(serverEnv)],
				{ env, timeout: 100_000, encoding: "utf8" },
			);
			const line = stdout.split("\n").find((l) => l.startsWith("ROW "));
			expect(line, stdout).toBeDefined();
			return JSON.parse(String(line).slice(4)) as {
				behavior: string;
				withdrawal: string;
				openClean: string;
				detail: string;
				touches: Touch[];
			};
		};

		it("reads both columns unknown for a server whose touch says it is still loading", async () => {
			const row = await measure("loading", { FAKE_LSP_LOADING_MS: "60000" });
			// The premise, off the real client: the child was alive, had published
			// its finding, and the touch itself named loading.
			expect(row.behavior).toBe("silent");
			expect(row.touches.map((t) => t.reason)).toContain("server-loading");
			expect(row.withdrawal).toBe("unknown");
			expect(row.openClean).toBe("unknown");
			expect(row.detail).toContain("fix window not measured");
		}, 120_000);

		it("still measures a ready server's quiet deadline as silence", async () => {
			const row = await measure("ready", {});
			const reasons = row.touches.map((t) => t.reason);
			expect(reasons).toContain("diagnostics-wait");
			expect(reasons).not.toContain("server-loading");
			expect(row.withdrawal).toBe("yes");
			expect(row.openClean).toBe("silent");
			// #5960 r4: the clean open's silence was proven by the control, the dirty
			// text in a fresh sibling, answered by the same real client.
			expect(row.touches.map((t) => t.file)).toContain(
				"clean-probe-control/note.md",
			);
		}, 120_000);
	},
);
