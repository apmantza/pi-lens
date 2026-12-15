// flake-shape: none — pure verdicts plus a fake process boundary; the one real read is the committed workflow file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "../../clients/deps/js-yaml.js";
import { afterEach, describe, expect, it } from "vitest";
import {
	BLOCKED_REPORT_ARGS,
	BUN_PREPARE_CAUSE,
	collectFacts,
	GIT_INSTALL_ARGS,
	isAdmittedPrepareFailure,
	judge,
	main,
	PM_ENV,
	reportsNoBlockedScripts,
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
		...over,
	};
}

const verdict = (pm: "bun" | "pnpm", f: unknown) =>
	Object.fromEntries(
		judge(pm, f).map((r: { name: string; ok: boolean }) => [r.name, r.ok]),
	);
const detail = (pm: "bun" | "pnpm", f: unknown, name: string) =>
	judge(pm, f).find((r: { name: string }) => r.name === name)?.detail ?? "";

const ALL_PASS = {
	checkout: true,
	install: true,
	"blocked-scripts": true,
	"ast-grep-binary": true,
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

	it("fails an install error, and admits only Bun's own prepare failure", () => {
		const exit = (status: number | null, stderr: string) =>
			facts({ install: { status, stdout: "", stderr } });
		expect(verdict("bun", exit(0, ""))["install"]).toBe(true);
		expect(verdict("bun", exit(1, BUN_PREPARE_LOG))["install"]).toBe(true);
		expect(detail("bun", exit(1, BUN_PREPARE_LOG), "install")).toContain(
			"#6193",
		);
		// the same log under pnpm, an extra error line, and an exit with no error line
		expect(verdict("pnpm", exit(1, BUN_PREPARE_LOG))["install"]).toBe(false);
		expect(
			verdict(
				"bun",
				exit(
					1,
					`${BUN_PREPARE_LOG}error: GET https://registry.npmjs.org/x - 503\n`,
				),
			)["install"],
		).toBe(false);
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
		expect(isAdmittedPrepareFailure("bun", 1, "")).toBe(false);
	});

	// Recurrence (#6197 review F2): the admission read only lines starting with
	// `error` and took any non-zero status, so exit 2, exit 137, a SIGKILL, a
	// `panic:`, a segfault, a Bun crash, `Failed to install` and an
	// ANSI-coloured error line beside the two #6193 lines all read as the admitted
	// residual. The admitted form is exit 1, the cause line, and an error section
	// of exactly the two #6193 lines; everything else is refused. Each row is
	// refused alone, so removing any one guard leaves its row green.
	describe("the Bun prepare admission is exact (#6193)", () => {
		const L1 = 'error: script "build:dist" exited with code 1';
		const L2 = 'error: prepare script from "pi-lens" exited with 1';
		const CAUSE =
			"[build-dist-tsc] npm_execpath is not npm (/x/bun.exe) - this step uses npm's `exec --package` syntax.";
		const log = (...lines: string[]) => `${lines.join("\n")}\n`;
		const installOk = (status: number | null, text: string) =>
			verdict("bun", facts({ install: { status, stdout: "", stderr: text } }))[
				"install"
			];

		it("admits exit 1 with the cause and exactly the two lines, coloured or not", () => {
			expect(installOk(1, log("bun install v1.4.5", CAUSE, L1, L2))).toBe(true);
			// Bun colours the `error` word when it owns a TTY; the text is the same.
			expect(
				installOk(
					1,
					log(
						CAUSE,
						`\u001b[31merror\u001b[0m: ${L1.slice(7)}`,
						`\u001b[31merror\u001b[0m: ${L2.slice(7)}`,
					),
				),
			).toBe(true);
		});

		it.each([
			["exit 2", 2, log(CAUSE, L1, L2)],
			["exit 137", 137, log(CAUSE, L1, L2)],
			["killed by a signal", null, log(CAUSE, L1, L2)],
			["only the first #6193 line", 1, log(CAUSE, L1)],
			["only the second #6193 line", 1, log(CAUSE, L2)],
			["no error line at all", 1, log(CAUSE)],
			["no cause line", 1, log(L1, L2)],
			["a reworded cause line", 1, log("[build-dist-tsc] something", L1, L2)],
			["a third error line", 1, log(CAUSE, L1, L2, "error: boom")],
			["a different second error line", 1, log(CAUSE, L1, "error: boom")],
			["the two lines in the other order", 1, log(CAUSE, L2, L1)],
			["a capitalised error line", 1, log(CAUSE, L1, L2, "Error: boom")],
			[
				"an ANSI-coloured third error line",
				1,
				log(CAUSE, L1, L2, "\u001b[31merror\u001b[0m: boom"),
			],
			["a panic", 1, log(CAUSE, L1, L2, "panic: reached unreachable code")],
			["a segfault", 1, log(CAUSE, L1, L2, "Segmentation fault (core dumped)")],
			[
				"a Bun crash",
				1,
				log(CAUSE, L1, L2, "bun has crashed. This indicates a bug in bun"),
			],
			[
				"a failed package install",
				1,
				log(CAUSE, L1, L2, "Failed to install @ast-grep/cli: ENOSPC"),
			],
		])("refuses %s", (_label, status, text) => {
			expect(installOk(status, text)).toBe(false);
		});

		// Recurrence: a cause line this script only quotes. The admitted text
		// must stay the text scripts/build-dist-tsc.mjs prints.
		it("keeps the cause line the build script prints", () => {
			expect(
				fs.readFileSync(
					path.join(REPO_ROOT, "scripts/build-dist-tsc.mjs"),
					"utf8",
				),
			).toContain(BUN_PREPARE_CAUSE);
		});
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

	function drive(pm: "bun" | "pnpm", over: Record<string, Run> = {}) {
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
				command === "git"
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
					JSON.stringify({ dependencies: { "@ast-grep/cli": "0.51.3" } }),
				);
				fs.writeFileSync(
					path.join(dir, "node_modules", ".bin", "ast-grep"),
					"",
				);
				return ok();
			}
			if (key === "ast-grep") return ok("ast-grep 0.51.3\n");
			if (key === `${pm} ${BLOCKED_REPORT_ARGS[pm][0]}`)
				return ok(pm === "bun" ? BUN_CLEAN : PNPM_CLEAN);
			return ok();
		};
		return {
			calls,
			work,
			results: judge(
				pm,
				collectFacts({ pm, repo: "/r", ref: "abc123", work, run }),
			),
		};
	}

	it("clones, checks out the ref, then installs with pi's arguments in the clone", () => {
		for (const pm of ["bun", "pnpm"] as const) {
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
			expect(install?.env).toMatchObject(PM_ENV[pm]);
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
		for (const pm of ["bun", "pnpm"] as const) {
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
			'node scripts/git-install-smoke.mjs --pm ${{ matrix.pm }} --repo "$GITHUB_WORKSPACE" --ref "$(git rev-parse HEAD)" --work "$RUNNER_TEMP/git-install"',
		]);
		expect(smoke?.shell).toBe("bash");
	});
});
