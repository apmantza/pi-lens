#!/usr/bin/env node
/**
 * Post-publish check (#6239): install the pi-lens version `npm publish` just
 * released the way a user does, under npm, pnpm or Bun, and require that pi
 * loads it.
 *
 * WHY THIS EXISTS
 * Nothing witnessed the artifact a release publishes. `install-cells` judge the
 * release COMMIT (a `git:` clone and a packed tarball) before the tag exists;
 * the package the registry serves is first installed by the next 06:00 nightly,
 * which has no notifier (#6238). A published artifact that does not load is
 * what this closes: the tarball the registry holds can differ from the one a
 * cell packed (a file the `files` list drops, a dependency the lockfile pinned
 * and the registry does not resolve), and users run the published one.
 *
 * WHAT IT DOES
 * First waits for npm to serve the exact version, then pins one scratch home,
 * writes pi's `npmCommand` for the package manager, and runs
 * `pi install npm:pi-lens@<version>`, pi's own installer, as
 * `install-smoke.yml`'s `pi-load` job does for whatever version is current.
 * The wait polls `npm view pi-lens@<version> version` every 30 s for up to
 * 30 min; `POST_PUBLISH_REGISTRY_INTERVAL_MS` and
 * `POST_PUBLISH_REGISTRY_TIMEOUT_MS` override both for tests. Each poll is
 * bounded to the remaining wait, so the wait never exceeds its cap. A wait that
 * times out reads `registry-timeout`, and an npm spawn error other than
 * `ETIMEDOUT` stops it at once as `registry-error`; the install does not run in
 * either case. Every outcome must read PASS; one that was not reached, or whose
 * evidence is not in the known-good form, reads FAIL:
 *
 *   registry-timeout  npm did not serve the version within the wait cap
 *   registry-error    npm view could not run (for example, npm was not found)
 *   install     pi's installer exited 0
 *   registered  `pi list` lists exactly `npm:pi-lens@<version>`
 *   version     the installed package.json says `<version>`, so the install is
 *               the version this run published and not a cached older one
 *   pi-loads    `scripts/rpc-load-check.mjs <pi>` exits 0: pi registers
 *               pi-lens's commands and survives start, warm-up and a first turn
 *   start-and-commands  `scripts/install-cell.mjs` judges the same install's
 *               start against the matrix budget and runs every `bin` command
 *               (#6481)
 *
 * The package manager and pi come from the caller (`pnpm` and `bun` on PATH,
 * `--pi`), so the workflow, not this script, decides "the latest pi".
 *
 * USAGE
 *   node scripts/post-publish-check.mjs --pm npm|pnpm|bun --version <x.y.z> --pi <pi bin> --work <empty dir>
 * Exit 0 = every outcome passed; 1 = at least one failed; 2 = usage error.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { RPC_LOAD_CHECK } from "./git-install-smoke.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { scratchHomeEnv } from "./lib/scratch-home-env.mjs";

const INSTALL_CELL = fileURLToPath(
	new URL("./install-cell.mjs", import.meta.url),
);

/** The package managers pi 1.10.0's installer supports (`getPackageManagerName`). */
export const POST_PUBLISH_PMS = Object.freeze(["npm", "pnpm", "bun"]);

/** A published version: `x.y.z` with an optional prerelease. No range, no tag, no path. */
export const PUBLISHED_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** How long a fresh publish may lag on the npm registry before the check gives up. */
export const REGISTRY_WAIT_TIMEOUT_MS = 30 * 60 * 1000;

/** How often the wait asks npm for the published version. */
export const REGISTRY_POLL_INTERVAL_MS = 30 * 1000;

/** Test overrides for the wait cap and poll interval. */
export const REGISTRY_TIMEOUT_ENV = "POST_PUBLISH_REGISTRY_TIMEOUT_MS";
export const REGISTRY_INTERVAL_ENV = "POST_PUBLISH_REGISTRY_INTERVAL_MS";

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

