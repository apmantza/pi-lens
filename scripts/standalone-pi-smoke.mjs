#!/usr/bin/env node
/**
 * pi-lens inside the standalone build of pi (refs #6475). Every other job starts
 * a pi that runs on Node; the official download is pi itself with Bun inside, so
 * `process.execPath` is pi. #6794 is what that hid: linters that are scripts
 * started pi instead of Node, and an outside user had to find it.
 *
 * One run: download the pinned release (checked before it is unpacked), build a
 * throwaway project, drive pi over RPC with a fake model on 127.0.0.1 that
 * scripts the tool calls, and judge each row on what pi showed the agent and on
 * pi-lens's own logs (scripts/lib/standalone-pi-rows.mjs). No real model, no
 * credentials. The first session installs pi-lens's tools with npm; the others
 * copy them and run at most three at a time.
 *
 * The pin is PI_STANDALONE_VERSION and PI_STANDALONE_SHA256 in
 * .github/workflows/install-smoke.yml, beside PI_HOST_FLOOR_VERSION.
 *
 * Usage: node scripts/standalone-pi-smoke.mjs [--extension <built pi-lens>] [--keep]
 *   TMPDIR holds the download cache and the scratch. Linux x64 only. The
 *   scratch is removed when the run ends, red or interrupted too, unless
 *   `--keep`.
 * Exit 0: every row passed or is a recorded known defect; 1: a row is red.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { gitExecFileSync } from "./lib/git-fixture-env.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { parseNdjsonEntries } from "./lib/latency-log-phases.mjs";
import { scratchHomeEnv } from "./lib/scratch-home-env.mjs";
import {
	isStandaloneHost,
	judgeRun,
	NODE_GONE,
	SCANNERS,
} from "./lib/standalone-pi-rows.mjs";
import {
	startFakeProvider,
	startRpcSession,
	writeAgentDir,
} from "./rpc-load-check.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ARCHIVE = "pi-linux-x64.tar.gz";
/** The project's own TypeScript: 6 beside the native 7 alias (#5504). */
const PROJECT_DEPS = [
	"typescript@6.0.3",
	"@typescript/native@npm:typescript@7.1.2",
];
const EXPECTED_TOOLS = ["markdownlint-cli2", "stylelint"];
/**
 * Downloaded, not npm: every later session gets a copy, the ones without Node
 * too, so no row depends on how fast a 160 MB scanner arrives.
 */
const EXPECTED_BINARIES = SCANNERS.map((s) => s.binary);
/** A session that has not ended by then is stopped and judged on what it has. */
const SESSION_TIMEOUT_MS = 150_000;

/** The pinned release, read from the workflow that also runs this script. */
export function pinnedRelease(workflowText) {
	const env = load(workflowText)?.env ?? {};
	const version = String(env.PI_STANDALONE_VERSION ?? "");
	const sha256 = String(env.PI_STANDALONE_SHA256 ?? "");
	if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[0-9a-f]{64}$/.test(sha256))
		throw new Error(
			"install-smoke.yml env must pin PI_STANDALONE_VERSION and PI_STANDALONE_SHA256",
		);
	return { version, sha256 };
}

const sha256Of = (file) =>
	createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/** Download or reuse the archive, verify it, then unpack into a new empty folder. */
async function standalonePi({ version, sha256 }, scratch) {
	const cache = path.join(os.tmpdir(), "pi-lens-standalone-pi", version);
	const archive = path.join(cache, ARCHIVE);
	fs.mkdirSync(cache, { recursive: true });
	if (!fs.existsSync(archive) || sha256Of(archive) !== sha256) {
		const url = `https://github.com/earendil-works/pi/releases/download/v${version}/${ARCHIVE}`;
		const response = await fetch(url, {
			signal: AbortSignal.timeout(300_000),
		});
		if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
		// Another run may be writing this cache: only a checked file gets the name.
		const part = `${archive}.${randomUUID()}.part`;
		try {
			fs.writeFileSync(part, Buffer.from(await response.arrayBuffer()));
			const got = sha256Of(part);
			if (got !== sha256)
				throw new Error(`checksum mismatch for ${url}: ${got}`);
			fs.renameSync(part, archive);
		} finally {
			fs.rmSync(part, { force: true });
		}
	}
	const unpacked = fs.mkdtempSync(path.join(scratch, "pi-"));
	execFileSync("tar", ["-xzf", archive, "-C", unpacked], { cwd: scratch });
	return path.join(unpacked, "pi", "pi");
}

