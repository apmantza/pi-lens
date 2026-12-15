// flake-shape: none — pure verdicts plus a fake process boundary; the one real read is the committed workflow file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "../../clients/deps/js-yaml.js";
import { afterEach, describe, expect, it } from "vitest";
import {
	BLOCKED_REPORT_ARGS,
	collectFacts,
	GIT_INSTALL_ARGS,
	judge,
	main,
	reportsNoBlockedScripts,
	RPC_LOAD_CHECK,
} from "../../scripts/git-install-smoke.mjs";

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);

// Reports captured from bun 1.4.5 and pnpm 11.21.0 on a git install of
// c195e9efe0 (blocked) and of the same tree with the approvals (clean).
const BUN_CLEAN =
	'bun pm untrusted v1.4.5 (a7733435c)\n\nFound 0 untrusted dependencies with scripts.\n\nThis means all packages with scripts are in "trustedDependencies" or none of your dependencies have scripts.\n';
const BUN_BLOCKED =
	"bun pm untrusted v1.4.5 (a7733435c)\n\n./node_modules/@ast-grep/cli @0.51.3\n » [postinstall]: node postinstall.js\n\nThese dependencies had their lifecycle scripts blocked during install.\n";
const PNPM_CLEAN =
	"Automatically ignored builds during installation:\n  None\n";
const PNPM_BLOCKED =
	'Automatically ignored builds during installation:\n  @ast-grep/cli\nhint: To allow the execution of build scripts for a package, add its name to "allowBuilds" and set to "true", then run "pnpm rebuild".\n';
const PLACEHOLDER_WARNING =
	"[warn] postinstall script did not run; falling back to runtime binary resolution.\nEnable postinstall to avoid the per-invocation overhead.\n";
const BUN_PREPARE_LOG =
	'$ bun run build:dist\n[build-dist-tsc] npm_execpath is not npm (/x/bun.exe) — this step uses npm\'s `exec --package` syntax.\nerror: script "build:dist" exited with code 1\nerror: prepare script from "pi-lens" exited with 1\n';

type Run = {
	status: number | null;
	stdout?: string;
	stderr?: string;
	error?: Error;
};
const ok = (stdout = "", stderr = ""): Run => ({ status: 0, stdout, stderr });

function facts(over: Record<string, unknown> = {}) {
	return {
		checkout: { ...ok(), step: "git checkout" },
		install: ok("done"),
		report: ok(BUN_CLEAN),
		binary: {
			path: "/w/pi-lens/node_modules/.bin/ast-grep",
			present: true,
			pinned: "0.51.3",
			run: ok("ast-grep 0.51.3\n"),
		},
		entries: [{ rel: "./dist/index.js", present: true }],
		piLoad: ok("PASS: pi-lens loaded"),
		...over,
	};
}

const verdict = (pm: "npm" | "bun" | "pnpm", f: unknown) =>
	Object.fromEntries(
		judge(pm, f).map((r: { name: string; ok: boolean }) => [r.name, r.ok]),
	);
const detail = (pm: "npm" | "bun" | "pnpm", f: unknown, name: string) =>
	judge(pm, f).find((r: { name: string }) => r.name === name)?.detail ?? "";

const ALL_PASS = {
	checkout: true,
	install: true,
	"blocked-scripts": true,
	"ast-grep-binary": true,
	"extension-entry": true,
	"pi-loads": true,
};

