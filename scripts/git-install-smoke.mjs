#!/usr/bin/env node
/**
 * Git-install smoke (#6189, #6193): install the checked-out head the way pi
 * installs a `git:` source, under npm, Bun or pnpm, and require that pi loads
 * what the install left.
 *
 * WHY THIS EXISTS
 * `pi install git:github.com/apmantza/pi-lens` clones the repo and runs the
 * package manager inside the clone, so the pi-lens checkout is the install
 * ROOT. npm reads the root's `allowScripts`; Bun reads only its
 * `trustedDependencies` and pnpm 11 and 12 only `pnpm-workspace.yaml`
 * `allowBuilds`. The `smoke` job installs the packed tarball into a scratch
 * project, where none of those lists applies, and runs the selftest with
 * `--allow-soft`, so a blocked `@ast-grep/cli` postinstall read as a warning
 * and #6187 shipped. Nothing here is soft. An install that ran every script
 * can still leave nothing pi loads (pnpm 12 skips the root `prepare` under
 * `--prod` and exits 0), so the last outcome is pi itself loading the clone.
 * Git installs are supported on npm, Bun and pnpm 10 and 11 (#6210); pnpm 12
 * is the one cell that runs with `--missing-build accept`, where an unbuilt
 * clone passes only if pi refuses it with the extension entry's one clear
 * message (`MISSING_BUILD_MESSAGE`), never by loading nothing.
 *
 * WHAT IT DOES
 * Clones `--repo` into `--work`, checks out `--ref`, runs pi's own install
 * arguments for the package manager (`getGitDependencyInstallArgs` in
 * `@earendil-works/pi-coding-agent` 1.10.0, `dist/core/package-manager.js`),
 * then judges six outcomes. Every outcome must read PASS; an outcome that was
 * not reached, or whose evidence is not in a known-good form, reads FAIL:
 *
 *   checkout         the clone and the checkout both exited 0
 *   install          the install exited 0; no non-zero exit is admitted
 *   blocked-scripts  the package manager's own report lists no blocked script
 *                    (`bun pm untrusted`, `pnpm ignored-builds`), in its exact
 *                    known-good form. npm keeps no such report; for npm the
 *                    ast-grep binary below is the witness
 *   ast-grep-binary  `node_modules/.bin/ast-grep --version` exits 0, prints
 *                    exactly `ast-grep <pinned version>` and nothing on stderr
 *                    (the placeholder a blocked postinstall leaves prints a
 *                    `postinstall script did not run` warning there)
 *   extension-entry  package.json `pi.extensions` lists at least one entry and
 *                    each is a file in the clone: the root `prepare` built
 *                    dist/
 *   pi-loads         `scripts/rpc-load-check.mjs <pi> --extension <clone>`
 *                    exits 0: pi registers pi-lens's commands and survives
 *                    start, warm-up and a first turn. With `--missing-build
 *                    accept` and no build, the same run must instead exit
 *                    non-zero with pi's `Failed to load extension: <message>`
 *
 * USAGE
 *   node scripts/git-install-smoke.mjs --pm npm|bun|pnpm --repo <dir> --ref <sha> --work <empty dir> --pi <pi bin> [--pm-version <version>] [--missing-build accept]
 * Exit 0 = every outcome passed; 1 = at least one failed; 2 = usage error.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { MISSING_BUILD_MESSAGE } from "../extension-build-guard.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { scratchHomeEnv } from "./lib/scratch-home-env.mjs";

/** pi's install arguments for a git: source (pi 1.10.0 `getGitDependencyInstallArgs`). */
export const GIT_INSTALL_ARGS = {
	npm: [
		"install",
		"--omit=dev",
		"--legacy-peer-deps",
		"--no-audit",
		"--no-fund",
	],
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
 * The pnpm 12 the `--missing-build accept` cell runs (#6210). The workflow's
 * `git-install-pnpm12` job pins the same version; a test compares the two.
 */
export const PNPM_12_PIN = "12.29.0";

/** The package manager's own report of the scripts it blocked (npm has none). */
export const BLOCKED_REPORT_ARGS = {
	bun: ["pm", "untrusted"],
	pnpm: ["ignored-builds"],
};

/** The RPC load check this script runs pi through: the one in its own tree. */
export const RPC_LOAD_CHECK = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	"rpc-load-check.mjs",
);

const outcome = (name, ok, detail) => ({ name, ok, detail });
const excerpt = (text) => {
	const flat = String(text ?? "")
		.trim()
		.replace(/\s+/g, " ");
	return flat.length > 300 ? `${flat.slice(0, 300)}...` : flat || "(empty)";
};
const tail = (r, n = 6) =>
	excerpt(
		`${r?.stdout ?? ""}\n${r?.stderr ?? ""}`
			.split(/\r?\n/)
			.filter((l) => l.trim() !== "")
			.slice(-n)
			.join(" "),
	);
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
	if (pm === "pnpm") {
		// pnpm 10 reads `packageManagerStrict: false` as a warning, not a pass,
		// and prints it first on every command: `WARN This project is configured
		// to use npm`, with thin spaces around WARN (pnpm 10.34.10). That one
		// line, and no other, may precede the report.
		const report =
			lines[0]?.replace(/\s+/g, " ") ===
			"WARN This project is configured to use npm"
				? lines.slice(1)
				: lines;
		// pnpm 12 prints `Cannot identify as no node_modules found` where pnpm
		// 11 prints `None`, whenever the install blocked nothing (12.29.0: the
		// same clone with `@ast-grep/cli` left out of `allowBuilds` lists it
		// instead, #6210). That one line is the clean form; the ast-grep binary
		// outcome stays the witness that the approved postinstall ran.
		return (
			report.length === 2 &&
			report[0] === "Automatically ignored builds during installation:" &&
			(report[1] === "None" ||
				report[1] === "Cannot identify as no node_modules found")
		);
	}
	return false;
}