/** A PATH with what a shell session needs and no Node, npm, Bun or shim. */
function pathWithoutNode(scratch) {
	const bin = path.join(scratch, "no-node-bin");
	fs.mkdirSync(bin);
	for (const name of ["sh", "bash", "git", "env", "cat", "ls", "uname"]) {
		const found = (process.env.PATH ?? "")
			.split(path.delimiter)
			.map((dir) => path.join(dir, name))
			.find((file) => fs.existsSync(file));
		if (!found) throw new Error(`${name} is not on PATH`);
		fs.symlinkSync(found, path.join(bin, name));
	}
	return bin;
}

/** Processes whose command line or folder still names `dir`, ours by construction. */
function processesUnder(dir) {
	const found = [];
	for (const pid of fs.readdirSync("/proc").filter((n) => /^\d+$/.test(n))) {
		if (Number(pid) === process.pid) continue;
		try {
			const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
			const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
			if (cmd.includes(dir) || cwd.startsWith(dir))
				found.push({ pid: Number(pid), cmd: cmd.split("\0")[0] });
		} catch {
			// gone, or not ours to read
		}
	}
	return found;
}

const PROJECT_FILES = {
	"package.json":
		'{"name":"standalone-probe","type":"module","private":true}\n',
	"tsconfig.json": '{"compilerOptions":{"strict":true},"include":["*.ts"]}\n',
	".stylelintrc.json": '{"rules":{"color-no-invalid-hex":true}}\n',
	".gitignore": "node_modules\n",
	"index.ts": "export function one(): number {\n\treturn 1;\n}\n",
	"two.ts":
		'import { one } from "./index.js";\nexport const two = one() + 1;\n',
};

const MARKDOWN_BAD = "# Title\n\n\n\nbody\n";
const write = (file, content) => ({
	name: "write",
	args: { path: file, content },
});
const bash = (command) => ({ name: "bash", args: { command } });

/** Waits: `until(log)` polls latency.log before the next tool call is sent. */
const runnerRow = (runnerId, file) => ({
	what: `the ${runnerId} row for ${file}`,
	until: (log) =>
		log.some(
			(r) =>
				r.type === "runner" &&
				r.runnerId === runnerId &&
				String(r.filePath).endsWith(file),
		),
});
const phaseRow = (phase, match = () => true) => ({
	what: `${phase} in latency.log`,
	until: (log) => log.some((r) => r.phase === phase && match(r)),
});
const typescriptUp = phaseRow(
	"lsp_server_spawned",
	(r) => r.metadata?.serverId === "typescript",
);

const EDIT_STEPS = [
	{ id: "md", call: write("doc.md", MARKDOWN_BAD), before: typescriptUp },
	{
		id: "css",
		call: write("style.css", "a { color: #ggg; }\n"),
		before: runnerRow("markdownlint", "doc.md"),
	},
	{
		id: "ts",
		call: write("bad.ts", 'export const n: number = "text";\n'),
		before: runnerRow("stylelint", "style.css"),
	},
	// A source edit at the end of the turn makes pi-lens build its code graph.
	{
		id: "graph",
		call: write(
			"index.ts",
			"export function one(): number {\n\treturn 2;\n}\n",
		),
		before: runnerRow("lsp", "bad.ts"),
	},
];

const COMMIT_STEPS = [
	{ id: "warm", call: write("warm.md", "# Title\n\nbody\n") },
	{
		id: "clean",
		call: write("clean.md", "# Title\n\nbody\n"),
		before: runnerRow("markdownlint", "warm.md"),
	},
	{
		id: "commitClean",
		call: bash("git add clean.md && git commit -qm clean"),
		before: runnerRow("markdownlint", "clean.md"),
	},
	{ id: "broken", call: write("broken.md", MARKDOWN_BAD) },
	{
		id: "commitBroken",
		call: bash("git add broken.md && git commit -qm broken"),
		before: runnerRow("markdownlint", "broken.md"),
	},
];

/** Tool calls only there so that pi-lens installs what the checks need. */
const PROVISION_STEPS = EDIT_STEPS.map((s) => ({ id: s.id, call: s.call }));

