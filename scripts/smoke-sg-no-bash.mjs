#!/usr/bin/env node
/**
 * #5944: drive `SgRunner.exec` (through `AstGrepClient.search`, the
 * `ast_grep_search` tool's client) on a Windows host that has no Git Bash in
 * its environment, so the branch of `clients/sg-runner.ts` that spawns ast-grep
 * directly runs through its production caller.
 *
 * `exec` picks its spawn path from `process.platform === "win32"` and
 * `MSYSTEM || GIT_SHELL`. Every other Windows step in the smoke workflows runs
 * `shell: bash`, which sets `MSYSTEM`, so only a PowerShell step reaches the
 * direct branch. Four assertions prove it ran, and each reds on its own:
 *
 *  1. The environment is the host the branch is for: win32, with neither
 *     `MSYSTEM` nor `GIT_SHELL` set. Without it a green run could be the bash
 *     branch.
 *  2. A decoy `bash` sits first on the PATH of a child that runs the probe (a
 *     copy of node that records its own launch and exits 0), and production's
 *     `safeSpawnAsync("bash", ...)` is shown to reach it. Without this,
 *     assertion 3 could hold only because no bash was findable. The runner has
 *     a real Git Bash, so a search that went through bash would otherwise still
 *     find its match and read green.
 *  3. After the search the decoy never ran: no spawn of `bash` happened.
 *  4. `search` finds the one planted match and reports no error, so the direct
 *     spawn is also a working one (a `.cmd` shim, a path with a space).
 *
 * The probe runs in a child so its environment is composed once through
 * `mergeWindowsEnvironment`, never written onto this process's `PATH`.
 * `--allow-non-windows` skips assertion (1)'s platform half, for a local run of
 * the same code on a POSIX host (where `exec` always takes the direct branch).
 * The workflow never passes it.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { isMainModule } from "./lib/is-main-module.mjs";
import { adoptFixtureProjectTrust } from "./lib/lsp-fixture-workspace.mjs";
import { safeRm } from "./lib/safe-rm.mjs";
import { scratchHomeEnv } from "./lib/scratch-home-env.mjs";
import { holdUntilSettled } from "./lib/settle-guard.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const SELF = path.join(import.meta.dirname, "smoke-sg-no-bash.mjs");
const RESULT_PREFIX = "SG_PROBE_RESULT ";

const dist = (name) =>
	import(pathToFileURL(path.join(repoRoot, "dist", "clients", name)).href);

/** The problems with the environment, empty when it is the no-Git-Bash host. */
export function environmentProblems({
	platform = process.platform,
	env = process.env,
	allowNonWindows = false,
} = {}) {
	const problems = [];
	if (platform !== "win32" && !allowNonWindows)
		problems.push(`platform is ${platform}, the branch is win32-only`);
	for (const name of ["MSYSTEM", "GIT_SHELL"])
		if (env[name]) problems.push(`${name} is set (${env[name]})`);
	return problems;
}

// Runs first in every node the child starts (NODE_OPTIONS), and acts only in a
// process whose executable is named bash: the copy of node below.
const MARKER_PRELOAD = [
	'const path = require("node:path");',
	"if (/^bash(\\.exe)?$/i.test(path.basename(process.execPath))) {",
	'  require("node:fs").writeFileSync(process.env.PI_LENS_SG_PROBE_MARKER, process.argv.slice(1).join(" "));',
	"  process.exit(0);",
	"}",
	"",
].join("\n");

/** Write the decoy bash and its preload under `dir`; the env overrides that expose them. */
export function plantDecoyBash(dir, basePath) {
	const bin = path.join(dir, "decoy-bin");
	fs.mkdirSync(bin, { recursive: true });
	const decoy = path.join(
		bin,
		process.platform === "win32" ? "bash.exe" : "bash",
	);
	fs.copyFileSync(process.execPath, decoy);
	fs.chmodSync(decoy, 0o700);
	const preload = path.join(dir, "decoy-preload.cjs");
	fs.writeFileSync(preload, MARKER_PRELOAD);
	const marker = path.join(dir, "decoy-ran.txt");
	return {
		marker,
		overrides: {
			PATH: `${bin}${path.delimiter}${basePath}`,
			// Quoted: NODE_OPTIONS splits at a space, and a temp directory can hold one.
			NODE_OPTIONS: `--require="${preload.replaceAll("\\", "/")}"`,
			PI_LENS_SG_PROBE_MARKER: marker,
		},
	};
}

/**
 * Keep probe state out of the user's home: HOME, USERPROFILE and the XDG set
 * sit under the probe home (npm's cache follows HOME), and an explicit
 * PI_LENS_HOME / PILENS_DATA_DIR pin from the caller is kept.
 */
