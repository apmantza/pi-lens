// flake-shape: none — pure verdicts plus a fake process boundary; the real reads are committed workflow and workspace files.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "../../clients/deps/js-yaml.js";
import { afterEach, describe, expect, it } from "vitest";
import { MISSING_BUILD_MESSAGE } from "../../extension-build-guard.mjs";
import {
	BLOCKED_REPORT_ARGS,
	collectFacts,
	GIT_INSTALL_ARGS,
	judge,
	main,
	PNPM_12_PIN,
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
// pnpm 10.34.10 `ignored-builds` in a root whose package.json pins npm, with
// `packageManagerStrict: false` (thin spaces around WARN, as pnpm prints it).
const PNPM10_WARN = "\u2009WARN\u2009 This project is configured to use npm\n";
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
	// Recurrence (#6209 review F8): pnpm 10 prints its packageManager warning
	// before the report, and the cell read a clean install as blocked.
	it("passes pnpm 10's clean report behind its packageManager warning", () => {
		expect(
			verdict("pnpm", facts({ report: ok(PNPM10_WARN + PNPM_CLEAN) }))[
				"blocked-scripts"
			],
		).toBe(true);
	});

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
		// Only the one pnpm 10 warning line may lead the report.
		for (const stdout of [
			PNPM10_WARN + PNPM_BLOCKED,
			"\u2009WARN\u2009 Something else\n" + PNPM_CLEAN,
			PNPM10_WARN + PNPM10_WARN + PNPM_CLEAN,
			PNPM_CLEAN + PNPM10_WARN,
		]) {
			expect(reportsNoBlockedScripts("pnpm", stdout), stdout).toBe(false);
		}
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

const PNPM12_CLEAN =
	"Automatically ignored builds during installation:\n  Cannot identify as no node_modules found\n";
const UNBUILT = [
	{ rel: "./dist/index.js", present: false },
	{ rel: "./extension-build-guard.mjs", present: true },
];
const REFUSED = {
	status: 1,
	stdout: `pi-exit: code=1 signal=null\nFAIL: pi exited during "x" (code 1, signal null)\npi stderr (tail):\nError: Failed to load extension "/w/pi-lens/extension-build-guard.mjs": Failed to load extension: ${MISSING_BUILD_MESSAGE}\nHint: Start without extensions using "pi -ne".\n`,
	stderr: "",
};

describe("git-install smoke collection (#6189)", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const d of dirs.splice(0))
			fs.rmSync(d, { recursive: true, force: true });
	});

	function drive(
		pm: "npm" | "bun" | "pnpm",
		over: Record<string, Run> = {},
		{
			relativeWork = false,
			built = true,
			pi = "/pi",
			accept = false,
			pmVersion = undefined as string | undefined,
		} = {},
	) {
		const work = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-git-smoke-"));
		dirs.push(work);
		// With `pmVersion` the manager runs from the scratch tools directory.
		const installedPm = path.join(work, "pm-tools", "node_modules", ".bin", pm);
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
							: `${command === installedPm ? pm : command} ${args[0]}`;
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
			if (
				args[0] === "install" &&
				(command === pm || command === installedPm) &&
				built
			) {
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
					pmVersion,
					acceptMissingBuild: accept,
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
	// #6209 review F13: an exported PI_LENS_INSTALL_LOG or PILENS_DATA_DIR took
	// the install record and pi's project data out of the scratch home.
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
					PI_LENS_INSTALL_LOG: path.join(home, "install.log"),
					PILENS_DATA_DIR: path.join(home, ".pilens-data"),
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

	// Recurrence (#6210): the collector skipped pi for an unbuilt entry, so the
	// cell could never see the refusal. Accept mode runs pi on the unbuilt clone.
	it("runs pi on an unbuilt clone only in accept mode", () => {
		const over = {
			"rpc-load-check": REFUSED,
			"pnpm ignored-builds": ok(PNPM12_CLEAN),
		};
		const accepted = drive("pnpm", over, { built: false, accept: true });
		expect(accepted.results.every((r: { ok: boolean }) => r.ok)).toBe(true);
		expect(accepted.calls.some((c) => c.command === process.execPath)).toBe(
			true,
		);
		const strict = drive("pnpm", over, { built: false });
		expect(strict.calls.some((c) => c.command === process.execPath)).toBe(
			false,
		);
	});

	// #6210: the release-QA row cannot rely on the host's pnpm. With
	// `pmVersion` the run installs that version with npm into the scratch work
	// directory first, then runs the install and its report from there, and a
	// failed tools install stops everything and is its own failed outcome.
	it("installs the package manager at pmVersion into the work directory and runs it from there", () => {
		const { calls, work, results } = drive(
			"pnpm",
			{ "pnpm ignored-builds": ok(PNPM12_CLEAN), "rpc-load-check": REFUSED },
			{ built: false, accept: true, pmVersion: "12.29.0" },
		);
		const tools = path.join(work, "pm-tools");
		const bin = path.join(tools, "node_modules", ".bin", "pnpm");
		expect(calls[0]).toMatchObject({
			command: "npm",
			args: [
				"install",
				"--no-audit",
				"--no-fund",
				"--prefix",
				tools,
				"pnpm@12.29.0",
			],
		});
		expect(calls[0].env?.HOME).toBe(path.join(work, "home"));
		const used = calls.filter((c) => c.command === bin).map((c) => c.args[0]);
		expect(used).toEqual(["install", "ignored-builds"]);
		expect(calls.some((c) => c.command === "pnpm")).toBe(false);
		expect(results.map((r: { name: string }) => r.name)).toEqual([
			"pm-install",
			"checkout",
			"install",
			"blocked-scripts",
			"ast-grep-binary",
			"extension-entry",
			"pi-loads",
		]);
		expect(results.every((r: { ok: boolean }) => r.ok)).toBe(true);
	});

	it("stops at a failed package-manager install and clones nothing", () => {
		const { calls, results } = drive(
			"pnpm",
			{ "npm install": { status: 1, stderr: "ENOTFOUND registry" } },
			{ accept: true, pmVersion: "12.29.0" },
		);
		expect(calls.map((c) => c.command)).toEqual(["npm"]);
		expect(
			results.find((r: { name: string }) => r.name === "pm-install"),
		).toMatchObject({ ok: false });
		expect(results.some((r: { ok: boolean }) => r.ok)).toBe(false);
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

// Recurrence (#6210): pnpm 12 skips the root `prepare` under `--prod` and exits
// 0, so a `git:` install of pi-lens reported success and pi loaded nothing.
// Git installs are not supported there; the one accepted end of such a clone is
// pi's own refusal carrying the extension entry's message.
describe("pnpm 12 missing-build acceptance (#6210)", () => {
	const unbuilt = (over: Record<string, unknown> = {}) =>
		facts({
			report: ok(PNPM12_CLEAN),
			entries: UNBUILT,
			piLoad: REFUSED,
			acceptMissingBuild: true,
			...over,
		});

	it("passes an unbuilt clone only when pi refuses it with the message", () => {
		expect(verdict("pnpm", unbuilt())).toEqual(ALL_PASS);
	});

	it("fails an unbuilt clone that pi loads as nothing or refuses for another reason", () => {
		const cases: Record<string, Run> = {
			"pi exits 0 and loads nothing": ok("PASS: pi-lens loaded"),
			"pi exits 0 with the message in its output": {
				...REFUSED,
				status: 0,
			},
			"pi fails for another reason": {
				status: 1,
				stdout: "FAIL: pi-lens registered no commands (did it load?)\n",
			},
			"the message without pi's load-error line": {
				status: 1,
				stdout: `${MISSING_BUILD_MESSAGE}\n`,
			},
			"the message reworded": {
				status: 1,
				stdout: `Failed to load extension: ${MISSING_BUILD_MESSAGE.replace("npm", "pnpm")}\n`,
			},
			"pi did not start": { status: null, error: new Error("spawn ENOENT") },
			// #6251 V1: this script's status is 1 for each of these, so only the
			// `pi-exit:` line it prints tells them from pi's exit-1 refusal.
			"the message after a pi exit 0": {
				...REFUSED,
				stdout: REFUSED.stdout.replace(
					"code=1 signal=null",
					"code=0 signal=null",
				),
			},
			"the message from a pi still running at the timeout": {
				...REFUSED,
				stdout: REFUSED.stdout.replace("code=1 signal=null", "running"),
			},
			"the message from a pi killed by a signal": {
				...REFUSED,
				stdout: REFUSED.stdout.replace(
					"code=1 signal=null",
					"code=null signal=SIGKILL",
				),
			},
			"the message with no pi-exit line": {
				...REFUSED,
				stdout: REFUSED.stdout.replace(/^pi-exit: .*\n/, ""),
			},
		};
		for (const [name, piLoad] of Object.entries(cases)) {
			expect(verdict("pnpm", unbuilt({ piLoad }))["pi-loads"], name).toBe(
				false,
			);
		}
	});

	it("accepts the unbuilt entry only for the cell that asks, and loosens nothing else", () => {
		// The strict cells keep failing an unbuilt clone.
		const strict = unbuilt({ acceptMissingBuild: undefined });
		expect(verdict("pnpm", strict)["extension-entry"]).toBe(false);
		// A built clone is judged as before, accept or not.
		const built = facts({
			report: ok(PNPM12_CLEAN),
			acceptMissingBuild: true,
		});
		expect(verdict("pnpm", built)).toEqual(ALL_PASS);
		expect(
			verdict(
				"pnpm",
				facts({
					acceptMissingBuild: true,
					piLoad: REFUSED,
					report: ok(PNPM12_CLEAN),
				}),
			)["pi-loads"],
		).toBe(false);
		// The other outcomes still bite in accept mode.
		expect(
			verdict("pnpm", unbuilt({ install: { status: 1, stderr: "x" } })).install,
		).toBe(false);
		expect(
			verdict("pnpm", unbuilt({ report: ok(PNPM_BLOCKED) }))["blocked-scripts"],
		).toBe(false);
	});

	it("reads pnpm 12's report for an install that blocked nothing, in that one form", () => {
		expect(reportsNoBlockedScripts("pnpm", PNPM12_CLEAN)).toBe(true);
		// Not pnpm's form for Bun, and not with anything added or reworded.
		expect(reportsNoBlockedScripts("bun", PNPM12_CLEAN)).toBe(false);
		expect(
			reportsNoBlockedScripts("pnpm", `${PNPM12_CLEAN}  @ast-grep/cli\n`),
		).toBe(false);
		expect(
			reportsNoBlockedScripts(
				"pnpm",
				PNPM12_CLEAN.replace("Cannot identify", "Cannot find"),
			),
		).toBe(false);
	});

	it("exits 2 on an unknown --missing-build value", () => {
		const base = ["--pm", "pnpm", "--repo", "/r", "--ref", "x", "--work", "/w"];
		expect(main([...base, "--pi", "/pi", "--missing-build", "ignore"])).toBe(2);
	});
});

// Recurrence (#6210): the pnpm 12 cell is a job of its own, so the strict
// matrix stays pinned. Dropping `--missing-build accept` would turn the cell
// into a second strict one that no pnpm 12 install can pass; dropping the job
// would leave pnpm 12 unmeasured, the state #6210 was filed in.
describe("install-cells git-install-pnpm12 job (#6210)", () => {
	type Step = Record<string, unknown>;
	const wf = yaml.load(
		fs.readFileSync(
			path.join(REPO_ROOT, ".github/workflows/install-cells.yml"),
			"utf8",
		),
	) as {
		jobs: Record<
			string,
			{ steps: Step[]; strategy?: unknown; "continue-on-error"?: unknown }
		>;
	};
	const job = wf.jobs["git-install-pnpm12"];

	it("runs the smoke script with --missing-build accept, with no soft allowance", () => {
		expect(job).toBeDefined();
		expect(job.strategy).toBeUndefined();
		expect(job["continue-on-error"]).toBeUndefined();
		const smoke = job.steps.filter((s) =>
			String(s.run ?? "").includes("scripts/git-install-smoke.mjs"),
		);
		expect(smoke).toHaveLength(1);
		expect(smoke[0].if).toBeUndefined();
		expect(smoke[0]["continue-on-error"]).toBeUndefined();
		expect(
			String(smoke[0].run)
				.trim()
				.split("\n")
				.filter((l) => !l.trim().startsWith("#")),
		).toEqual([
			"set -euxo pipefail",
			'mkdir -p "$RUNNER_TEMP/git-install"',
			'node scripts/git-install-smoke.mjs --pm pnpm --missing-build accept --repo "$GITHUB_WORKSPACE" --ref "$(git rev-parse HEAD)" --work "$RUNNER_TEMP/git-install" --pi "$RUNNER_TEMP/tools/node_modules/.bin/pi"',
		]);
		expect(JSON.stringify(job)).not.toContain("allow-soft");
		for (const s of job.steps) expect(s["continue-on-error"]).toBeUndefined();
	});

	it("installs the pnpm the script pins", () => {
		const setup = job.steps.find((s) =>
			String(s.uses ?? "").startsWith("pnpm/action-setup@"),
		);
		expect(setup).toBeDefined();
		expect((setup?.with as Record<string, unknown> | undefined)?.version).toBe(
			PNPM_12_PIN,
		);
		expect(PNPM_12_PIN).toMatch(/^12\.\d+\.\d+$/);
	});
});

// Recurrence: #6187 shipped because the pnpm and bun cells of `smoke` ran the
// selftest with `--allow-soft`. The git-install job must run this script for
// every manager with nothing that can turn a red or a skip green.
describe("install-cells git-install job is strict (#6189, #6193)", () => {
	type Job = {
		steps: Array<Record<string, unknown>>;
		strategy?: { matrix?: Record<string, unknown> };
		"continue-on-error"?: unknown;
	};
	const load = (file: string) =>
		yaml.load(
			fs.readFileSync(path.join(REPO_ROOT, ".github/workflows", file), "utf8"),
		) as { on?: Record<string, unknown>; jobs: Record<string, Job> };
	const job = load("install-cells.yml").jobs["git-install"];

	it("runs the smoke script for npm, bun and pnpm with no soft allowance", () => {
		expect(job).toBeDefined();
		expect(job.strategy?.matrix?.pm).toEqual(["npm", "bun", "pnpm"]);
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
	// shell. `... || true` after the node command survived 33 workflow-reading
	// test files, so a green cell could mean "the script's status was dropped".
	// The script step is exactly the lines below, so nothing can follow the
	// node command.
	it("pins the script step's exact shell", () => {
		const smoke = job.steps.find((s) =>
			String(s.run ?? "").includes("scripts/git-install-smoke.mjs"),
		);
		expect(
			String(smoke?.run)
				.trim()
				.split("\n")
				.filter((l) => !l.trim().startsWith("#")),
		).toEqual([
			"set -euxo pipefail",
			'mkdir -p "$RUNNER_TEMP/git-install"',
			'PATH="$RUNNER_TEMP/tools/node_modules/.bin:$PATH" node scripts/git-install-smoke.mjs --pm ${{ matrix.pm }} --repo "$GITHUB_WORKSPACE" --ref "$(git rev-parse HEAD)" --work "$RUNNER_TEMP/git-install" --pi "$RUNNER_TEMP/tools/node_modules/.bin/pi"',
		]);
		expect(smoke?.shell).toBe("bash");
	});

	// Recurrence (#6209 review F2): the cells checked out `github.ref`, which
	// on a master push names the branch, not the release commit. Every cell
	// checks out the commit its caller names.
	it("checks out the caller's ref in every cell", () => {
		const wf = load("install-cells.yml");
		expect(Object.keys(wf.on ?? {})).toEqual(["workflow_call"]);
		for (const [id, j] of Object.entries(wf.jobs)) {
			const checkout = j.steps.find((s) =>
				String(s.uses ?? "").startsWith("actions/checkout@"),
			);
			expect(
				(checkout?.with as Record<string, unknown> | undefined)?.ref,
				id,
			).toBe("${{ inputs.ref }}");
		}
	});

	// Recurrence (#6197 review F3): `if: false` on the job survived every
	// workflow-reading test. install-smoke's caller runs the cells on a pull
	// request that touches an install path and on every other event.
	it("pins install-smoke's call: its own `if` and the commit it passes", () => {
		const caller = load("install-smoke.yml").jobs["install-cells"] as Record<
			string,
			unknown
		>;
		expect(caller.uses).toBe("./.github/workflows/install-cells.yml");
		expect(caller.needs).toBe("scope");
		expect(caller.if).toBe(
			"github.event_name != 'pull_request' || needs.scope.outputs.install != 'false'",
		);
		expect(caller.with).toEqual({ ref: "${{ github.sha }}" });
	});
});

// Recurrence (#6209 review F5): pnpm 10 refuses a root whose package.json pins
// npm unless `packageManagerStrict` is false, and pnpm 11 and 12 unless
// `pmOnFail` is ignore (#6194). No CI cell runs pnpm 10, so deleting its key
// passed every test.
describe("pnpm-workspace.yaml lets pnpm install a root that pins npm (#6194)", () => {
	it("sets both pnpm keys", () => {
		const ws = yaml.load(
			fs.readFileSync(path.join(REPO_ROOT, "pnpm-workspace.yaml"), "utf8"),
		) as Record<string, unknown>;
		expect(ws.pmOnFail).toBe("ignore");
		expect(ws.packageManagerStrict).toBe(false);
	});
});