/**
 * One pi session in its own home, data dir, agent dir, project and temp dir.
 * Returns the evidence scripts/lib/standalone-pi-rows.mjs judges.
 */
async function session(name, run, options) {
	const root = path.join(run.scratch, name);
	const project = path.join(root, "project");
	const home = path.join(root, "home");
	const lensHome = path.join(root, "lens-home");
	const tmp = path.join(root, "tmp");
	const pins = scratchHomeEnv(home, lensHome);
	for (const dir of [
		project,
		path.join(home, ".pi-lens"),
		// opengrep exits 2 when this names a missing folder.
		pins.XDG_CONFIG_HOME,
		lensHome,
		tmp,
	])
		fs.mkdirSync(dir, { recursive: true });
	for (const [file, content] of Object.entries(PROJECT_FILES))
		fs.writeFileSync(path.join(project, file), content);
	fs.cpSync(run.modules, path.join(project, "node_modules"), {
		recursive: true,
		verbatimSymlinks: true,
	});
	// A tool that did not install is the rows' finding, not a crash here.
	for (const from of [options.npmTools, options.binaries])
		if (from && fs.existsSync(from))
			fs.cpSync(from, path.join(lensHome, path.basename(from)), {
				recursive: true,
				verbatimSymlinks: true,
			});
	const config = path.join(home, ".pi-lens", "config.json");
	fs.writeFileSync(
		config,
		'{"guard":{"enabled":true},"warningsAsErrors":{"enabled":true}}\n',
	);
	const env = {
		...process.env,
		...pins,
		PILENS_DATA_DIR: lensHome,
		PI_LENS_CONFIG_PATH: config,
		PI_CODING_AGENT_DIR: path.join(root, "agent"),
		TMPDIR: tmp,
		PI_OFFLINE: "1",
		PI_SKIP_VERSION_CHECK: "1",
		STANDALONE_HOST_FILE: path.join(root, "host.json"),
		...(options.path ? { PATH: options.path } : {}),
	};
	delete env.VITEST;
	if (env.NODE_ENV === "test") delete env.NODE_ENV;
	for (const args of [
		["init", "-q"],
		["config", "user.name", "pi-lens smoke"],
		["config", "user.email", "smoke@pi-lens.test"],
		["add", "."],
		["commit", "-qm", "init"],
	])
		gitExecFileSync(args, { cwd: project, env });

	const log = () => {
		try {
			return parseNdjsonEntries(
				fs.readFileSync(path.join(lensHome, "latency.log"), "utf8"),
			);
		} catch {
			return [];
		}
	};
	const evidence = {
		commands: [],
		notices: [],
		steps: {},
		timeouts: [],
		latency: [],
		leftovers: [],
		expectedNotices: options.expectedNotices ?? [],
	};
	const waitFor = async (wait, ms) => {
		const deadline = Date.now() + ms;
		while (!wait.until(log())) {
			if (pi.exited || Date.now() > deadline) {
				evidence.timeouts.push(`timed out waiting for ${wait.what} (${ms}ms)`);
				return;
			}
			await new Promise((r) => setTimeout(r, 100));
		}
	};
	let next = 0;
	const issued = new Map();
	const provider = await startFakeProvider(async (body) => {
		const messages = body.messages ?? [];
		// What pi told the model after a call's own result.
		for (const [id, at] of issued)
			if (evidence.steps[id])
				evidence.steps[id].later = JSON.stringify(messages.slice(at + 1));
		const step = options.steps[next++];
		if (!step) return { content: "done" };
		if (step.before) await waitFor(step.before, 40_000);
		issued.set(step.id, messages.length);
		return { toolCall: step.call };
	});
	writeAgentDir(env.PI_CODING_AGENT_DIR, provider.port, false);
	const pi = startRpcSession(run.piBin, {
		args: [
			"--mode",
			"rpc",
			"--no-session",
			"-e",
			run.extension,
			"-e",
			run.hostProbe,
		],
		cwd: project,
		env,
	});
	let ran = 0;
	pi.onMessage((m) => {
		if (m.type !== "tool_execution_end") return;
		const step = options.steps[ran++];
		if (step)
			evidence.steps[step.id] = {
				text: (m.result?.content ?? []).map((c) => c.text ?? "").join(""),
				isError: m.isError === true,
				later: "",
			};
	});
	pi.onMessage((m) => {
		if (m.type === "extension_ui_request" && m.method === "notify")
			evidence.notices.push(String(m.message));
	});
	let ended = 0;
	pi.onMessage((m) => {
		// Pi can go on after `agent_end` (a retry, a queued message); this one is last.
		if (m.type === "agent_settled") ended++;
	});
	const deadline = Date.now() + SESSION_TIMEOUT_MS;
	const until = async (what, probe) => {
		while (!probe()) {
			if (pi.exited || Date.now() > deadline) {
				evidence.timeouts.push(`timed out waiting for ${what}`);
				return false;
			}
			await new Promise((r) => setTimeout(r, 100));
		}
		return true;
	};
	try {
		pi.send({ id: "cmds", type: "get_commands" });
		await until("get_commands", () => pi.commandsResponse);
		evidence.commands = (pi.commandsResponse?.data?.commands ?? []).map((c) =>
			String(c.name),
		);
		pi.send({ id: "p1", type: "prompt", message: "go" });
		await until("the scripted turn to end", () => ended >= 1);
		// Findings held for the end of a turn reach the model with the next one.
		pi.send({ id: "p2", type: "prompt", message: "continue" });
		await until("the second turn to end", () => ended >= 2);
		for (const wait of options.after ?? []) await waitFor(wait, 30_000);
	} finally {
		if (pi.exited)
			evidence.exitedEarly = `code ${pi.exited.code}, signal ${pi.exited.signal}`;
		evidence.turnsEnded = ended;
		pi.child.stdin.end();
		for (let waited = 0; !pi.exited && waited < 8000; waited += 50)
			await new Promise((r) => setTimeout(r, 50));
		pi.kill();
		provider.server.close();
		provider.server.closeAllConnections();
	}
	// A language server pi ended takes a moment to leave.
	let left = processesUnder(root);
	for (let waited = 0; left.length && waited < 5000; waited += 100) {
		await new Promise((r) => setTimeout(r, 100));
		left = processesUnder(root);
	}
	for (const { pid } of left) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	}
	evidence.leftovers = left.map((p) => p.cmd);
	evidence.latency = log();
	try {
		Object.assign(
			evidence,
			JSON.parse(fs.readFileSync(env.STANDALONE_HOST_FILE, "utf8")),
		);
	} catch {
		// no host file: `isStandaloneHost` refuses it
	}
	evidence.lensHome = lensHome;
	evidence.failures = pi.failures;
	evidence.stderr = pi.stderrTail.join("").slice(-1500);
	return evidence;
}