describe("git-install smoke verdicts (#6189)", () => {
	it("passes only when every outcome is in its known-good form", () => {
		expect(verdict("bun", facts())).toEqual(ALL_PASS);
		expect(verdict("pnpm", facts({ report: ok(PNPM_CLEAN) }))).toEqual(
			ALL_PASS,
		);
	});

	// Recurrence: #6187 shipped through `--allow-soft`, which read a blocked
	// @ast-grep/cli postinstall as a warning. Both witnesses of a blocked script
	// fail on their own, so removing either check leaves the other red.
	it("fails a blocked postinstall through the report and through the binary", () => {
		const blocked = facts({
			report: ok(BUN_BLOCKED),
			binary: {
				path: "/b",
				present: true,
				pinned: "0.51.3",
				run: ok("ast-grep 0.51.3\n", PLACEHOLDER_WARNING),
			},
		});
		expect(verdict("bun", blocked)).toEqual({
			...ALL_PASS,
			"blocked-scripts": false,
			"ast-grep-binary": false,
		});
		expect(detail("bun", blocked, "ast-grep-binary")).toContain(
			"postinstall script did not run",
		);
		expect(
			verdict("pnpm", facts({ report: ok(PNPM_BLOCKED) }))["blocked-scripts"],
		).toBe(false);
		expect(
			verdict(
				"bun",
				facts({
					binary: {
						path: "/b",
						present: true,
						pinned: "0.51.3",
						run: ok("ast-grep 0.51.3\n", PLACEHOLDER_WARNING),
					},
				}),
			)["ast-grep-binary"],
		).toBe(false);
	});

	// A report whose text this gate does not recognise is a failure, not a pass:
	// a package manager that rewords its "none blocked" line must turn the cell
	// red rather than green.
	it("fails a report it does not recognise or that failed to run", () => {
		for (const stdout of [
			"",
			"ok\n",
			"Found 3 untrusted dependencies with scripts.\n",
		]) {
			expect(
				verdict("bun", facts({ report: ok(stdout) }))["blocked-scripts"],
			).toBe(false);
		}
		for (const stdout of [
			"",
			"None\n",
			"Automatically ignored builds during installation:\n  None\n  esbuild\n",
			"Automatically ignored builds during installation:\n",
		]) {
			expect(
				verdict("pnpm", facts({ report: ok(stdout) }))["blocked-scripts"],
			).toBe(false);
		}
		expect(reportsNoBlockedScripts("bun", BUN_CLEAN)).toBe(true);
		expect(reportsNoBlockedScripts("pnpm", PNPM_CLEAN)).toBe(true);
		const exited = facts({
			report: { status: 1, stdout: BUN_CLEAN, stderr: "" },
		});
		expect(verdict("bun", exited)["blocked-scripts"]).toBe(false);
		const missing = facts({
			report: { status: null, error: new Error("spawn bun ENOENT") },
		});
		expect(detail("bun", missing, "blocked-scripts")).toContain("ENOENT");
	});

	it("fails an ast-grep that is absent, mismatched, noisy, failing or unpinned", () => {
		const bin = (over: Record<string, unknown>) =>
			facts({
				binary: {
					path: "/b",
					present: true,
					pinned: "0.51.3",
					run: ok("ast-grep 0.51.3\n"),
					...over,
				},
			});
		const cases: Array<[string, Record<string, unknown>]> = [
			["absent", { present: false, run: undefined }],
			["version mismatch", { run: ok("ast-grep 0.50.0\n") }],
			["empty output", { run: ok("") }],
			["unknown stderr", { run: ok("ast-grep 0.51.3\n", "something new\n") }],
			[
				"exit 1",
				{ run: { status: 1, stdout: "ast-grep 0.51.3\n", stderr: "" } },
			],
			["spawn error", { run: { status: null, error: new Error("EACCES") } }],
			["no pinned version", { pinned: undefined }],
		];
		for (const [label, over] of cases) {
			expect(verdict("bun", bin(over))["ast-grep-binary"], label).toBe(false);
		}
	});

	// Recurrence: #6197 admitted the Bun prepare failure (#6193) and lifted
	// pnpm's packageManager refusal (#6194) so the cells could judge the
	// scripts, and a Bun or pnpm `git:` install of pi-lens kept failing behind a
	// green cell. No non-zero install passes, those two logs included.
	it("fails every install that did not exit 0, the #6193 and #6194 logs included", () => {
		const exit = (status: number | null, stderr: string) =>
			facts({ install: { status, stdout: "", stderr } });
		expect(verdict("bun", exit(0, ""))["install"]).toBe(true);
		expect(verdict("bun", exit(1, BUN_PREPARE_LOG))["install"]).toBe(false);
		expect(detail("bun", exit(1, BUN_PREPARE_LOG), "install")).toContain(
			"exit 1",
		);
		expect(verdict("bun", exit(1, "Segmentation fault\n"))["install"]).toBe(
			false,
		);
		expect(
			verdict("pnpm", exit(1, "[ERROR] This project is configured to use npm"))[
				"install"
			],
		).toBe(false);
		expect(
			verdict(
				"bun",
				facts({ install: { status: null, error: new Error("ETIMEDOUT") } }),
			)["install"],
		).toBe(false);
	});

	// npm keeps no blocked-scripts report (#6193 scope, the npm cell): its
	// row passes only once the install ran, and ast-grep-binary carries the
	// witness, so a blocked postinstall still reds there.
	it("judges npm's blocked-scripts row by the install, and its binary as for the others", () => {
		const { report: _report, ...npmFacts } = facts();
		expect(verdict("npm", npmFacts)).toEqual(ALL_PASS);
		expect(
			verdict("npm", { checkout: facts().checkout })["blocked-scripts"],
		).toBe(false);
		expect(
			verdict(
				"npm",
				facts({
					binary: {
						path: "/b",
						present: true,
						pinned: "0.51.3",
						run: ok("ast-grep 0.51.3\n", PLACEHOLDER_WARNING),
					},
				}),
			)["ast-grep-binary"],
		).toBe(false);
	});

	// An outcome that never ran is a failure: a clone or checkout error, an
	// absent step and an empty fact set all leave the later outcomes red.
	it("fails every outcome that was not reached", () => {
		expect(
			verdict("bun", {
				checkout: { status: 128, stderr: "fatal", step: "git clone" },
			}),
		).toEqual({
			checkout: false,
			install: false,
			"blocked-scripts": false,
			"ast-grep-binary": false,
			"extension-entry": false,
			"pi-loads": false,
		});
		expect(Object.values(verdict("bun", {})).every((v) => v === false)).toBe(
			true,
		);
		const { binary: _binary, ...noProbe } = facts();
		expect(verdict("bun", noProbe)).toEqual({
			...ALL_PASS,
			"ast-grep-binary": false,
		});
	});
});