function envMs(name, fallback) {
	const raw = process.env[name];
	if (raw === undefined || raw === "") return fallback;
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

const sleepSync = (ms) => {
	if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/**
 * Poll npm until it serves exactly `version`, or the wait cap passes. Returns
 * the wait record `judge` and `collectFacts` carry. Synchronous like the rest
 * of this script; `sleep` runs only between absent answers.
 */
export function waitForRegistryVersion({
	version,
	run,
	cwd,
	env,
	timeoutMs = envMs(REGISTRY_TIMEOUT_ENV, REGISTRY_WAIT_TIMEOUT_MS),
	intervalMs = envMs(REGISTRY_INTERVAL_ENV, REGISTRY_POLL_INTERVAL_MS),
	sleep = sleepSync,
	now = Date.now,
}) {
	const started = now();
	let polls = 0;
	let last;
	const lastDetail = () =>
		last?.error ? String(last.error.message ?? last.error) : tail(last);
	for (;;) {
		const before = now() - started;
		if (before >= timeoutMs) {
			return {
				status: "timeout",
				polls,
				waitedMs: before,
				timeoutMs,
				detail: last ? lastDetail() : "(no response)",
			};
		}
		polls += 1;
		last = run("npm", ["view", `pi-lens@${version}`, "version"], {
			cwd,
			env,
			timeout: Math.max(1, timeoutMs - before),
		});
		const elapsed = now() - started;
		if (last?.error && last.error.code !== "ETIMEDOUT") {
			return {
				status: "error",
				polls,
				waitedMs: elapsed,
				detail: String(last.error.message ?? last.error),
			};
		}
		if (elapsed >= timeoutMs) {
			return {
				status: "timeout",
				polls,
				waitedMs: elapsed,
				timeoutMs,
				detail: lastDetail(),
			};
		}
		if (
			!last?.error &&
			last?.status === 0 &&
			String(last.stdout ?? "").trim() === version
		)
			return { status: "available", polls, waitedMs: elapsed };
		sleep(Math.min(intervalMs, timeoutMs - elapsed));
	}
}

/** Does `pi list` print exactly the published spec on a line of its own? */
export function listsPublishedSpec(output, version) {
	const spec = `npm:pi-lens@${version}`;
	return String(output ?? "")
		.split(/\r?\n/)
		.some((line) => line.trim() === spec);
}

/**
 * Judge the facts `collectFacts` gathered. Pure. Every field a verdict needs is
 * read from `facts`; a missing one is a FAIL, never a pass.
 */
export function judge(version, facts) {
	const out = [];
	const registryWait = facts?.registryWait;
	if (registryWait?.status === "timeout") {
		const pollWord = registryWait.polls === 1 ? "poll" : "polls";
		out.push(
			outcome(
				"registry-timeout",
				false,
				`npm did not serve pi-lens@${version} within ${registryWait.timeoutMs} ms (${registryWait.polls} ${pollWord}): ${registryWait.detail ?? "(no response)"}`,
			),
		);
	} else if (registryWait?.status === "error") {
		const pollWord = registryWait.polls === 1 ? "poll" : "polls";
		out.push(
			outcome(
				"registry-error",
				false,
				`npm view could not query pi-lens@${version} (${registryWait.polls} ${pollWord}): ${registryWait.detail ?? "(no response)"}`,
			),
		);
	}
	const reached = (step) => facts?.[step] !== undefined;
	const notReached = (name, step) =>
		outcome(name, false, `not reached: ${step} did not run`);

	const inst = facts?.install;
	if (!reached("install")) {
		out.push(notReached("install", "pi install"));
	} else if (inst.error || inst.status !== 0) {
		out.push(
			outcome("install", false, `pi install ${failed(inst)}: ${tail(inst)}`),
		);
	} else {
		out.push(outcome("install", true, "exit 0"));
	}

	const list = facts?.list;
	if (!reached("list")) {
		out.push(notReached("registered", "pi list"));
	} else if (list.error || list.status !== 0) {
		out.push(
			outcome("registered", false, `pi list ${failed(list)}: ${tail(list)}`),
		);
	} else if (listsPublishedSpec(list.stdout, version)) {
		out.push(outcome("registered", true, `npm:pi-lens@${version}`));
	} else {
		out.push(
			outcome(
				"registered",
				false,
				`pi list does not show npm:pi-lens@${version}: ${excerpt(list.stdout)}`,
			),
		);
	}

	if (!reached("installedVersion")) {
		out.push(notReached("version", "the installed manifest read"));
	} else if (facts.installedVersion === version) {
		out.push(outcome("version", true, version));
	} else {
		out.push(
			outcome(
				"version",
				false,
				`the installed package.json says ${JSON.stringify(facts.installedVersion)}, expected ${version}`,
			),
		);
	}

	const load = facts?.piLoad;
	if (!reached("piLoad")) {
		out.push(notReached("pi-loads", "the pi load check"));
	} else if (load.error || load.status !== 0) {
		out.push(
			outcome(
				"pi-loads",
				false,
				`rpc-load-check ${failed(load)}: ${tail(load)}`,
			),
		);
	} else {
		out.push(outcome("pi-loads", true, "pi loaded the published package"));
	}

	const installed = facts?.installed;
	if (!reached("installed")) {
		out.push(notReached("start-and-commands", "the start and command check"));
	} else if (installed.error || installed.status !== 0) {
		out.push(
			outcome(
				"start-and-commands",
				false,
				`install-cell ${failed(installed)}: ${tail(installed)}`,
			),
		);
	} else {
		out.push(
			outcome("start-and-commands", true, "within budget, every command ran"),
		);
	}
	return out;
}

export function defaultRun(command, args, { cwd, env, timeout } = {}) {
	return spawnSync(command, args, {
		cwd,
		env: { ...process.env, ...env },
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		timeout: timeout ?? 8 * 60 * 1000,
	});
}

/** Run pi's install and the probes, and return what they showed. */
export function collectFacts({ pm, version, pi, work, run = defaultRun }) {
	const facts = {};
	const root = path.resolve(work);
	const home = path.join(root, "home");
	const agentDir = path.join(home, ".pi", "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	// One scratch home for every child (shape 82). `PI_CODING_AGENT_DIR` pins
	// pi's agent directory too, so the install and the load check read the same
	// one whatever the host exported.
	const env = {
		...scratchHomeEnv(home),
		PI_LENS_INSTALL_LOG: path.join(home, "install.log"),
		PILENS_DATA_DIR: path.join(home, ".pilens-data"),
		PI_CODING_AGENT_DIR: agentDir,
	};
	// The settings `install-smoke.yml`'s `pi-load` job writes, with the package
	// manager pi's installer drives in place of its own default.
	fs.writeFileSync(
		path.join(agentDir, "settings.json"),
		JSON.stringify({
			npmCommand: [pm],
			defaultProvider: "anthropic",
			defaultModel: "claude-sonnet-4-6",
		}),
	);
	// The project pi opens: a committed TypeScript file, the shape install-smoke's
	// RPC session smoke uses, so the LSP warm really runs.
	const project = path.join(root, "rpc-project");
	fs.mkdirSync(project, { recursive: true });
	fs.writeFileSync(path.join(project, "a.ts"), "export const x: number = 1;\n");
	fs.writeFileSync(
		path.join(project, "package.json"),
		'{ "name": "d", "version": "1.0.0", "type": "module" }\n',
	);
	for (const args of [
		["init", "-q"],
		["add", "-A"],
		["-c", "user.email=t@t.t", "-c", "user.name=t", "commit", "-qm", "init"],
	]) {
		const r = run("git", args, { cwd: project, env });
		if (r.error || r.status !== 0) {
			facts.install = {
				status: r.status ?? 1,
				error: r.error,
				stdout: r.stdout,
				stderr: `the pi project could not be set up: ${failed(r)}`,
			};
			return facts;
		}
	}

	facts.registryWait = waitForRegistryVersion({
		version,
		run,
		cwd: project,
		env,
	});
	if (facts.registryWait.status !== "available") return facts;

	facts.install = run(pi, ["install", `npm:pi-lens@${version}`], {
		cwd: project,
		env,
	});
	if (facts.install.error || facts.install.status !== 0) return facts;
	facts.list = run(pi, ["list"], { cwd: project, env });
	try {
		facts.installedVersion = JSON.parse(
			fs.readFileSync(
				path.join(agentDir, "npm", "node_modules", "pi-lens", "package.json"),
				"utf8",
			),
		).version;
	} catch {
		facts.installedVersion = undefined;
	}
	facts.piLoad = run(process.execPath, [RPC_LOAD_CHECK, pi], {
		cwd: project,
		env,
	});
	facts.installed = run(
		process.execPath,
		[
			INSTALL_CELL,
			"--installed",
			agentDir,
			"--pi",
			pi,
			"--pm",
			pm,
			"--work",
			path.join(root, "installed"),
		],
		{ cwd: project, env },
	);
	return facts;
}

const USAGE =
	"usage: node scripts/post-publish-check.mjs --pm npm|pnpm|bun --version <x.y.z> --pi <pi bin> --work <empty dir>";

export function main(argv = process.argv.slice(2), run = defaultRun) {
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
		!POST_PUBLISH_PMS.includes(args.pm ?? "") ||
		!PUBLISHED_VERSION.test(args.version ?? "") ||
		!args.pi ||
		!args.work
	) {
		console.error(USAGE);
		return 2;
	}
	const facts = collectFacts({
		pm: args.pm,
		version: args.version,
		// A path is made absolute (pi runs from the scratch project); a bare
		// command name is left to PATH.
		pi: /[\\/]/.test(args.pi) ? path.resolve(args.pi) : args.pi,
		work: args.work,
		run,
	});
	if (facts.install) {
		console.log(`--- pi install npm:pi-lens@${args.version} (${args.pm}) ---`);
		console.log(`${facts.install.stdout ?? ""}${facts.install.stderr ?? ""}`);
	}
	if (facts.piLoad?.stdout !== undefined) {
		console.log("--- rpc-load-check ---");
		console.log(`${facts.piLoad.stdout ?? ""}${facts.piLoad.stderr ?? ""}`);
	}
	if (facts.installed?.stdout !== undefined) {
		console.log("--- install-cell ---");
		console.log(
			`${facts.installed.stdout ?? ""}${facts.installed.stderr ?? ""}`,
		);
	}
	const results = judge(args.version, facts);
	for (const r of results) {
		console.log(
			`  [${r.ok ? "PASS" : "FAIL"}] ${r.name.padEnd(12)} ${r.detail}`,
		);
	}
	const ok = results.every((r) => r.ok);
	let outcomeName = ok ? "pass" : "failure";
	if (results.some((r) => r.name === "registry-timeout" && !r.ok))
		outcomeName = "registry-timeout";
	else if (results.some((r) => r.name === "registry-error" && !r.ok))
		outcomeName = "registry-error";
	try {
		fs.writeFileSync(
			path.join(path.resolve(args.work), "post-publish-outcome.json"),
			`${JSON.stringify({ pm: args.pm, version: args.version, outcome: outcomeName })}\n`,
		);
	} catch (error) {
		console.error(
			`[post-publish-check] outcome file not written: ${excerpt(error?.message ?? error)}`,
		);
	}
	console.log(
		`\npost-publish-check: ${args.pm} pi-lens@${args.version} ${ok ? "PASS" : "FAIL"}`,
	);
	return ok ? 0 : 1;
}

if (isMainModule(import.meta.url)) {
	process.exit(main());
}
