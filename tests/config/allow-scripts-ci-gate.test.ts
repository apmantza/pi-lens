// lane: windows-vitest (#5182): npm install policy has diverged on Windows.
// Pins the CI half of the lifecycle-script policy (#1185): the pinned-npm
// `--strict-allow-scripts` installs, the `check:allow-scripts` step, and the
// release-blocking `npm-strict` packed-tarball job in install-cells.yml.
// The checker itself is tests/scripts/check-allow-scripts.test.ts.
//
// Shell is scanned comment-blanked (a full-line `#` comment is dropped), so a
// comment that quotes `--strict-allow-scripts` or `--allow-soft` can neither
// satisfy a requirement nor trip a prohibition.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { hostPackageDir } from "../support/pi-session.js";
import yaml from "../../clients/deps/js-yaml.js";
import {
	classifyChangedFiles,
	INSTALL_PATHS,
	POSIX_PROCESS_PATHS,
	PR_FILES_API_CAP,
} from "../../scripts/ci-changed-files.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

type Step = {
	name?: string;
	if?: string;
	run?: string;
	uses?: string;
	with?: Record<string, string>;
};
type Job = {
	if?: unknown;
	env?: Record<string, string>;
	"continue-on-error"?: unknown;
	steps?: Step[];
};
type Workflow = { jobs?: Record<string, Job> };

function load(file: string): Workflow {
	return yaml.load(
		readFileSync(resolve(REPO_ROOT, ".github/workflows", file), "utf8"),
	) as Workflow;
}

function code(run: string | undefined): string {
	return (run ?? "")
		.split("\n")
		.filter((line) => !line.trim().startsWith("#"))
		.join("\n");
}

function steps(workflow: Workflow, job: string): Step[] {
	const found = workflow.jobs?.[job]?.steps;
	if (!found) throw new Error(`no job ${job}`);
	return found;
}

function step(workflow: Workflow, job: string, nameFragment: string): Step {
	const found = steps(workflow, job).find((s) =>
		s.name?.includes(nameFragment),
	);
	if (!found) throw new Error(`${job}: no step named like "${nameFragment}"`);
	return found;
}

/** Every pinned-npm invocation that installs a dependency tree. */
const PINNED_INSTALL = /npx -y "npm@\$\{npm_pin\}" (?:ci|install)\b[^\n]*/g;

function pinnedInstalls(workflow: Workflow, job: string): string[] {
	return steps(workflow, job).flatMap(
		(s) => code(s.run).match(PINNED_INSTALL) ?? [],
	);
}

