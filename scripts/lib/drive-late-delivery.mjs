// #6475 (#6171 R4): what the agent finally reads when a language-server answer
// arrives late. pi's own AgentSession runs the built extension (dist/index.js)
// with a scripted model, so the hooks, their order and the transcript are
// production's; only the model is scripted and the language server is real. A
// recording host lost: it would restate pi's hook order and its entry handling,
// which is the wiring under test.
//
// One child process per attempt: the extension owns process-wide singletons
// (LSP service, latency log) that the harness's own copy already holds.
import { isMainModule } from "./is-main-module.mjs";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const RESULT_PREFIX = "LATE_DELIVERY_RESULT ";
const HOST = "@earendil-works/pi-coding-agent";

/** The `CLEAN` line of `clients/pipeline.ts` `buildAllClearOutput`. */
const CLEAN_MARK = "✓ ";
/** The commit gate's own prefix (`clients/git-guard.ts`). */
export const GATE_BLOCK = "COMMIT BLOCKED (--lens-guard)";
/** `findingMessage` / `lateFindingsMessage` custom types. */
const TURN_END_TYPE = "pilens:finding";
const SETTLE_TYPE = "late-auxiliary-findings";
/** The tool a hint or info row asks through, after the last turn. */
const ASK_TOOL = "lens_diagnostics";

/** The budget of one attempt's child, over its two waits. */
export const LATE_ATTEMPT_TIMEOUT_MS = 90_000;
/** How long the scripted model "thinks" while a late answer arrives. */
export const LATE_WAIT_MS = 3_000;
/** Turns after the first one that may still deliver a late answer. */
const LATE_EXTRA_TURNS = 3;

const oneLine = (text) =>
	String(text ?? "")
		.replace(/\s+/g, " ")
		.trim();

const textOf = (content) =>
	typeof content === "string"
		? content
		: (content ?? [])
				.map((block) => (block?.type === "text" ? block.text : ""))
				.join("\n");

/** How the turn end's summary opens its list of rules. */
const TOP_RULES = "Top rules: ";

/** The most held-back notes a "cannot tell" line is looked for with. */
const MAX_HELD_NOTES = 100;

/**
 * Whether `text` announces held-back notes, in either form of its owner,
 * `unknownNewnessLine` (`clients/transcript-delivery.ts`). A build without the
 * owner announces nothing, so the warning stays unaccounted for.
 */
function countsNotes(text, unknownLine) {
	if (!unknownLine) return false;
	for (let n = 1; n <= MAX_HELD_NOTES; n++)
		for (const more of [true, false])
			if (String(text).includes(unknownLine(n, more))) return true;
	return false;
}

/**
 * Whether `text` is the turn end's code-quality summary and counts this rule
 * (`formatCodeQualityWarningsAdvisory`, `clients/code-quality-warnings.ts`):
 * a `Top rules:` row of `<tool>:<rule>×<count>` entries.
 */
function summarizesRule(text, code) {
	if (!code) return false;
	return String(text)
		.split("\n")
		.filter((row) => row.startsWith(TOP_RULES))
		.flatMap((row) => row.slice(TOP_RULES.length).split(", "))
		.some((entry) => {
			const rule = entry.slice(0, entry.lastIndexOf("×"));
			return rule === code || rule.endsWith(`:${code}`);
		});
}

/**
 * Judge one attempt's record by the finding's own severity. An error (the
 * default) is named once and holds the commit gate. A warning is named once, or
 * counted under its rule in the turn end's summary, or, where pi-lens cannot
 * tell the file is new, counted in the announced "cannot tell" line. A hint or
 * info owes nothing inline, but the agent must find it when it asks: the answer
 * of `lens_diagnostics mode=all` (what the session already holds, no new server
 * request) must hold it. `inline` is a named third state: the answer was in
 * the write's own result, so nothing about late delivery was observed.
 * `dependent` (#6745): the finding is on an importer of the edited file. A row
 * where no answer was still owed at turn end saw nothing late, so it fails.
 */
