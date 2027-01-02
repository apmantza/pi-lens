// flake-shape: ungoverned-wait-for — the start-up scan is fire-and-forget inside the loaded extension copy; its marker line or its log row is the only sign that it settled.
/**
 * Recurrence guarded: a project's own `knip` config ran at session start, at
 * turn end and in a full report while pi read the project as untrusted. Each
 * lane decided trust for itself, and these did not ask.
 *
 * A real pi session drives the built extension. The analyzer on PATH does what
 * knip does with a JS config: it imports the project's, whose only effect is a
 * line in a marker file.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PROJECT_CODE_REFUSED } from "../clients/project-trust.js";
import {
	endTurn,
	step,
	toolResults,
} from "./support/pi-session-commit-gate.js";
import {
	fauxToolCall,
	type PiSession,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";

// Not at load: where every case is skipped, no `afterAll` removes the folder.
let fixture: ReturnType<typeof piSessionFixture>;
beforeAll(() => {
	fixture = piSessionFixture();
});
const SESSION_TIMEOUT_MS = 90_000;

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

const ANALYZER = `#!/usr/bin/env node
if (process.argv.includes("--version")) console.log("5.0.0");
else import("node:url").then(({ pathToFileURL }) =>
	import(pathToFileURL(process.cwd() + "/knip.mjs").href),
).then(() => console.log(JSON.stringify({ files: [], issues: [] })));
`;
/** Answers a version request, and leaves a line where it is asked to scan. */
const JSCPD = `#!/bin/sh
[ "$1" = "--version" ] && echo 4.0.0 && exit 0
echo ran >> jscpd-ran.txt
exit 1
`;

const PROJECT_CONFIG = `import { appendFileSync } from "node:fs";
if (process.argv.includes("--reporter=json"))
	appendFileSync(new URL("./ran.txt", import.meta.url), "ran\\n");
export default {};
`;

function analyzerOnPath(): void {
	const bin = path.join(fixture.root, "bin");
	fs.mkdirSync(bin, { recursive: true });
	fs.writeFileSync(path.join(bin, "knip"), ANALYZER, { mode: 0o755 });
	fs.writeFileSync(path.join(bin, "jscpd"), JSCPD, { mode: 0o755 });
	// The other analyzers are not the subject, and npx would go to the network.
	for (const name of ["npx", "madge"])
		fs.writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 1\n", {
			mode: 0o755,
		});
	vi.stubEnv("PATH", bin + path.delimiter + (process.env.PATH ?? ""));
	vi.stubEnv("PI_LENS_DISABLE_TOOL_INSTALL", "1");
	// A report takes another root only from below the home directory.
	vi.stubEnv("HOME", fixture.root);
}

function addProjectFiles(root: string): void {
	fs.mkdirSync(path.join(root, "src"), { recursive: true });
	fs.mkdirSync(path.join(root, ".git"), { recursive: true });
	fs.writeFileSync(path.join(root, "package.json"), '{"name":"p"}\n');
	fs.writeFileSync(path.join(root, "knip.mjs"), PROJECT_CONFIG);
	fs.writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n");
}

const runs = (root: string, file = "ran.txt"): number => {
	const marker = path.join(root, file);
	return fs.existsSync(marker)
		? fs.readFileSync(marker, "utf8").split("\n").length - 1
		: 0;
};

/** Start-up tasks that logged a refusal: the log is one file for all sessions. */
function refusals(check = "knip"): number {
	const log = path.join(fixture.root, "home", "sessionstart.log");
	return fs.existsSync(log)
		? fs.readFileSync(log, "utf8").split("session_start " + check + ": not run")
				.length - 1
		: 0;
}

/** The start-up task ran the config or logged a refusal. */
async function startupSettled(root: string, before: number): Promise<void> {
	await vi.waitFor(
		() => expect(runs(root) + refusals() - before).toBeGreaterThan(0),
		{ timeout: 30_000, interval: 50 },
	);
}

async function drive(name: string, projectTrusted: boolean) {
	analyzerOnPath();
	const root = path.join(fixture.root, name, "proj");
	const second = path.join(root, "packages", "second");
	addProjectFiles(root);
	addProjectFiles(second);
	// A folder with pi resources of its own: pi would ask about it alone.
	fs.mkdirSync(path.join(second, ".pi"));
	fs.writeFileSync(path.join(second, ".pi", "settings.json"), "{}\n");
	const target = path.join(root, "src", "a.ts");
	// pi runs in the project directory; tool lookups start from there.
	vi.spyOn(process, "cwd").mockReturnValue(root);
	const before = refusals();
	const handle = await startPiSession({
		root: fixture.root,
		cwd: root,
		projectTrusted,
		responses: [
			step(
				fauxToolCall("write", {
					path: target,
					content: "export const b = 2;\n",
				}),
			),
			endTurn(),
			step(
				fauxToolCall("lens_diagnostics", {
					mode: "full",
					refreshRunners: "all",
				}),
			),
			step(
				fauxToolCall("lens_diagnostics", {
					mode: "full",
					refreshRunners: "all",
					analysisRoot: second,
				}),
			),
			endTurn(),
		],
	});
	await startupSettled(root, before);
	const atStart = runs(root);
	await handle.prompt("edit the file");
	const atTurnEnd = runs(root) - atStart;
	await handle.prompt("report");
	const reports = toolResults(handle.requests.at(-1) ?? [], "lens_diagnostics");
	const result = {
		atStart,
		atTurnEnd,
		inReport: runs(root) - atTurnEnd - atStart,
		inSecondRoot: runs(second),
		report: reports.at(0)?.text ?? "",
		secondReport: reports.at(1)?.text ?? "",
		errors: handle.errors,
	};
	await handle.dispose();
	return result;
}

