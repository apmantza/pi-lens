#!/usr/bin/env node
/**
 * Git-install smoke (#6189): install the checked-out head the way pi installs a
 * `git:` source, under Bun or pnpm, and require that the approved lifecycle
 * scripts ran.
 *
 * WHY THIS EXISTS
 * `pi install git:github.com/apmantza/pi-lens` clones the repo and runs the
 * package manager inside the clone, so the pi-lens checkout is the install
 * ROOT. npm reads the root's `allowScripts`; Bun reads only its
 * `trustedDependencies` and pnpm 11 and 12 only `pnpm-workspace.yaml`
 * `allowBuilds`. The `smoke` job installs the packed tarball into a scratch
 * project, where none of those lists applies, and runs the selftest with
 * `--allow-soft`, so a blocked `@ast-grep/cli` postinstall read as a warning
 * and #6187 shipped. Nothing here is soft.
 *
 * WHAT IT DOES
 * Clones `--repo` into `--work`, checks out `--ref`, runs pi's own install
 * arguments for the package manager (`getGitDependencyInstallArgs` in
 * `@earendil-works/pi-coding-agent` 1.10.0, `dist/core/package-manager.js`),
 * then judges four outcomes. Every outcome must read PASS; an outcome that was
 * not reached, or whose evidence is not in a known-good form, reads FAIL:
 *
 *   checkout         the clone and the checkout both exited 0
 *   install          the install exited 0 (one admitted residual, below)
 *   blocked-scripts  the package manager's own report lists no blocked script
 *                    (`bun pm untrusted`, `pnpm ignored-builds`), in its exact
 *                    known-good form
 *   ast-grep-binary  `node_modules/.bin/ast-grep --version` exits 0, prints
 *                    exactly `ast-grep <pinned version>` and nothing on stderr
 *                    (the placeholder a blocked postinstall leaves prints a
 *                    `postinstall script did not run` warning there)
 *
 * USAGE
 *   node scripts/git-install-smoke.mjs --pm bun|pnpm --repo <dir> --ref <sha> --work <empty dir>
 * Exit 0 = every outcome passed; 1 = at least one failed; 2 = usage error.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { isMainModule } from "./lib/is-main-module.mjs";
import { scratchHomeEnv } from "./lib/scratch-home-env.mjs";
import { stripAnsi } from "./lib/vitest-summary.mjs";

/** pi's install arguments for a git: source (pi 1.10.0 `getGitDependencyInstallArgs`). */
export const GIT_INSTALL_ARGS = {
	bun: ["install", "--omit=dev", "--omit=peer"],
	pnpm: [
		"install",
		"--prod",
		"--config.auto-install-peers=false",
		"--config.strict-peer-dependencies=false",
		"--config.strict-dep-builds=false",
	],
};

/**
 * pnpm 10 and later refuse a package whose `packageManager` names another
 * manager ("This project is configured to use npm"), and pi passes nothing to
 * relax that, so a pnpm git install of pi-lens fails before any script is
 * considered. That is its own defect (#6194); the cell lifts it so it can judge
 * the scripts, and says so in its output.
 */
export const PM_ENV = {
	bun: {},
	pnpm: { pnpm_config_pm_on_fail: "ignore" },
};

/** The package manager's own report of the scripts it blocked. */
export const BLOCKED_REPORT_ARGS = {
	bun: ["pm", "untrusted"],
	pnpm: ["ignored-builds"],
};

/**
 * Bun runs the root `prepare` of a git install with `npm_execpath` set to bun,
 * which `scripts/build-dist-tsc.mjs` refuses, so `bun install` exits 1 after
 * every dependency script has run (#6193). This is the only non-zero install
 * admitted, and the admission removes with #6193: Bun, exit status 1, the
 * cause line below, and an error section of exactly these two lines.
 */
export const BUN_PREPARE_RESIDUAL = [
	'error: script "build:dist" exited with code 1',
	'error: prepare script from "pi-lens" exited with 1',
];

/** The line `scripts/build-dist-tsc.mjs` prints before it exits 1 under Bun. */
export const BUN_PREPARE_CAUSE = "[build-dist-tsc] npm_execpath is not npm";

/** Bun's own words for a crash or a failed package install (no `error` prefix). */
const BUN_TROUBLE = /panic|segmentation fault|has crashed|failed to install/i;