export function judgeLateDelivery(
	record,
	{
		wanted,
		file,
		severity = "error",
		code,
		newFile = true,
		unknownLine,
		mayBlock = true,
		dependent = false,
	},
) {
	if (record.failure)
		return { state: "fail", detail: record.failure, faults: [record.failure] };
	const has = (text) =>
		oneLine(text).includes(oneLine(wanted)) && String(text).includes(file);
	// The asked answer is not something the agent was told.
	const carriers = record.messages.filter(
		(m) =>
			m.role !== "assistant" &&
			m.tool !== "bash" &&
			m.tool !== ASK_TOOL &&
			has(m.text),
	);
	const faults = [];
	if (carriers.some((m) => m.tool === "write" || m.tool === "edit"))
		return { state: "inline", detail: "arrived inline", faults };
	if (dependent && !record.turnEndWaited)
		faults.push("turn end was owed no answer, so nothing here was late");
	const owesNothing = severity === "hint" || severity === "info";
	// A count stands in for the name only of a warning, and only where pi-lens
	// cannot tell the file is new.
	const lesser = severity === "warning" && carriers.length === 0;
	const summarized = lesser
		? record.messages.find(
				(m) => m.customType === TURN_END_TYPE && summarizesRule(m.text, code),
			)
		: undefined;
	const counted =
		lesser && !summarized
			? record.messages.find(
					(m) =>
						m.role !== "assistant" &&
						m.tool !== "bash" &&
						m.text.includes(file) &&
						countsNotes(m.text, unknownLine),
				)
			: undefined;
	if (carriers.length === 0 && !owesNothing && !summarized) {
		if (!counted) faults.push("lost: no message holds the finding");
		else if (newFile)
			faults.push("counted as unknown, not named, although the file is new");
	}
	const answer = owesNothing
		? record.messages.findLast((m) => m.tool === ASK_TOOL)?.text
		: undefined;
	if (owesNothing && !(answer !== undefined && has(answer)))
		faults.push(
			answer === undefined
				? `${ASK_TOOL} gave no answer`
				: `${ASK_TOOL} does not hold the finding: ${String(answer).split("\n")[0].slice(0, 160)}`,
		);
	if (carriers.length > 1)
		faults.push(
			`told ${carriers.length} times, in ${carriers.map((m) => m.customType ?? m.tool).join(" + ")}`,
		);
	// Only from the edit on: a warm-up's clean line was true when it was said.
	const from = record.messages.findLastIndex((m) => m.text === "edit");
	// Through the arrival: a count may sit beside a clean line.
	const arrived = carriers[0] ?? summarized ?? counted;
	const before = record.messages.slice(
		from + 1,
		arrived ? record.messages.indexOf(arrived) + 1 : undefined,
	);
	// A hint is owed nothing, so a clean line about it is no fault.
	const clean = (owesNothing ? [] : before)
		.map((m) => m.text)
		.find((text) =>
			String(text)
				.split("\n")
				.some((row) => row.startsWith(CLEAN_MARK) && row.includes(" clean ")),
		);
	if (clean)
		faults.push(
			`said clean before it arrived: ${oneLine(clean).slice(0, 120)}`,
		);
	const surface = carriers[0]?.customType;
	// The settle is turn end's backstop: legitimate only when turn end ran and
	// kept waiting for this answer.
	if (surface === SETTLE_TYPE && !record.turnEndWaited)
		faults.push(
			"delivered by the settle: turn end did not read the late answer",
		);
	if (
		surface !== undefined &&
		surface !== TURN_END_TYPE &&
		surface !== SETTLE_TYPE
	)
		faults.push(`delivered by an unknown surface ${surface}`);
	// An error holds the gate, unless its helper server is only advisory in this
	// project; a lesser finding only when pi-lens itself told it as a blocker.
	const expectGate =
		(severity === "error" && mayBlock) ||
		carriers.some((m) => m.blocking === true);
	if (carriers.length > 0 && expectGate && !record.gate?.includes(GATE_BLOCK))
		faults.push(
			"the commit gate let a commit through after the error was told",
		);
	return faults.length > 0
		? { state: "fail", detail: faults.join("; "), faults }
		: {
				state: "pass",
				detail: passDetail(surface, summarized, counted),
				faults,
			};
}

function passDetail(surface, summarized, counted) {
	if (surface !== undefined) return `delivered once by ${surface}`;
	if (summarized) return "counted under its rule in the turn-end summary";
	return counted
		? "counted in the cannot-tell-newness line"
		: `held in the ${ASK_TOOL} answer`;
}

/**
 * Deny every dispatch runner but `lsp`, so the only source of a finding is the
 * language server: a linter or CLI twin answers inline and would hide the
 * server's late answer.
 */