/**
 * Judge the facts `collectFacts` gathered. Pure. Every field a verdict needs
 * is read from `facts`; a missing one is a FAIL, never a pass.
 */
export function judge(pm, facts) {
	const out = [];
	const accept = facts?.acceptMissingBuild === true;
	const reached = (step) => facts?.[step] !== undefined;
	const notReached = (name, step) =>
		outcome(name, false, `not reached: ${step} did not run`);

	// Present only when the run installed its own package manager (`pmVersion`).
	const pmi = facts?.pmInstall;
	if (pmi !== undefined) {
		out.push(
			pmi.error || pmi.status !== 0
				? outcome(
						"pm-install",
						false,
						`npm install ${pm} failed: ${failed(pmi)}`,
					)
				: outcome("pm-install", true, "installed"),
		);
	}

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
	} else {
		out.push(outcome("install", false, `exit ${inst.status}: ${tail(inst)}`));
	}

	const rep = facts?.report;
	if (pm === "npm") {
		// npm has no report of the scripts it skipped. Its one approved
		// postinstall is witnessed by the ast-grep binary outcome instead.
		out.push(
			outcome(
				"blocked-scripts",
				reached("install"),
				reached("install")
					? "npm keeps no blocked-scripts report; ast-grep-binary is the witness"
					: "not reached: the install did not run",
			),
		);
	} else if (!reached("report")) {
		out.push(notReached("blocked-scripts", "the blocked-scripts report"));
	} else if (rep.error || rep.status !== 0) {
		out.push(
			outcome(
				"blocked-scripts",
				false,
				`${pm} ${(BLOCKED_REPORT_ARGS[pm] ?? []).join(" ")} failed: ${failed(rep)}`,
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

	const entries = facts?.entries;
	if (!reached("entries")) {
		out.push(notReached("extension-entry", "the entry probe"));
	} else if (!Array.isArray(entries) || entries.length === 0) {
		out.push(
			outcome(
				"extension-entry",
				false,
				"package.json lists no pi.extensions entry to look for",
			),
		);
	} else if (entries.some((e) => e?.present !== true)) {
		const missing = entries.filter((e) => e?.present !== true);
		const names = missing.map((e) => e?.rel).join(", ");
		out.push(
			accept
				? outcome(
						"extension-entry",
						true,
						`${names} not built (accepted for this cell); pi-loads must show the message`,
					)
				: outcome(
						"extension-entry",
						false,
						`${names} not built: the root prepare did not run or did not finish`,
					),
		);
	} else {
		out.push(
			outcome("extension-entry", true, entries.map((e) => e.rel).join(", ")),
		);
	}

	const load = facts?.piLoad;
	if (!reached("piLoad")) {
		out.push(notReached("pi-loads", "the pi load check"));
	} else if (typeof load.skipped === "string") {
		out.push(outcome("pi-loads", false, `not run: ${load.skipped}`));
	} else if (accept && entries?.some((e) => e?.present !== true)) {
		// The one accepted end of an unbuilt clone: pi refuses it, in its own
		// load-error words, with the entry's message. Anything else (pi loading
		// nothing and exiting 0, or failing for another reason) is not it.
		const refusal = `Failed to load extension: ${MISSING_BUILD_MESSAGE}`;
		const shown = `${load.stdout ?? ""}${load.stderr ?? ""}`;
		// rpc-load-check's own `pi-exit:` line, its first (pi's text follows it).
		// The script's status is 1 whatever pi did, so only this line says pi
		// exited with a nonzero code; a code of 0, a signal, a pi still running
		// at the stage timeout and a missing line are all not a refusal (#6251 V1).
		const piExit = /^pi-exit: (running|code=(\d+) signal=\S+)$/m.exec(
			load.stdout ?? "",
		);
		if (load.error || load.status === 0) {
			out.push(
				outcome(
					"pi-loads",
					false,
					`pi did not refuse the unbuilt clone: ${load.error ? failed(load) : "exit 0"}`,
				),
			);
		} else if (!piExit || piExit[1] === "running" || piExit[2] === "0") {
			const why = !piExit
				? "rpc-load-check reported no pi exit"
				: piExit[1] === "running"
					? "pi was still running at the stage timeout"
					: "pi exited 0";
			out.push(
				outcome(
					"pi-loads",
					false,
					`pi did not exit with a nonzero code (${why}), so the message is not a refusal: ${tail(load)}`,
				),
			);
		} else if (!shown.includes(refusal)) {
			out.push(
				outcome(
					"pi-loads",
					false,
					`pi failed without the message "${MISSING_BUILD_MESSAGE}": ${tail(load)}`,
				),
			);
		} else {
			out.push(
				outcome(
					"pi-loads",
					true,
					"pi refused the unbuilt clone with the message",
				),
			);
		}
	} else if (load.error || load.status !== 0) {
		out.push(
			outcome(
				"pi-loads",
				false,
				`rpc-load-check ${failed(load)}: ${tail(load)}`,
			),
		);
	} else {
		out.push(outcome("pi-loads", true, "pi loaded the clone"));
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
export function collectFacts({
	pm,
	pmVersion,
	repo,
	ref,
	work,
	pi,
	acceptMissingBuild = false,
	run = defaultRun,
}) {
	const facts = acceptMissingBuild ? { acceptMissingBuild: true } : {};
	// Absolute first: the install, the report and the binary run with their cwd
	// inside the clone, where a relative `dir` or `home` would resolve a second
	// time and repeat the prefix (#6197 review).
	const root = path.resolve(work);
	const dir = path.join(root, "pi-lens");
	// One scratch home for every child (shape 82): the package manager, git and
	// ast-grep would otherwise write ~/.bun, the pnpm store and ~/.npm of the
	// machine the cell runs on.
	const home = path.join(root, "home");
	fs.mkdirSync(home, { recursive: true });
	// The install's warm-loader record and pi's project data follow their own
	// variables before PI_LENS_HOME, so an exported value would leak the
	// clone's writes out of the scratch home (#6209 review F13).
	const homeEnv = {
		...scratchHomeEnv(home),
		PI_LENS_INSTALL_LOG: path.join(home, "install.log"),
		PILENS_DATA_DIR: path.join(home, ".pilens-data"),
	};
	// `pmVersion`: install that version of the package manager under the work
	// directory with npm, and run it from there. The host's own is whatever it
	// is (the release-QA pnpm 12 row, #6210); a failed install is the first
	// fact and stops the run.
	let pmBin = pm;
	if (pmVersion !== undefined) {
		const tools = path.join(root, "pm-tools");
		facts.pmInstall = run(
			"npm",
			[
				"install",
				"--no-audit",
				"--no-fund",
				"--prefix",
				tools,
				`${pm}@${pmVersion}`,
			],
			{ env: homeEnv },
		);
		if (facts.pmInstall.error || facts.pmInstall.status !== 0) return facts;
		pmBin = path.join(tools, "node_modules", ".bin", pm);
	}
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

	facts.install = run(pmBin, GIT_INSTALL_ARGS[pm], { cwd: dir, env: homeEnv });
	if (BLOCKED_REPORT_ARGS[pm]) {
		facts.report = run(pmBin, BLOCKED_REPORT_ARGS[pm], {
			cwd: dir,
			env: homeEnv,
		});
	}

	const bin = path.join(dir, "node_modules", ".bin", "ast-grep");
	let manifest;
	try {
		manifest = JSON.parse(
			fs.readFileSync(path.join(dir, "package.json"), "utf8"),
		);
	} catch {
		manifest = undefined;
	}
	const present = fs.existsSync(bin);
	facts.binary = {
		path: bin,
		present,
		pinned: manifest?.dependencies?.["@ast-grep/cli"],
		run: present
			? run(bin, ["--version"], { cwd: dir, env: homeEnv })
			: undefined,
	};
	const listed = manifest?.pi?.extensions;
	facts.entries = (Array.isArray(listed) ? listed : []).map((rel) => ({
		rel: String(rel),
		present:
			typeof rel === "string" &&
			fs.statSync(path.join(dir, rel), { throwIfNoEntry: false })?.isFile() ===
				true,
	}));

	if (typeof pi !== "string" || pi === "") {
		facts.piLoad = { skipped: "no pi binary was given (--pi)" };
	} else if (
		facts.entries.length === 0 ||
		(facts.entries.some((e) => !e.present) && !acceptMissingBuild)
	) {
		facts.piLoad = { skipped: "the extension entry was not built" };
	} else {
		// The project pi opens: a committed TypeScript file, the shape
		// install-smoke's RPC session smoke uses, so the LSP warm really runs.
		const project = path.join(root, "rpc-project");
		fs.mkdirSync(project, { recursive: true });
		fs.writeFileSync(
			path.join(project, "a.ts"),
			"export const x: number = 1;\n",
		);
		fs.writeFileSync(
			path.join(project, "package.json"),
			'{ "name": "d", "version": "1.0.0", "type": "module" }\n',
		);
		const git = (args) => run("git", args, { cwd: project, env: homeEnv });
		const steps = [
			["init", "-q"],
			["add", "-A"],
			["-c", "user.email=t@t.t", "-c", "user.name=t", "commit", "-qm", "init"],
		].map(git);
		const bad = steps.find((r) => r.error || r.status !== 0);
		facts.piLoad = bad
			? { skipped: `the pi project could not be set up: ${failed(bad)}` }
			: run(process.execPath, [RPC_LOAD_CHECK, pi, "--extension", dir], {
					cwd: project,
					env: homeEnv,
				});
	}
	return facts;
}

const USAGE =
	"usage: node scripts/git-install-smoke.mjs --pm npm|bun|pnpm --repo <dir> --ref <sha> --work <empty dir> --pi <pi bin> [--pm-version <version>] [--missing-build accept]";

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
		!args.work ||
		!args.pi ||
		(args["missing-build"] !== undefined && args["missing-build"] !== "accept")
	) {
		console.error(USAGE);
		return 2;
	}
	const facts = collectFacts({
		pm: args.pm,
		pmVersion: args["pm-version"],
		acceptMissingBuild: args["missing-build"] === "accept",
		repo: args.repo,
		ref: args.ref,
		work: args.work,
		// A path is made absolute (pi runs from the scratch project); a bare
		// command name is left to PATH.
		pi: /[\\/]/.test(args.pi) ? path.resolve(args.pi) : args.pi,
	});
	if (facts.install) {
		console.log(`--- ${args.pm} ${GIT_INSTALL_ARGS[args.pm].join(" ")} ---`);
		console.log(`${facts.install.stdout ?? ""}${facts.install.stderr ?? ""}`);
	}
	if (facts.piLoad?.stdout !== undefined) {
		console.log("--- rpc-load-check ---");
		console.log(`${facts.piLoad.stdout ?? ""}${facts.piLoad.stderr ?? ""}`);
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
