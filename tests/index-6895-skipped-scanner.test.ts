// flake-shape: real-process-spawn — the commit cases run `git init` on the fixture: the gate holds nothing outside a repository.
// flake-shape: raw-timer-wait — the late answer of a real LSP child process (scripted to 6 s) must land before the next turn; the session exposes no event for it.
/**
 * #6895: what a subagent child reads of its writes. Recurrences prevented: a
 * child's write with a skipped scanner read `clean`; the unconfirmed line hid
 * the warnings another tool found; and the primary server's late answer erased
 * the skip, so `lens_diagnostics` read the file clean.
 *
 * Tier 2 (#4632): the BUILT extension in a real pi `AgentSession`, the model
 * scripted at the provider boundary, the typescript server scripted over a real
 * stdio wire, so no program is looked up on PATH.
 *
 * Lane: ubuntu Unit tests.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	BLOCKING_FILE,
	CLEAN_FILE,
	commitAttempt,
	endTurn,
	GATE_BLOCK,
	GUARDED_FLAGS,
	RAN_MARKER,
	step,
	toolResults,
	writeTarget,
} from "./support/pi-session-commit-gate.js";
import {
	fauxToolCall,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";
import { execFileSync } from "./support/git-fixture-env.js";
import { withEnv } from "./support/with-env.js";

const SERVER = fileURLToPath(
	new URL("./fixtures/scripted-lsp-server.mjs", import.meta.url),
);
const fixture = piSessionFixture();
let restore: () => void;

beforeAll(() => {
	restore = withEnv({
		PI_SUBAGENT_CHILD: "1",
		PI_LENS_SUBAGENT_FULL: undefined,
	});
});
afterAll(() => restore());

/** A project whose typescript server is the scripted one. */
function project(name: string) {
	const proj = path.join(fixture.root, name);
	fs.mkdirSync(path.join(proj, ".pi-lens"), { recursive: true });
	fs.writeFileSync(
		path.join(proj, "package.json"),
		'{"name":"p","version":"1.0.0","type":"module"}\n',
	);
	const control = path.join(proj, "control.json");
	const script = (delayMs: number, items: unknown[] = []) =>
		fs.writeFileSync(control, JSON.stringify({ push: true, delayMs, items }));
	const shim = path.join(proj, "shim.mjs");
	fs.writeFileSync(
		shim,
		`process.env.SCRIPTED_LSP_CONTROL=${JSON.stringify(control)};\nawait import(${JSON.stringify(pathToFileURL(SERVER).href)});\n`,
	);
	fs.writeFileSync(
		path.join(proj, ".pi-lens", "lsp.json"),
		JSON.stringify({
			serverOverrides: { typescript: { command: [process.execPath, shim] } },
			warmFiles: ["no-such.ts"],
		}),
	);
	return { proj, file: path.join(proj, "a.ts"), script };
}

const session = (
	proj: string,
	calls: ReturnType<typeof writeTarget>[],
	flags: ReadonlyArray<[string, boolean]> = [],
) =>
	startPiSession({
		root: fixture.root,
		cwd: proj,
		flags: new Map([...flags, ["no-lsp", false]]),
		responses: calls.flatMap((call) => [step(call), endTurn()]),
	});

const texts = (
	handle: Awaited<ReturnType<typeof startPiSession>>,
	tool: string,
) => toolResults(handle.requests.at(-1) ?? [], tool).map((r) => r.text);

// First in the file: the late answer only lands this way in a process that
// has not served another session.
it(
	"still says the skip after the primary server answers late",
	{ timeout: 120_000 },
	async () => {
		const { proj, file, script } = project("late");
		script(6000);
		const all = () => fauxToolCall("lens_diagnostics", { mode: "all" });
		const handle = await session(proj, [
			writeTarget(file, "export const a = 1;\n"),
			all(),
			all(),
			all(),
		]);
		await handle.prompt("p1");
		await handle.prompt("p2");
		await new Promise((resolve) => setTimeout(resolve, 12_000));
		await handle.prompt("p3");
		await handle.prompt("p4");

		const [write] = texts(handle, "write");
		expect(write?.split("not a clean result")).toHaveLength(2);
		const [early, , late] = texts(handle, "lens_diagnostics");
		expect(early).toContain("not run (a subagent process); typescript silent");
		expect(late).toContain("not run (a subagent process)");
		expect(late).not.toContain("typescript silent");
		expect(late).not.toContain("✓");
	},
);

it(
	"names the scanners a child skipped and keeps later warnings",
	{ timeout: 120_000 },
	async () => {
		const { proj, file, script } = project("warn");
		script(0);
		const handle = await session(proj, [
			writeTarget(file, "export const a = 1;\n"),
			writeTarget(file, "export const a = 2;\n"),
		]);
		await handle.prompt("p1");
		script(0, [{ severity: 2, message: "SCRIPTED-WARNING" }]);
		await handle.prompt("p2");

		const [first, second] = texts(handle, "write");
		expect(first).toContain("not run (a subagent process)");
		expect(first).not.toContain("✓");
		expect(second).toContain("unconfirmed");
		expect(second).toContain("SCRIPTED-WARNING");
		expect(second).not.toContain("✓");
	},
);

const ERROR = { severity: 1, message: "SCRIPTED-ERROR" };

// Recurrence: a skipped scanner read as "no check answered", so a plain delete
// of a blocked file refused the commit (#6900 V1).
for (const { name, project: id, blocked, next, items, silent, refused } of [
	{
		name: "runs a commit beside a new file checked without a scanner",
		project: "gate-new",
		blocked: BLOCKING_FILE,
		next: CLEAN_FILE,
		items: [],
		silent: false,
		refused: false,
	},
	{
		name: "runs a commit when a new file with the same bytes checked clean",
		project: "gate-moved",
		blocked: CLEAN_FILE,
		next: CLEAN_FILE,
		items: [ERROR],
		silent: false,
		refused: false,
	},
	{
		name: "holds a commit beside a new file the language server never answered",
		project: "gate-silent",
		blocked: BLOCKING_FILE,
		next: CLEAN_FILE,
		items: [],
		silent: true,
		refused: true,
	},
]) {
	it(name, { timeout: 120_000 }, async () => {
		const { proj, file, script } = project(id);
		script(0, items);
		execFileSync("git", ["init", "-q"], { cwd: proj });
		const handle = await session(
			proj,
			[
				writeTarget(file, blocked),
				writeTarget(path.join(proj, "b.ts"), next),
				commitAttempt(),
			],
			GUARDED_FLAGS,
		);
		await handle.prompt("p1");
		script(silent ? 60_000 : 0);
		await handle.prompt("p2");
		fs.rmSync(file);
		await handle.prompt("p3");

		const [commit] = texts(handle, "bash");
		if (refused) expect(commit).toContain(GATE_BLOCK);
		else expect(commit).toContain(RAN_MARKER);
	});
}