describe("git-install smoke collection (#6189)", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const d of dirs.splice(0))
			fs.rmSync(d, { recursive: true, force: true });
	});

	function drive(
		pm: "npm" | "bun" | "pnpm",
		over: Record<string, Run> = {},
		{ relativeWork = false, built = true, pi = "/pi" } = {},
	) {
		const work = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-git-smoke-"));
		dirs.push(work);
		const calls: Array<{
			command: string;
			args: string[];
			env?: Record<string, string>;
			cwd?: string;
		}> = [];
		const run = (
			command: string,
			args: string[],
			opts: { cwd?: string; env?: Record<string, string> } = {},
		) => {
			calls.push({ command, args, ...opts });
			const key =
				command === process.execPath
					? "rpc-load-check"
					: command === "git"
						? `git ${args[0]}`
						: command.endsWith("ast-grep")
							? "ast-grep"
							: `${command} ${args[0]}`;
			if (over[key]) return over[key];
			if (command === "git" && args[0] === "clone") {
				const dir = args[2];
				fs.mkdirSync(path.join(dir, "node_modules", ".bin"), {
					recursive: true,
				});
				fs.writeFileSync(
					path.join(dir, "package.json"),
					JSON.stringify({
						dependencies: { "@ast-grep/cli": "0.51.3" },
						pi: { extensions: ["./dist/index.js"] },
					}),
				);
				fs.writeFileSync(
					path.join(dir, "node_modules", ".bin", "ast-grep"),
					"",
				);
				return ok();
			}
			if (args[0] === "install" && command === pm && built) {
				// The root prepare's product: what pi loads from the clone.
				const dir = opts.cwd ?? "";
				fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
				fs.writeFileSync(path.join(dir, "dist", "index.js"), "");
			}
			if (key === "ast-grep") return ok("ast-grep 0.51.3\n");
			if (key === `${pm} ${BLOCKED_REPORT_ARGS[pm]?.[0]}`)
				return ok(pm === "bun" ? BUN_CLEAN : PNPM_CLEAN);
			return ok();
		};
		return {
			calls,
			work,
			results: judge(
				pm,
				collectFacts({
					pm,
					repo: "/r",
					ref: "abc123",
					work: relativeWork ? path.relative(process.cwd(), work) : work,
					pi,
					run,
				}),
			),
		};
	}

	it("clones, checks out the ref, then installs with pi's arguments in the clone", () => {
		for (const pm of ["npm", "bun", "pnpm"] as const) {
			const { calls, results } = drive(pm);
			expect(results.every((r: { ok: boolean }) => r.ok)).toBe(true);
			expect(calls[0]).toMatchObject({
				command: "git",
				args: ["clone", "/r", expect.stringMatching(/pi-lens$/)],
			});
			expect(calls[1]).toMatchObject({
				command: "git",
				args: ["checkout", "abc123"],
			});
			const install = calls.find(
				(c) => c.command === pm && c.args[0] === "install",
			);
			expect(install?.args).toEqual(GIT_INSTALL_ARGS[pm]);
			expect(install?.cwd).toBe(calls[1].cwd);
			// The install and its report get the scratch home git got and nothing
			// more: an override that lifts a package-manager refusal (#6194's
			// `pnpm_config_pm_on_fail`) would hide the failure a user meets.
			expect(install?.env).toEqual(calls[0].env);
			const report = calls.find(
				(c) => c.command === pm && c.args[0] !== "install",
			);
			// npm keeps no blocked-scripts report, so it runs none.
			expect(report?.args).toEqual(BLOCKED_REPORT_ARGS[pm]);
			if (report) expect(report.env).toEqual(calls[0].env);
			expect(calls.find((c) => c.command.endsWith("ast-grep"))?.args).toEqual([
				"--version",
			]);
		}
	});

	// Recurrence (#6197 review F7, shape 82): the cell's children ran with the
	// caller's real HOME, so a local run wrote ~/.bun, the pnpm store and ~/.npm.
	// Every spawn (git, the package manager, its report, ast-grep) gets the one
	// scratch home under --work; the real home stays out of every child env.
	it("pins the scratch home for every child it spawns", () => {
		for (const pm of ["npm", "bun", "pnpm"] as const) {
			const { calls, work } = drive(pm);
			expect(calls.length).toBeGreaterThanOrEqual(5);
			for (const c of calls) {
				const home = path.join(work, "home");
				expect(c.env, `${c.command} ${c.args[0]}`).toMatchObject({
					HOME: home,
					USERPROFILE: home,
					XDG_CACHE_HOME: path.join(home, ".cache"),
				});
				expect(c.env?.HOME).not.toBe(process.env.HOME);
			}
		}
	});

	// Recurrence (#6197 review, CodeRabbit): a relative --work was joined as
	// given, and the install, its report and ast-grep run with their cwd inside
	// the clone, so the clone path, the scratch home and the binary resolved a
	// second time from there and repeated the prefix. Every path handed to a
	// child is absolute and under the work directory.
	it("hands every child absolute paths under a relative --work", () => {
		const { calls, work, results } = drive("pnpm", {}, { relativeWork: true });
		expect(results.every((r: { ok: boolean }) => r.ok)).toBe(true);
		const real = fs.realpathSync(work);
		const under = (p: string | undefined) =>
			typeof p === "string" &&
			path.isAbsolute(p) &&
			fs.realpathSync(p).startsWith(real);
		expect(under(calls[0].args[2])).toBe(true);
		for (const c of calls) {
			expect(under(c.env?.HOME), `${c.command} HOME`).toBe(true);
			if (c.cwd !== undefined) expect(under(c.cwd), c.command).toBe(true);
		}
		const astGrep = calls.find((c) => c.command.endsWith("ast-grep"));
		expect(under(astGrep?.command)).toBe(true);
	});

	// Recurrence: pnpm 12 skips the root `prepare` under `--prod` and exits 0
	// (pnpm 12.29.0 on this head: no dist/index.js), so an install that builds
	// nothing read as a pass on every other outcome.
	it("fails an install that exited 0 but never built the extension entry", () => {
		const { results } = drive("pnpm", {}, { built: false });
		const byName = Object.fromEntries(
			results.map((r: { name: string; ok: boolean }) => [r.name, r.ok]),
		);
		expect(byName).toEqual({
			...ALL_PASS,
			"extension-entry": false,
			"pi-loads": false,
		});
		expect(drive("pnpm").results.every((r: { ok: boolean }) => r.ok)).toBe(
			true,
		);
	});

	it("fails an entry list that is absent, empty or not a list of built files", () => {
		for (const entries of [undefined, [], [{ rel: "./dist/index.js" }], null]) {
			expect(
				verdict("bun", facts({ entries }))["extension-entry"],
				JSON.stringify(entries),
			).toBe(false);
		}
	});

	// Recurrence: the #6197 cells judged "no script blocked", not "pi loads
	// pi-lens", and an install audit found the gap (issue #6193 comment). The
	// cell ends in pi itself: rpc-load-check from this tree, the clone as the
	// extension, run from a committed scratch project under --work.
	it("runs pi on the clone through rpc-load-check and fails when it does not load", () => {
		const { calls, work, results } = drive("bun");
		const load = calls.find((c) => c.command === process.execPath);
		const clone = path.join(work, "pi-lens");
		expect(load?.args).toEqual([RPC_LOAD_CHECK, "/pi", "--extension", clone]);
		expect(load?.cwd).toBe(path.join(work, "rpc-project"));
		expect(fs.existsSync(path.join(work, "rpc-project", "a.ts"))).toBe(true);
		expect(
			results.find((r: { name: string }) => r.name === "pi-loads")?.ok,
		).toBe(true);
		const red = drive("bun", {
			"rpc-load-check": {
				status: 1,
				stdout: "FAIL: pi-lens registered no commands (did it load?)\n",
				stderr: "",
			},
		});
		const byName = Object.fromEntries(
			red.results.map((r: { name: string; ok: boolean }) => [r.name, r.ok]),
		);
		expect(byName).toEqual({ ...ALL_PASS, "pi-loads": false });
	});

	it("does not run pi, and fails, with no pi binary or no built entry", () => {
		for (const opts of [{ pi: "" }, { built: false }]) {
			const { calls, results } = drive("pnpm", {}, opts);
			expect(calls.some((c) => c.command === process.execPath)).toBe(false);
			expect(
				results.find((r: { name: string }) => r.name === "pi-loads")?.ok,
				JSON.stringify(opts),
			).toBe(false);
		}
	});

	it("stops at a failed checkout and runs no install", () => {
		const { calls, results } = drive("bun", {
			"git checkout": { status: 1, stderr: "bad ref" },
		});
		expect(calls.some((c) => c.args[0] === "install")).toBe(false);
		expect(results.filter((r: { ok: boolean }) => r.ok)).toEqual([]);
	});

	it("reads a blocked binary through the real file probe", () => {
		const { results } = drive("bun", {
			"ast-grep": ok("ast-grep 0.51.3\n", PLACEHOLDER_WARNING),
		});
		expect(
			results.find((r: { name: string }) => r.name === "ast-grep-binary")?.ok,
		).toBe(false);
	});

	it("exits 2 on a usage error and prints nothing else", () => {
		expect(main([])).toBe(2);
		expect(
			main(["--pm", "yarn", "--repo", "/r", "--ref", "x", "--work", "/w"]),
		).toBe(2);
		expect(main(["--pm", "bun", "--repo", "/r", "--ref"])).toBe(2);
		// --pi is required: a cell that cannot run pi cannot pass.
		expect(
			main(["--pm", "npm", "--repo", "/r", "--ref", "x", "--work", "/w"]),
		).toBe(2);
	});
});