const outcome = (name, ok, detail) => ({ name, ok, detail });
const excerpt = (text) => {
	const flat = String(text ?? "")
		.trim()
		.replace(/\s+/g, " ");
	return flat.length > 300 ? `${flat.slice(0, 300)}...` : flat || "(empty)";
};
const failed = (r) =>
	r.error ? String(r.error.message ?? r.error) : `exit ${r.status}`;

/** Is the blocked-scripts report in the one known-good form for `pm`? */
export function reportsNoBlockedScripts(pm, output) {
	const lines = String(output ?? "")
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	if (pm === "bun") {
		return (
			lines.length > 0 &&
			lines.includes("Found 0 untrusted dependencies with scripts.")
		);
	}
	return (
		lines.length === 2 &&
		lines[0] === "Automatically ignored builds during installation:" &&
		lines[1] === "None"
	);
}

/**
 * Is a non-zero install exactly the admitted Bun `prepare` failure (#6193)?
 * The admitted form is a known-good list, not a list of bad spellings: exit
 * status 1 (a signal, 2, 137 leave `status` null or other), the cause line, an
 * error section of exactly `BUN_PREPARE_RESIDUAL` in order, and none of Bun's
 * crash words. Colour is stripped first, so a coloured third error line is
 * still a third error line. Anything else, including a reworded line, is
 * refused: the cell reds and the maintainer reads it.
 */
export function isAdmittedPrepareFailure(pm, status, output) {
	if (pm !== "bun" || status !== 1) return false;
	const lines = stripAnsi(String(output ?? ""))
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	const errors = lines.filter((l) => /^error\b/i.test(l));
	return (
		errors.length === BUN_PREPARE_RESIDUAL.length &&
		errors.every((l, i) => l === BUN_PREPARE_RESIDUAL[i]) &&
		lines.some((l) => l.startsWith(BUN_PREPARE_CAUSE)) &&
		!lines.some((l) => BUN_TROUBLE.test(l))
	);
}

/**
 * Judge the facts `collectFacts` gathered. Pure. Every field a verdict needs
 * is read from `facts`; a missing one is a FAIL, never a pass.
 */
export function judge(pm, facts) {
	const out = [];
	const reached = (step) => facts?.[step] !== undefined;
	const notReached = (name, step) =>
		outcome(name, false, `not reached: ${step} did not run`);

	const co = facts?.checkout;
	if (!co) {
		out.push(outcome("checkout", false, "no clone or checkout was attempted"));
	} else if (co.status !== 0 || co.error) {
		out.push(outcome("checkout", false, `${co.step} failed: ${failed(co)}`));
	} else {
		out.push(outcome("checkout", true, "cloned and checked out"));
	}

	const inst = facts?.install;
	if (!reached("install")) {
		out.push(notReached("install", "the install"));
	} else if (inst.error) {
		out.push(outcome("install", false, `${pm} did not run: ${failed(inst)}`));
	} else if (inst.status === 0) {
		out.push(outcome("install", true, "exit 0"));
	} else if (
		isAdmittedPrepareFailure(pm, inst.status, `${inst.stdout}\n${inst.stderr}`)
	) {
		out.push(
			outcome(
				"install",
				true,
				`exit ${inst.status}: admitted residual, the root prepare script fails under bun (#6193)`,
			),
		);
	} else {
		out.push(
			outcome(
				"install",
				false,
				`exit ${inst.status}: ${excerpt(
					`${inst.stdout}\n${inst.stderr}`
						.split(/\r?\n/)
						.filter((l) => l.trim() !== "")
						.slice(-6)
						.join(" "),
				)}`,
			),
		);
	}

	const rep = facts?.report;
	if (!reached("report")) {
		out.push(notReached("blocked-scripts", "the blocked-scripts report"));
	} else if (rep.error || rep.status !== 0) {
		out.push(
			outcome(
				"blocked-scripts",
				false,
				`${pm} ${BLOCKED_REPORT_ARGS[pm].join(" ")} failed: ${failed(rep)}`,
			),
		);
	} else if (reportsNoBlockedScripts(pm, rep.stdout)) {
		out.push(outcome("blocked-scripts", true, "no blocked script reported"));
	} else {
		out.push(
			outcome(
				"blocked-scripts",
				false,
				`a script was blocked, or the report is not in its known-good form: ${excerpt(rep.stdout)}`,
			),
		);
	}

	const bin = facts?.binary;
	if (!reached("binary")) {
		out.push(notReached("ast-grep-binary", "the binary probe"));
	} else if (!bin.present) {
		out.push(outcome("ast-grep-binary", false, `${bin.path} does not exist`));
	} else if (typeof bin.pinned !== "string" || bin.pinned === "") {
		out.push(
			outcome(
				"ast-grep-binary",
				false,
				"package.json pins no @ast-grep/cli version to compare against",
			),
		);
	} else if (bin.run.error || bin.run.status !== 0) {
		out.push(
			outcome("ast-grep-binary", false, `--version failed: ${failed(bin.run)}`),
		);
	} else if (String(bin.run.stderr ?? "") !== "") {
		out.push(
			outcome(
				"ast-grep-binary",
				false,
				`--version wrote to stderr (the placeholder of a blocked postinstall does): ${excerpt(bin.run.stderr)}`,
			),
		);
	} else if (String(bin.run.stdout ?? "").trim() !== `ast-grep ${bin.pinned}`) {
		out.push(
			outcome(
				"ast-grep-binary",
				false,
				`--version printed ${excerpt(bin.run.stdout)}, expected "ast-grep ${bin.pinned}"`,
			),
		);
	} else {
		out.push(outcome("ast-grep-binary", true, `ast-grep ${bin.pinned}`));
	}
	return out;
}