async function lspRunnerOnly(repoRoot, workspace) {
	const { registerDefaultRunners } = await import(
		pathToFileURL(
			path.join(repoRoot, "dist", "clients", "dispatch", "runners", "index.js"),
		).href
	);
	const ids = [];
	registerDefaultRunners({ register: (runner) => ids.push(runner.id) });
	const configPath = path.join(workspace, ".pi-lens.json");
	const config = fs.existsSync(configPath)
		? JSON.parse(fs.readFileSync(configPath, "utf8"))
		: {};
	config.dispatch = { disabledRunners: ids.filter((id) => id !== "lsp") };
	fs.writeFileSync(configPath, JSON.stringify(config));
}

/** Freezing a server needs SIGSTOP and the process tree under /proc. */
export const canFreeze = () =>
	process.platform === "linux" && fs.existsSync("/proc/self/task");

/**
 * Run the attempts for one server: the natural one (a cold server in a fresh
 * session), then, only when that answer came inline, one whose server is frozen
 * (SIGSTOP on the real process) while the write is answered.
 *
 * With `dependent` (a workspace-relative importer of `file`, #6745) the finding
 * is the importer's: only the frozen attempt runs, and the server stays frozen
 * until the edit's turn has ended, because the cascade reads it before that.
 */
export async function driveLateDelivery({
	repoRoot,
	workspace,
	file,
	dirtyText,
	cleanText,
	wanted,
	severity,
	code,
	auxiliaryServerId,
	flags = [],
	dependent,
	prepare,
	run = runChild,
	freeze = canFreeze(),
}) {
	const attempts = [];
	for (const mode of dependent ? ["frozen"] : ["natural", "frozen"]) {
		if (mode === "frozen" && !freeze) {
			return {
				state: "skip",
				detail:
					(dependent ? "" : "natural: arrived inline; ") +
					"frozen: needs SIGSTOP and /proc on this platform",
				attempts,
			};
		}
		const fresh = prepare ? await prepare() : { workspace, file };
		try {
			await lspRunnerOnly(repoRoot, fresh.workspace);
			// The agent's write creates the file, so pi-lens can tell that all of
			// it is new. The frozen attempt needs it to warm the server.
			if (mode === "natural") fs.rmSync(fresh.file, { force: true });
			else fs.writeFileSync(fresh.file, cleanText ?? "");
			const record = await run({
				repoRoot,
				workspace: fresh.workspace,
				file: fresh.file,
				dirtyText,
				mode,
				wanted,
				severity,
				flags,
				dependent,
			});
			const judged = judgeLateDelivery(record, {
				wanted,
				file: path.basename(dependent ?? fresh.file),
				dependent: dependent !== undefined,
				severity,
				code,
				unknownLine: await unknownLineOf(repoRoot),
				mayBlock: await mayBlock(repoRoot, auxiliaryServerId, fresh.workspace),
			});
			attempts.push({ mode, ...judged, record });
			if (judged.state !== "inline") break;
		} finally {
			fs.rmSync(agentDirOf(fresh.workspace), { recursive: true, force: true });
			await fresh.cleanup?.();
		}
	}
	const last = attempts.at(-1);
	return {
		state: last.state,
		detail: attempts.map((a) => `${a.mode}: ${a.detail}`).join("; "),
		attempts,
	};
}

async function unknownLineOf(repoRoot) {
	const built = path.join(
		repoRoot,
		"dist",
		"clients",
		"transcript-delivery.js",
	);
	if (!fs.existsSync(built)) return undefined;
	return (await import(pathToFileURL(built).href)).unknownNewnessLine;
}

/**
 * Whether this helper server's errors may block in this project: production's
 * own `allowBlocking` (`clients/dispatch/auxiliary-lsp.ts`). A server without a
 * profile is a primary, and its errors block.
 */
async function mayBlock(repoRoot, serverId, workspace) {
	const built = path.join(
		repoRoot,
		"dist",
		"clients",
		"dispatch",
		"auxiliary-lsp.js",
	);
	if (!serverId || !fs.existsSync(built)) return true;
	const { AUXILIARY_LSP_PROFILES } = await import(pathToFileURL(built).href);
	const profile = AUXILIARY_LSP_PROFILES.find((p) => p.serverId === serverId);
	return profile ? (profile.allowBlocking?.(workspace) ?? false) : true;
}

/** Where the child keeps its pi agent files: beside the workspace. */
const agentDirOf = (workspace) => `${workspace}-agent`;

/**
 * The child's record from what it printed. A child that printed its record and
 * then failed or hung on its way out is a failed attempt too.
 */