// Recurrence: #6187 shipped because the pnpm and bun cells of `smoke` ran the
// selftest with `--allow-soft`. The git-install job must run this script for
// both managers with nothing that can turn a red or a skip green.
describe("install-smoke git-install job is strict (#6189)", () => {
	const workflow = yaml.load(
		fs.readFileSync(
			path.join(REPO_ROOT, ".github/workflows/install-smoke.yml"),
			"utf8",
		),
	) as {
		jobs: Record<
			string,
			{
				steps: Array<Record<string, unknown>>;
				strategy?: { matrix?: Record<string, unknown> };
				"continue-on-error"?: unknown;
			}
		>;
	};
	const job = workflow.jobs["git-install"];

	it("runs the smoke script for bun and pnpm with no soft allowance", () => {
		expect(job).toBeDefined();
		expect(job.strategy?.matrix?.pm).toEqual(["bun", "pnpm"]);
		expect(job["continue-on-error"]).toBeUndefined();
		const smoke = job.steps.filter((s) =>
			String(s.run ?? "").includes("scripts/git-install-smoke.mjs"),
		);
		expect(smoke).toHaveLength(1);
		expect(smoke[0].if).toBeUndefined();
		expect(smoke[0]["continue-on-error"]).toBeUndefined();
		expect(String(smoke[0].run)).toContain("--pm ${{ matrix.pm }}");
		expect(JSON.stringify(job)).not.toContain("allow-soft");
		for (const s of job.steps) expect(s["continue-on-error"]).toBeUndefined();
	});

	// Recurrence (#6197 review F3): the pin above read the step's keys, not its
	// shell and not the job's own `if`. `... || true` after the node command and
	// `if: false` on the job both survived 33 workflow-reading test files, so a
	// green cell could mean "the script never ran or its status was dropped".
	// Both are pinned as exact text: the job runs on a pull request that touches
	// an install path and on every other event, and the script step is exactly
	// the three lines below, so nothing can follow the node command.
	it("pins the job's own `if` and the script step's exact shell", () => {
		expect((job as { needs?: unknown }).needs).toBe("scope");
		expect((job as { if?: unknown }).if).toBe(
			"github.event_name != 'pull_request' || needs.scope.outputs.install != 'false'",
		);
		const smoke = job.steps.find((s) =>
			String(s.run ?? "").includes("scripts/git-install-smoke.mjs"),
		);
		expect(String(smoke?.run).trim().split("\n")).toEqual([
			"set -euxo pipefail",
			'mkdir -p "$RUNNER_TEMP/git-install"',
			'node scripts/git-install-smoke.mjs --pm ${{ matrix.pm }} --repo "$GITHUB_WORKSPACE" --ref "$(git rev-parse HEAD)" --work "$RUNNER_TEMP/git-install" --pi "$RUNNER_TEMP/pi/node_modules/.bin/pi"',
		]);
		expect(smoke?.shell).toBe("bash");
	});
});