function defaultRun(command, args, { cwd, env } = {}) {
	return spawnSync(command, args, {
		cwd,
		env: { ...process.env, ...env },
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		timeout: 8 * 60 * 1000,
	});
}

/** Run the clone, the install and the probes, and return what they showed. */
export function collectFacts({ pm, repo, ref, work, run = defaultRun }) {
	const facts = {};
	const dir = path.join(work, "pi-lens");
	// One scratch home for every child (shape 82): the package manager, git and
	// ast-grep would otherwise write ~/.bun, the pnpm store and ~/.npm of the
	// machine the cell runs on.
	const home = path.join(work, "home");
	fs.mkdirSync(home, { recursive: true });
	const homeEnv = scratchHomeEnv(home);
	const clone = run("git", ["clone", repo, dir], { env: homeEnv });
	if (clone.error || clone.status !== 0) {
		facts.checkout = { ...clone, step: "git clone" };
		return facts;
	}
	const checkout = run("git", ["checkout", ref], {
		cwd: dir,
		env: homeEnv,
	});
	facts.checkout = { ...checkout, step: "git checkout" };
	if (checkout.error || checkout.status !== 0) return facts;

	const env = { ...homeEnv, ...PM_ENV[pm] };
	facts.install = run(pm, GIT_INSTALL_ARGS[pm], { cwd: dir, env });
	facts.report = run(pm, BLOCKED_REPORT_ARGS[pm], { cwd: dir, env });

	const bin = path.join(dir, "node_modules", ".bin", "ast-grep");
	let pinned;
	try {
		pinned = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))
			?.dependencies?.["@ast-grep/cli"];
	} catch {
		pinned = undefined;
	}
	const present = fs.existsSync(bin);
	facts.binary = {
		path: bin,
		present,
		pinned,
		run: present
			? run(bin, ["--version"], { cwd: dir, env: homeEnv })
			: undefined,
	};
	return facts;
}

export function main(argv = process.argv.slice(2)) {
	const args = {};
	for (let i = 0; i < argv.length; i += 2) {
		if (!argv[i]?.startsWith("--") || argv[i + 1] === undefined) {
			args.bad = true;
			break;
		}
		args[argv[i].slice(2)] = argv[i + 1];
	}
	if (
		args.bad ||
		!Object.hasOwn(GIT_INSTALL_ARGS, args.pm ?? "") ||
		!args.repo ||
		!args.ref ||
		!args.work
	) {
		console.error(
			"usage: node scripts/git-install-smoke.mjs --pm bun|pnpm --repo <dir> --ref <sha> --work <empty dir>",
		);
		return 2;
	}
	const facts = collectFacts({
		pm: args.pm,
		repo: args.repo,
		ref: args.ref,
		work: args.work,
	});
	if (facts.install) {
		console.log(`--- ${args.pm} ${GIT_INSTALL_ARGS[args.pm].join(" ")} ---`);
		console.log(`${facts.install.stdout ?? ""}${facts.install.stderr ?? ""}`);
	}
	const results = judge(args.pm, facts);
	for (const r of results) {
		console.log(
			`  [${r.ok ? "PASS" : "FAIL"}] ${r.name.padEnd(16)} ${r.detail}`,
		);
	}
	const ok = results.every((r) => r.ok);
	console.log(`\ngit-install-smoke: ${args.pm} ${ok ? "PASS" : "FAIL"}`);
	return ok ? 0 : 1;
}

if (isMainModule(import.meta.url)) {
	process.exit(main());
}