/** A second extension that records what the host says of itself. */
const HOST_PROBE = `import { writeFileSync } from "node:fs";
export default function () {
	writeFileSync(
		process.env.STANDALONE_HOST_FILE,
		JSON.stringify({ execPath: process.execPath, bun: process.versions.bun }),
	);
}
`;

export async function run({ extension = REPO, keep = false } = {}) {
	if (process.platform !== "linux" || process.arch !== "x64") {
		console.log("FAIL: the pinned release is Linux x64 only");
		return 1;
	}
	const began = Date.now();
	const pin = pinnedRelease(
		fs.readFileSync(
			path.join(REPO, ".github", "workflows", "install-smoke.yml"),
			"utf8",
		),
	);
	const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "standalone-pi-run-"));
	console.log(`scratch: ${scratch}`);
	const cleanup = () => {
		for (const { pid } of processesUnder(scratch)) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
		if (!keep)
			fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
	};
	const stop = (signal) => {
		cleanup();
		process.exit(128 + os.constants.signals[signal]);
	};
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	try {
		return await runRows({ scratch, pin, extension, began });
	} finally {
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
		cleanup();
	}
}

async function runRows({ scratch, pin, extension, began }) {
	const piBin = await standalonePi(pin, scratch);
	const template = path.join(scratch, "template");
	fs.mkdirSync(template);
	execFileSync(
		"npm",
		["install", "--no-audit", "--no-fund", "--ignore-scripts", ...PROJECT_DEPS],
		{
			cwd: template,
			stdio: "ignore",
			timeout: 300_000,
			env: {
				...process.env,
				...scratchHomeEnv(path.join(scratch, "home")),
				npm_config_cache: path.join(scratch, "npm-cache"),
			},
		},
	);
	const hostProbe = path.join(scratch, "host-probe.mjs");
	fs.writeFileSync(hostProbe, HOST_PROBE);
	const context = {
		scratch,
		piBin,
		extension: path.resolve(extension),
		hostProbe,
		modules: path.join(template, "node_modules"),
	};
	console.log(
		`pi ${pin.version} standalone, pi-lens from ${context.extension} (downloads ${Math.round((Date.now() - began) / 1000)}s)`,
	);
	const rowsBegan = Date.now();

	const provision = await session("provision", context, {
		steps: PROVISION_STEPS,
		after: [
			{
				what: "the managed tools",
				until: () =>
					EXPECTED_TOOLS.every((t) =>
						fs.existsSync(
							path.join(
								scratch,
								"provision",
								"lens-home",
								"tools",
								"node_modules",
								".bin",
								t,
							),
						),
					),
			},
			{
				what: "the downloaded scanners",
				until: () =>
					EXPECTED_BINARIES.every((t) =>
						fs.existsSync(
							path.join(scratch, "provision", "lens-home", "bin", t),
						),
					),
			},
		],
	});
	if (!isStandaloneHost(provision)) {
		console.log(
			`FAIL: the host is not the standalone pi: execPath=${provision.execPath} bun=${provision.bun}\n${provision.stderr}`,
		);
		return 1;
	}
	console.log(`host: execPath=${provision.execPath} bun=${provision.bun}`);
	const installed = path.join(
		provision.lensHome,
		"tools",
		"node_modules",
		".bin",
	);
	provision.expectedTools = EXPECTED_TOOLS;
	provision.installedTools = fs.existsSync(installed)
		? fs.readdirSync(installed)
		: [];

	// Why a download did not happen (#4909: the rows say only "never answered").
	const sessionLog = path.join(provision.lensHome, "sessionstart.log");
	if (provision.timeouts.length && fs.existsSync(sessionLog))
		provision.timeouts.push(
			...fs
				.readFileSync(sessionLog, "utf8")
				.split("\n")
				.filter((line) => line.includes("] github-install ")),
		);

	const noNode = pathWithoutNode(scratch);
	const npmTools = path.join(provision.lensHome, "tools");
	const binaries = path.join(provision.lensHome, "bin");
	const expectedNotices = [`warning notice: ${NODE_GONE}`];
	const plan = [
		[
			"edits",
			{
				npmTools,
				binaries,
				steps: EDIT_STEPS,
				after: [
					phaseRow("review_graph_persist"),
					phaseRow("project_snapshot_persist"),
				],
			},
		],
		["commit", { npmTools, binaries, steps: COMMIT_STEPS }],
		[
			"no-node-fresh",
			{ binaries, path: noNode, steps: PROVISION_STEPS, expectedNotices },
		],
		[
			"no-node-installed",
			{
				npmTools,
				binaries,
				path: noNode,
				steps: PROVISION_STEPS,
				expectedNotices,
			},
		],
	];
	const sessions = { provision };
	const workers = Array.from({ length: 3 }, async () => {
		for (let job = plan.shift(); job; job = plan.shift()) {
			const [name, options] = job;
			try {
				sessions[name] = await session(name, context, options);
			} catch (err) {
				sessions[name] = { error: String(err?.stack ?? err) };
			}
		}
	});
	await Promise.all(workers);

	const { results, code } = judgeRun(sessions);
	for (const r of results)
		console.log(
			`${r.status.toUpperCase().padEnd(12)} ${r.id}${r.detail ? `: ${r.detail}` : ""}`,
		);
	for (const [name, evidence] of Object.entries(sessions)) {
		for (const line of evidence.timeouts ?? [])
			console.log(`note (${name}): ${line}`);
	}
	console.log(`rows took ${Math.round((Date.now() - rowsBegan) / 1000)}s`);
	return code;
}

if (isMainModule(import.meta.url)) {
	const args = process.argv.slice(2);
	const keep = args.includes("--keep");
	const [flag, extension, ...rest] = args.filter((a) => a !== "--keep");
	if (flag && (flag !== "--extension" || !extension || rest.length)) {
		console.log("usage: standalone-pi-smoke.mjs [--extension <dir>] [--keep]");
		process.exit(2);
	}
	run({ extension, keep }).then(
		(code) => process.exit(code),
		(err) => {
			console.log(`ERROR: ${err?.stack || err}`);
			process.exit(1);
		},
	);
}