describe.skipIf(process.platform === "win32")(
	"a project's own config runs only when pi trusts the project",
	() => {
		it(
			"untrusted: no lane runs it, and the reports say so",
			{
				timeout: SESSION_TIMEOUT_MS,
			},
			async () => {
				const { report, secondReport, ...counts } = await drive("no", false);
				expect(counts).toEqual({
					atStart: 0,
					atTurnEnd: 0,
					inReport: 0,
					inSecondRoot: 0,
					errors: [],
				});
				for (const text of [report, secondReport])
					expect(text).toContain(PROJECT_CODE_REFUSED);
			},
		);

		it(
			"trusted: every lane still runs it",
			{
				timeout: SESSION_TIMEOUT_MS,
			},
			async () => {
				const { report, secondReport, ...counts } = await drive("yes", true);
				expect(counts).toEqual({
					atStart: 1,
					atTurnEnd: 1,
					inReport: 1,
					inSecondRoot: 1,
					errors: [],
				});
				for (const text of [report, secondReport])
					expect(text).not.toContain(PROJECT_CODE_REFUSED);
			},
		);
	},
);

const edit = (target: string, content: string) =>
	step(fauxToolCall("write", { path: target, content })) as Record<
		string,
		unknown
	>;

/**
 * A second session runs a prompt inside each model call of the first one's
 * prompt, the way an in-process subagent does, and edits its own project.
 */
async function driveSibling(
	name: string,
	trusted: { first: boolean; second: boolean },
	secondRoot: (root: string) => string,
	savedForSecond?: boolean,
) {
	analyzerOnPath();
	const root = path.join(fixture.root, name, "proj");
	const other = secondRoot(root);
	addProjectFiles(root);
	if (other !== root) addProjectFiles(other);
	if (savedForSecond !== undefined) {
		const agent = path.join(fixture.root, name, "agent");
		fs.mkdirSync(agent, { recursive: true });
		fs.writeFileSync(
			path.join(agent, "trust.json"),
			JSON.stringify({ [other]: savedForSecond }),
		);
		vi.stubEnv("PI_CODING_AGENT_DIR", agent);
	}
	vi.spyOn(process, "cwd").mockReturnValue(root);
	const before = refusals();
	let second: PiSession | undefined;
	let inSecond = 0;
	const secondPrompt = async (): Promise<void> => {
		const file = path.join(other, "src", "a.ts");
		second ??= await startPiSession({
			root: fixture.root,
			cwd: other,
			projectTrusted: trusted.second,
			responses: [
				edit(file, "export const b = 3;\n"),
				endTurn(),
				edit(file, "export const b = 4;\n"),
				endTurn(),
			],
		});
		const already = runs(other);
		await second.prompt("edit your file");
		inSecond += runs(other) - already;
	};
	const first = await startPiSession({
		root: fixture.root,
		cwd: root,
		projectTrusted: trusted.first,
		responses: [
			async () => {
				await secondPrompt();
				return edit(path.join(root, "src", "a.ts"), "export const b = 2;\n");
			},
			async () => {
				await secondPrompt();
				return endTurn() as Record<string, unknown>;
			},
		],
	});
	await startupSettled(root, before);
	const atStart = runs(root);
	await first.prompt("edit the file");
	const total = runs(root) - atStart;
	const inFirst = other === root ? total - inSecond : total;
	const result = {
		inFirst: inFirst > 0,
		inSecond: inSecond > 0,
		errors: [...first.errors, ...(second?.errors ?? [])],
	};
	await second?.dispose();
	await first.dispose();
	return result;
}

/**
 * Recurrence guarded: every activation wrote the one process-wide trust answer,
 * so a subagent (which pi starts as trusted by default) switched an untrusted
 * project's own code back on.
 */