export function readChildResult(error, stdout, stderr) {
	const line = String(stdout)
		.split("\n")
		.find((row) => row.startsWith(RESULT_PREFIX));
	const record = line
		? JSON.parse(line.slice(RESULT_PREFIX.length))
		: { messages: [] };
	if (line && !error) return record;
	const why = error?.signal ?? error?.code ?? "exit 0";
	const what = line ? "failed after the result" : "no result line";
	return {
		...record,
		failure: `${what} (${why}) ${String(stderr).slice(-400)}`,
	};
}

function runChild(input) {
	return new Promise((resolve) => {
		const child = execFile(
			process.execPath,
			[SELF, "--child"],
			{
				maxBuffer: 16 * 1024 * 1024,
				timeout: LATE_ATTEMPT_TIMEOUT_MS,
				env: {
					...process.env,
					PI_LENS_STARTUP_MODE: "quick",
					PI_LENS_COLD_START_QUICK: "0",
				},
			},
			(error, stdout, stderr) =>
				resolve(readChildResult(error, stdout, stderr)),
		);
		child.stdin.end(JSON.stringify(input));
	});
}

// --- the child ---

export function descendants(pid) {
	const found = [];
	let tasks;
	try {
		tasks = fs.readdirSync(`/proc/${pid}/task`);
	} catch {
		// none: the process ended before the walk reached it
		return found;
	}
	for (const task of tasks) {
		let children = "";
		try {
			children = fs.readFileSync(`/proc/${pid}/task/${task}/children`, "utf8");
		} catch {
			continue;
		}
		for (const id of children.split(" ").filter(Boolean)) {
			found.push(Number(id), ...descendants(Number(id)));
		}
	}
	return found;
}

function signalAll(pids, signal) {
	for (const pid of pids) {
		try {
			process.kill(pid, signal);
		} catch {
			// none: the process ended on its own
		}
	}
}