export function probeChildEnvironment(env = process.env, root = repoRoot) {
	const home = path.join(root, ".pi-lens-probe-home");
	return {
		...env,
		...scratchHomeEnv(home, env.PI_LENS_HOME ?? home),
	};
}

/**
 * The child's half: show the decoy is what `bash` resolves to, then search.
 * `client` and `spawn` are injectable so a test can show the verdict follows
 * the client's answer; the workflow uses the production modules.
 */
export async function childProbe({ dir, marker, client, spawn }) {
	if (!client) await adoptFixtureProjectTrust({ repoRoot });
	const safeSpawn = spawn ?? (await dist("safe-spawn.js")).safeSpawnAsync;
	await safeSpawn("bash", ["-c", "probe"], { timeout: 30_000 });
	const decoyReached = fs.existsSync(marker);
	if (decoyReached) fs.rmSync(marker);
	const astGrep =
		client ?? new (await dist("ast-grep-client.js")).AstGrepClient();
	if (!(await astGrep.ensureAvailable()))
		return { decoyReached, available: false };
	fs.writeFileSync(path.join(dir, "probe.js"), 'console.log("probe");\n');
	const result = await astGrep.search("console.log($A)", "javascript", [dir]);
	return {
		decoyReached,
		available: true,
		matches: result.totalMatches,
		error: result.error,
	};
}

/** The problems with the child's answer and the marker the decoy left. */
export function resultProblems(result, marker) {
	if (!result) return ["the probe child printed no result"];
	const problems = [];
	if (!result.decoyReached)
		problems.push(
			"the decoy bash was not reached by production's own `bash` lookup, so no later check can see a bash spawn",
		);
	if (result.available === false)
		return [...problems, "ast-grep is unavailable on this host"];
	if (fs.existsSync(marker))
		problems.push(
			`the search went through bash: ${fs.readFileSync(marker, "utf8").slice(0, 200)}`,
		);
	if (result.error) problems.push(`search failed: ${result.error}`);
	else if (result.matches !== 1)
		problems.push(`expected 1 match, got ${result.matches}`);
	return problems;
}

/** Run the probe in a child with the decoy first on PATH. `{ problems, notes }`; a non-empty `problems` is red. */
export async function runProbe({ allowNonWindows = false } = {}) {
	const problems = environmentProblems({ allowNonWindows });
	const notes = [];
	if (problems.length > 0) return { problems, notes };

	const entry = path.join(repoRoot, "dist", "clients", "safe-spawn.js");
	if (!fs.existsSync(entry))
		return {
			problems: [`dist build missing: ${entry} (npm run build:dist)`],
			notes,
		};
	const { safeSpawnAsync, mergeWindowsEnvironment } =
		await dist("safe-spawn.js");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-smoke-sg-"));
	try {
		const decoy = plantDecoyBash(
			dir,
			process.env.PATH ?? process.env.Path ?? "",
		);
		const run = await safeSpawnAsync(
			process.execPath,
			[SELF, "--child", `--dir=${dir}`, `--marker=${decoy.marker}`],
			{
				env: mergeWindowsEnvironment(
					probeChildEnvironment(process.env),
					decoy.overrides,
				),
				timeout: 240_000,
			},
		);
		const line = run.stdout
			.split(/\r?\n/)
			.find((l) => l.startsWith(RESULT_PREFIX));
		const result = line
			? JSON.parse(line.slice(RESULT_PREFIX.length))
			: undefined;
		notes.push(
			`probe child: exit ${run.status}, result ${JSON.stringify(result)}`,
		);
		if (!result && run.stderr) notes.push(run.stderr.slice(0, 400));
		problems.push(...resultProblems(result, decoy.marker));
	} finally {
		safeRm(dir);
	}
	return { problems, notes };
}

async function main() {
	const argv = process.argv.slice(2);
	const flag = (name) =>
		argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
	if (argv.includes("--child")) {
		const result = await childProbe({
			dir: flag("dir"),
			marker: flag("marker"),
		});
		console.log(`${RESULT_PREFIX}${JSON.stringify(result)}`);
		process.exit(0);
	}
	const lines = [];
	const say = (line) => {
		lines.push(line);
		console.log(line);
	};
	const { problems, notes } = await runProbe({
		allowNonWindows: argv.includes("--allow-non-windows"),
	});
	for (const note of notes) say(note);
	for (const problem of problems) say(`✗ sg-no-bash: ${problem}`);
	if (problems.length === 0)
		say("✓ sg-no-bash: the search spawned ast-grep directly, no bash");
	const log = flag("log");
	if (log) fs.writeFileSync(log, `${lines.join("\n")}\n`);
	process.exit(problems.length > 0 ? 1 : 0);
}

if (isMainModule(import.meta.url)) {
	holdUntilSettled(main()).catch((err) => {
		console.error(err);
		process.exit(2);
	});
}