describe("strict lifecycle-script policy in CI installs (#1185)", () => {
	// Recurrence: #4064/#4028. A warm npm/npx cache let a nested exec skip the
	// install whose lifecycle script the strict policy was meant to inspect.
	//
	// #5112: the job left the pull_request trigger (1,410 runner minutes, 0 real
	// catches in 30 days, #3995 slice A). #5002: it moved to its own workflow
	// file, strict-install.yml, with no pull_request trigger, so a pull request
	// shows no skipped row for it. It runs on a master push and a manual
	// dispatch, so the cold cache install still runs on every
	// commit that reaches master (after the merge; no nightly schedule exists
	// for it). A PR that changes the manifests keeps a strict install through
	// `npm-strict`, pinned by the next test; this one reds if that substitute
	// ever drops out.
	it("strict-install.yml has a cold-cache strict-install fast-fail on a master push and a dispatch", () => {
		const workflow = load("strict-install.yml");
		const job = workflow.jobs?.["strict-install-cold-cache"];
		expect(job, "strict-install-cold-cache").toBeDefined();
		expect(job?.if).toBe("github.event_name != 'schedule'");
		expect(job?.["continue-on-error"]).toBeUndefined();
		// Recurrence (2026-10-07, #4067 r2): `${{ runner.temp }}` in job-level
		// `env:` made GitHub reject the whole ci.yml, so no pull_request run
		// started. The runner context exists only inside steps.
		for (const [id, j] of Object.entries(workflow.jobs ?? {}))
			expect(
				JSON.stringify((j as { env?: unknown }).env ?? {}),
				`${id} job env`,
			).not.toMatch(/\$\{\{\s*runner\./);
		const prep = steps(workflow, "strict-install-cold-cache").find((s) =>
			s.name?.includes("empty job-local npm cache"),
		);
		expect(String(prep?.run)).toMatch(/\$RUNNER_TEMP\/pi-lens-empty-npm-cache/);
		expect(String(prep?.run)).toMatch(
			/npm_config_cache=\$cache" >> "\$GITHUB_ENV"/,
		);
		const checkout = steps(workflow, "strict-install-cold-cache").find((s) =>
			s.uses?.startsWith("actions/checkout@"),
		);
		// No pull request reaches this job, so the pull-request merge ref and its
		// head sha are gone from the checkout: the event's own commit.
		expect(checkout?.with?.ref).toBe("${{ github.sha }}");
		const install = steps(workflow, "strict-install-cold-cache").find((s) =>
			s.name?.includes("cold cache"),
		);
		expect(code(install?.run)).toMatch(
			/npx -y "npm@\$\{npm_pin\}" install --strict-allow-scripts\b/,
		);
		for (const s of steps(workflow, "strict-install-cold-cache")) {
			expect(s.with?.cache, s.name).toBeUndefined();
		}
	});

	// Recurrence (#5112): the strict install left ci.yml's pull_request trigger,
	// so a PR that adds a dependency with an unreviewed lifecycle script is
	// refused only by `npm-strict`. That job is the substitute, and it is
	// reachable on a pull request only through install-smoke.yml's `paths` and
	// its call of install-cells.yml, which runs when the diff touches
	// INSTALL_PATHS (both manifests are in it, #6193).
	it("a pull request that changes the manifests still reaches npm-strict (#5112)", () => {
		const on = (
			yaml.load(
				readFileSync(
					resolve(REPO_ROOT, ".github/workflows/install-smoke.yml"),
					"utf8",
				),
			) as { on: { pull_request: { paths: string[] } } }
		).on;
		expect(on.pull_request.paths).toEqual(
			expect.arrayContaining(["package.json", "package-lock.json"]),
		);
		const caller = load("install-smoke.yml").jobs?.["install-cells"] as
			| (Job & { uses?: string })
			| undefined;
		expect(caller?.uses).toBe("./.github/workflows/install-cells.yml");
		expect(caller?.if).toBe(
			"github.event_name != 'pull_request' || needs.scope.outputs.install != 'false'",
		);
		expect(INSTALL_PATHS).toEqual(
			expect.arrayContaining(["package.json", "package-lock.json"]),
		);
		expect(load("install-cells.yml").jobs?.["npm-strict"]?.if).toBeUndefined();
	});

	it.each(["actionlint-markdownlint", "oxfmt", "knip"])(
		"installs %s in CI without running dependency scripts",
		(job) => {
			const install = step(load("ci.yml"), job, "Install ");
			expect(code(install.run)).toMatch(/^npm install .*--ignore-scripts\b/m);
		},
	);

	// Recurrence (#6440): the macOS-only POSIX proof step once carried its own
	// fallback install copied from the repo's `npm install` step, flagged by
	// SonarCloud githubactions:S6505 / S8543. It was unreachable: every path in
	// POSIX_PROCESS_PATHS is also in HOT_PATH_PATHS, so `posix=true` implies
	// `hotpath=true`, and the Install dependencies clause installs for a macOS
	// hotpath leg whenever the install verdict alone would skip it. The proof
	// needs no install or grammar fetch of its own; this pins both the
	// implication and the absence of the dead fallback.
	it("ci.yml's macOS POSIX process proof has no fallback install because the install condition covers posix legs", () => {
		const workflow = load("ci.yml");
		for (const file of POSIX_PROCESS_PATHS) {
			const verdict = classifyChangedFiles([file]);
			expect(verdict.posix, file).toBe(true);
			expect(verdict.hotpath, file).toBe(true);
		}
		for (const paths of [
			[],
			Array.from({ length: PR_FILES_API_CAP }, (_, i) => `docs/f${i}.md`),
		]) {
			const verdict = classifyChangedFiles(paths);
			expect(verdict.posix).toBe(true);
			expect(verdict.hotpath).toBe(true);
		}
		const install = step(workflow, "install-test", "Install dependencies");
		expect(install.if).toBe(
			"steps.scope.outputs.install != 'false' || (matrix.os == 'macos-latest' && steps.scope.outputs.hotpath == 'true')",
		);
		const proof = step(
			workflow,
			"install-test",
			"POSIX process snapshot proof",
		);
		expect(proof.if).toBe(
			"matrix.os == 'macos-latest' && steps.scope.outputs.posix == 'true'",
		);
		const names = steps(workflow, "install-test").map((s) => s.name);
		const installIndex = names.findIndex((n) =>
			n?.includes("Install dependencies"),
		);
		const proofIndex = names.findIndex((n) =>
			n?.includes("POSIX process snapshot proof"),
		);
		expect(installIndex).toBeGreaterThanOrEqual(0);
		expect(proofIndex).toBeGreaterThan(installIndex);
		const body = code(proof.run);
		expect(body).not.toMatch(/\bnpm (?:ci|install)\b/);
		expect(body).not.toContain("download-grammars.js");
		expect(body).toContain("npm run build");
		expect(body).toContain("queryProcessTable(");
		expect(body).toContain("tests/scripts/process-scan.test.ts");
		expect(body).toContain("tests/clients/instance-reaper-posix-ps.test.ts");
		expect(body).toContain("tests/clients/process-snapshot-owner-tags.test.ts");
	});

	// Recurrence: #1176. The tree installed with the runner's bundled npm, which
	// does not enforce allowScripts, so an undecided script was never refused.
	it("ci.yml installs the lint job's dependency tree through the pinned npm, strictly", () => {
		const install = step(
			load("ci.yml"),
			"lint-and-typecheck",
			"Install dependencies",
		);
		expect(code(install.run)).toMatch(
			/npx -y "npm@\$\{npm_pin\}" install --strict-allow-scripts\b/,
		);
	});

	it("ci.yml runs the policy check after the install, so the report can name the phase", () => {
		const names = steps(load("ci.yml"), "lint-and-typecheck").map(
			(s) => s.name,
		);
		const install = names.findIndex((n) =>
			n?.startsWith("Install dependencies"),
		);
		const policy = steps(load("ci.yml"), "lint-and-typecheck").findIndex(
			(s) => code(s.run).trim() === "npm run check:allow-scripts",
		);
		expect(install).toBeGreaterThanOrEqual(0);
		expect(policy).toBeGreaterThan(install);
	});

	// Recurrence: the from-source `--omit=dev` installs (the git: path) are the
	// production tree; a script landing there must be a reviewed one. The
	// clean-clone install now runs pi's own npm arguments through
	// scripts/git-install-smoke.mjs (#6193), so the workspace install is the one
	// pinned-npm install left here.
	it("ci.yml prod-install-build: every pinned-npm install is --strict-allow-scripts", () => {
		const installs = pinnedInstalls(
			load("ci.yml"),
			"prod-install-build",
		).filter((l) => / install\b/.test(l));
		expect(installs).toHaveLength(1);
		for (const line of installs) {
			expect(line, line).toContain("--strict-allow-scripts");
		}
	});
});

describe("npm-strict packed-tarball job (#1185)", () => {
	const workflow = load("install-cells.yml");
	// Lazy, so a missing job reds each test legibly instead of aborting collection.
	const job = () => workflow.jobs?.["npm-strict"];
	const all = () =>
		steps(workflow, "npm-strict")
			.map((s) => code(s.run))
			.join("\n");

	// Recurrence: #3043's shape. A job gated off pull_request or allowed to fail
	// is not a release-blocking gate.
	it("is neither event-gated nor allowed to fail", () => {
		expect(job()?.if).toBeUndefined();
		expect(job()?.["continue-on-error"]).toBeUndefined();
		for (const s of steps(workflow, "npm-strict")) {
			expect(
				(s as { "continue-on-error"?: unknown })["continue-on-error"],
				s.name,
			).toBeUndefined();
		}
	});

	// Recurrence: the smoke npm cell installs under the runner npm with
	// `--allow-soft`, which is what let a missing required asset pass as a WARN.
	it("allows no soft path: no --allow-soft, --ignore-scripts or blanket script approval", () => {
		expect(all()).not.toMatch(/--allow-soft\b/);
		expect(all()).not.toMatch(/--ignore-scripts\b/);
		expect(all()).not.toMatch(/--dangerously-allow-all-scripts\b/);
		expect(all()).not.toMatch(/\|\|\s*(true|echo)/);
	});

	it("builds, packs and installs only through the pinned npm under strict policy", () => {
		const installs = pinnedInstalls(workflow, "npm-strict");
		// ci + pack-less: ci, the unapproved-root install, the approved-root install.
		expect(installs.filter((l) => / (ci|install)\b/.test(l))).toHaveLength(3);
		for (const line of installs.filter((l) => / (ci|install)\b/.test(l))) {
			expect(line, line).toContain("--strict-allow-scripts");
		}
		expect(all()).not.toMatch(/(^|[\s;(])npm (ci|install|pack)\b/m);
	});

	// Recurrence: a fixture that stops modelling pi's installer proves nothing
	// about `pi install npm:pi-lens`. The args mirror
	// PackageManager#getNpmInstallArgs / #ensureNpmProject in pi-coding-agent.
	it("models pi's generated install root and install arguments", () => {
		expect(all()).toContain('{"name":"pi-extensions","private":true}');
		const tarballInstalls = all()
			.split("\n")
			.filter((line) => /npm@.* install "\$TARBALL"/.test(line));
		expect(tarballInstalls).toHaveLength(2);
		for (const line of tarballInstalls) {
			expect(line, line).toContain('--prefix "$ROOT" --legacy-peer-deps');
		}
	});

	// Recurrence (#1185 review): scripts/lib/web-tree-sitter-dir.mjs became
	// load-bearing for the selftest this job runs; a PR touching only it ran no
	// npm-strict. Every path the job's selftest imports must be in the filter.
	it("runs on a change to the selftest's own helper modules", () => {
		// install-smoke.yml's triggers start the call of install-cells.yml.
		const on = (
			load("install-smoke.yml") as unknown as {
				on: Record<string, { paths?: string[] }>;
			}
		).on;
		for (const event of ["push", "pull_request"]) {
			expect(on[event]?.paths, event).toEqual(
				expect.arrayContaining([
					"scripts/install-selftest.mjs",
					"scripts/lib/web-tree-sitter-dir.mjs",
				]),
			);
		}
	});

	it("pins that pi's installer still shapes the root and args this way", () => {
		const pi = readFileSync(
			resolve(hostPackageDir(), "dist/core/package-manager.js"),
			"utf8",
		);
		expect(pi).toMatch(/name: "pi-extensions", private: true/);
		expect(pi).toMatch(
			/\["install", \.\.\.specs, "--prefix", installRoot, "--legacy-peer-deps", "--no-audit", "--no-fund"\]/,
		);
		expect(pi).not.toMatch(/allowScripts|allow-scripts/);
	});

	// Recurrence: the upstream gap. If this step were dropped nothing would
	// record that an unmodified pi root refuses @ast-grep/cli under strict npm.
	it("asserts a strict install into the unmodified root fails closed on @ast-grep/cli", () => {
		const failing = code(step(workflow, "npm-strict", "fails closed").run);
		// The grep commands themselves, not the error text that quotes them.
		expect(failing).toContain('grep -q "ESTRICTALLOWSCRIPTS" <<<"$OUT"');
		expect(failing).toContain('grep -q "@ast-grep/cli@" <<<"$OUT"');
		expect(failing).toMatch(/test "\$STATUS" -ne 0/);
		// Recurrence (#1185 review F3): `shell: bash` runs with -e, so a bare
		// `OUT="$(npm ...)"` dies on the expected failure before the greps run.
		// The capture must be `|| STATUS=$?` after an explicit `STATUS=0`.
		expect(failing).toMatch(/^STATUS=0$/m);
		expect(failing).toMatch(/OUT="\$\(.*\)" \|\| STATUS=\$\?$/m);
	});

	it("materializes the shipped approvals in the consumer root for the passing install", () => {
		const passing = code(
			step(workflow, "npm-strict", "declared approvals").run,
		);
		expect(passing).toContain("package/package.json");
		expect(passing).toContain("...shipped.allowScripts");
	});

	it("runs the selftest without soft allowances and runs the ast-grep executable", () => {
		const selftest = code(step(workflow, "npm-strict", "Selftest").run);
		expect(selftest).toContain("scripts/install-selftest.mjs");
		const exec = code(step(workflow, "npm-strict", "ast-grep executable").run);
		expect(exec).toContain('ast-grep" --version)" = "ast-grep ${pinned}"');
	});
});