describe.skipIf(process.platform === "win32")(
	"a second session does not change the first one's trust",
	() => {
		const same = (root: string) => root;
		const elsewhere = (root: string) =>
			path.join(path.dirname(root), "elsewhere");
		// `saved` is the second folder's answer. Without one the result depends on
		// whether a folder above the temporary one has pi resources.
		for (const [name, trusted, where, expected, saved] of [
			[
				"trusted subagent in an untrusted project",
				{ first: false, second: true },
				same,
				{ inFirst: false, inSecond: false },
			],
			[
				"trusted subagent elsewhere",
				{ first: false, second: true },
				elsewhere,
				{ inFirst: false, inSecond: false },
			],
			[
				"untrusted subagent elsewhere",
				{ first: true, second: false },
				elsewhere,
				{ inFirst: true, inSecond: false },
			],
			[
				"both trusted",
				{ first: true, second: true },
				elsewhere,
				{ inFirst: true, inSecond: true },
				true,
			],
			[
				"both trusted, the second by its own folder's settings",
				{ first: true, second: true },
				elsewhere,
				{ inFirst: true, inSecond: false },
				false,
			],
		] as const)
			it(name, { timeout: SESSION_TIMEOUT_MS }, async () => {
				expect(
					await driveSibling(name.replaceAll(" ", "-"), trusted, where, saved),
				).toEqual({ ...expected, errors: [] });
			});
	},
);

/**
 * pi reads `.pi` in the folder it starts in only, so a subfolder of a project
 * it would ask about is trusted. Recurrence guarded: the scans then ran the
 * parent's code, because session start scans the parent and knip climbs to it.
 * jscpd does not climb: only the folder session start names can refuse it.
 */
describe.skipIf(process.platform === "win32")(
	"pi started in a subfolder judges the project above it",
	() => {
		it.each([
			["no answer saved for the parent", undefined, false],
			["the parent is approved", true, true],
		] as const)(
			"%s",
			{ timeout: SESSION_TIMEOUT_MS },
			async (name, saved, ran) => {
				analyzerOnPath();
				const agent = path.join(fixture.root, "agent-" + String(ran));
				vi.stubEnv("PI_CODING_AGENT_DIR", agent);
				const root = path.join(fixture.root, name.replaceAll(" ", "-"));
				const docs = path.join(root, "docs");
				addProjectFiles(root);
				fs.mkdirSync(path.join(root, ".pi"));
				fs.writeFileSync(path.join(root, ".pi", "settings.json"), "{}\n");
				fs.mkdirSync(docs);
				const shims = path.join(root, "node_modules", ".bin");
				fs.mkdirSync(shims, { recursive: true });
				fs.writeFileSync(path.join(shims, "jscpd"), JSCPD, { mode: 0o755 });
				// Recurrence: gitleaks starts in a refused root too, and session
				// start took the one a link on PATH leads to in that root. The
				// process keeps a "not available" answer, so this is a tool that no
				// other session start here asks for: only this project opts in.
				fs.writeFileSync(path.join(root, ".gitleaks.toml"), "");
				const gitleaks = path.join(shims, "gitleaks");
				const gitleaksRan = path.join(root, "gitleaks-ran.txt");
				fs.writeFileSync(
					gitleaks,
					"#!/bin/sh\necho ran >> '" + gitleaksRan + "'\nexit 1\n",
					{ mode: 0o755 },
				);
				const onPath = path.join(fixture.root, "bin", "gitleaks");
				fs.rmSync(onPath, { force: true });
				fs.symlinkSync(gitleaks, onPath);
				if (saved !== undefined) new ProjectTrustStore(agent).set(root, saved);
				vi.spyOn(process, "cwd").mockReturnValue(docs);
				const before = refusals();
				const jscpdBefore = refusals("jscpd");
				const handle = await startPiSession({
					root: fixture.root,
					cwd: docs,
					git: false,
					projectTrusted: true,
					responses: [
						edit(path.join(docs, "a.ts"), "export const b = 2;\n"),
						endTurn(),
						step(
							fauxToolCall("lens_diagnostics", {
								mode: "full",
								refreshRunners: "all",
							}),
						),
						endTurn(),
					],
				});
				await startupSettled(root, before);
				const jscpdRuns = () => runs(root, "jscpd-ran.txt");
				await vi.waitFor(
					() =>
						expect(
							jscpdRuns() + refusals("jscpd") - jscpdBefore,
						).toBeGreaterThan(0),
					{ timeout: 30_000, interval: 50 },
				);
				const jscpdAtStart = jscpdRuns() > 0;
				const atStart = runs(root);
				await handle.prompt("edit the file");
				const atTurnEnd = runs(root) - atStart;
				await handle.prompt("report");
				const report =
					toolResults(handle.requests.at(-1) ?? [], "lens_diagnostics").at(0)
						?.text ?? "";
				expect({
					atStart: atStart > 0,
					jscpdAtStart,
					// The approved row asserts nothing here, for the same reason.
					gitleaksOfRefused: !ran && fs.existsSync(gitleaksRan),
					atTurnEnd: atTurnEnd > 0,
					inReport: runs(root) - atTurnEnd - atStart > 0,
					refused: report.includes(PROJECT_CODE_REFUSED),
					errors: handle.errors,
				}).toEqual({
					atStart: ran,
					jscpdAtStart: ran,
					gitleaksOfRefused: false,
					atTurnEnd: ran,
					inReport: ran,
					refused: !ran,
					errors: [],
				});
				await handle.dispose();
			},
		);
	},
);