/** Run `work`, then resume every process it stopped, also when it throws. */
export async function thawAfter(work) {
	const frozen = [];
	try {
		return await work(frozen);
	} finally {
		signalAll(frozen, "SIGCONT");
	}
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether turn end's own late-answer read kept a pair waiting. */
function turnEndWaited() {
	const home = process.env.PI_LENS_HOME ?? path.join(os.homedir(), ".pi-lens");
	const rows = ["latency.log.1", "latency.log"].flatMap((name) => {
		const log = path.join(home, name);
		return fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n") : [];
	});
	return rows.some((line) => {
		if (!line.includes("late_auxiliary_findings")) return false;
		try {
			const row = JSON.parse(line);
			const meta = row.metadata ?? {};
			return (
				row.pid === process.pid &&
				(meta.rearmed > 0 || meta.kept > 0 || meta.backlogPending > 0)
			);
		} catch {
			return false;
		}
	});
}

async function childMain() {
	const input = JSON.parse(fs.readFileSync(0, "utf8"));
	const {
		repoRoot,
		workspace,
		file,
		dirtyText,
		mode,
		wanted,
		severity,
		flags,
		dependent,
	} = input;
	const { createRequire } = await import("node:module");
	const require = createRequire(path.join(repoRoot, "package.json"));
	const entryOf = (name) => {
		const dir = path.join(repoRoot, "node_modules", name);
		const manifest = require(path.join(dir, "package.json"));
		return pathToFileURL(
			path.join(dir, manifest.exports?.["."]?.import ?? manifest.main),
		).href;
	};
	const pi = await import(entryOf(HOST));
	const ai = await import(entryOf("@earendil-works/pi-ai"));

	const faux = ai.fauxProvider({
		models: [
			{ id: "faux-1", name: "Faux", contextWindow: 200_000, maxTokens: 4_096 },
		],
	});
	const queue = [];
	const reply = async () => {
		const next = queue.shift();
		if (typeof next === "function") await next();
		else if (next) return next;
		return ai.fauxAssistantMessage(ai.fauxText("done"));
	};
	faux.setResponses(Array.from({ length: 64 }, () => reply));
	const call = (name, args) =>
		ai.fauxAssistantMessage([ai.fauxToolCall(name, args)]);

	const agentDir = agentDirOf(workspace);
	fs.mkdirSync(agentDir, { recursive: true });
	const modelRuntime = await pi.ModelRuntime.create({
		modelsPath: null,
		refreshOnCreate: false,
		authPath: path.join(agentDir, "auth.json"),
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const services = await pi.createAgentSessionServices({
		cwd: workspace,
		agentDir,
		modelRuntime,
		extensionFlagValues: new Map(
			["lens-guard", "no-autofix", "no-autoformat", "no-tests", ...flags].map(
				(flag) => [flag, true],
			),
		),
		resourceLoaderOptions: {
			additionalExtensionPaths: [path.join(repoRoot, "dist", "index.js")],
			noSkills: true,
		},
	});
	const loadErrors = services.resourceLoader.getExtensions().errors;
	if (loadErrors.length > 0)
		throw new Error(`extension load: ${loadErrors.map((e) => e.error)}`);
	const { session } = await pi.createAgentSessionFromServices({
		services,
		sessionManager: pi.SessionManager.inMemory(workspace),
		model: {
			...modelRuntime.getModel("faux", "faux-1"),
			baseUrl: "https://faux.invalid/v1",
		},
	});
	const errors = [];
	await session.bindExtensions({
		onError: (failed) =>
			errors.push(`${failed.event}: ${failed.error ?? failed}`),
	});

	const messages = () =>
		session.messages.map((m) => ({
			role: m.role,
			tool: m.role === "toolResult" ? m.toolName : undefined,
			customType: m.customType,
			blocking: (m.details?.blockers?.length ?? 0) > 0 || undefined,
			text: textOf(m.content),
		}));
	const told = () =>
		messages().some(
			(m) =>
				m.role !== "assistant" &&
				oneLine(m.text).includes(oneLine(wanted)) &&
				m.text.includes(path.basename(dependent ?? file)),
		);

	// Before the parent's kill: a stopped server would outlive this process.
	setTimeout(() => {
		signalAll(descendants(process.pid), "SIGKILL");
		process.exit(1);
	}, LATE_ATTEMPT_TIMEOUT_MS - 5_000).unref();
	await thawAfter(async (frozen) => {
		// The frozen attempt replaces the warmed text with the `edit` tool, so
		// pi-lens knows which lines the agent introduced.
		let warmed;
		const edit = () =>
			mode === "frozen"
				? call("edit", {
						path: file,
						edits: [{ oldText: warmed, newText: dirtyText }],
					})
				: call("write", { path: file, content: dirtyText });
		if (mode === "frozen") {
			// Warm the real server on the clean file, then stop it for the write.
			warmed = fs.readFileSync(file, "utf8") + "\n";
			if (dependent) {
				const importer = path.join(workspace, dependent);
				const content = fs.readFileSync(importer, "utf8") + "\n";
				queue.push(call("write", { path: importer, content }));
			}
			queue.push(call("write", { path: file, content: warmed }));
			await session.prompt("warm");
			await sleep(LATE_WAIT_MS);
			frozen.push(...descendants(process.pid));
			signalAll(frozen, "SIGSTOP");
		}
		queue.push(edit(), async () => {
			if (dependent) return;
			signalAll(frozen, "SIGCONT");
			if (!told()) await sleep(LATE_WAIT_MS);
		});
		await session.prompt("edit");
		if (dependent) signalAll(frozen, "SIGCONT");
		for (let n = 0; n < LATE_EXTRA_TURNS && !told(); n++) {
			queue.push(async () => sleep(LATE_WAIT_MS));
			await session.prompt("continue");
		}
		queue.push(call("bash", { command: "git commit --dry-run -m wip" }));
		await session.prompt("commit");
		await session.prompt("again");
		if (severity === "hint" || severity === "info") {
			queue.push(
				call(ASK_TOOL, {
					mode: "all",
					auxiliary: "full",
					paths: [file],
					severity: "hint",
				}),
			);
			await session.prompt("ask");
		}
	});
	const seen = messages();
	// The extension's shutdown drains its log writers, so the log is whole after.
	await session.extensionRunner.emit({
		type: "session_shutdown",
		reason: "quit",
	});
	const record = {
		messages: seen,
		gate: seen.filter((m) => m.tool === "bash").at(-1)?.text ?? "",
		turnEndWaited: turnEndWaited(),
		errors,
	};
	process.stdout.write(`${RESULT_PREFIX}${JSON.stringify(record)}\n`);
	session.dispose();
	signalAll(descendants(process.pid), "SIGKILL");
	process.exit(0);
}

const invokedDirectly = isMainModule(import.meta.url);
if (invokedDirectly && process.argv.includes("--child")) {
	await childMain();
}
