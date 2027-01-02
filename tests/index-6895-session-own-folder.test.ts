/**
 * #6895: two pi sessions in one process, each judged in its own folder.
 *
 * Recurrence guarded: sessions that share one loaded pi-lens shared one project
 * root and one findings map. A second session's edit was judged against the
 * first session's folder, so no file that imports it was checked, and
 * `mode=all` listed the other session's findings as "this session". pi loads an
 * installed pi-lens again for another folder; the cases with a second loaded
 * copy stand for that. A second session runs no tests, by decision (#6208).
 *
 * Real: pi's `AgentSession` and tools, the BUILT extension, and
 * the installed TypeScript's language server over stdio. Scripted: the model.
 */
// flake-shape: real-process-spawn — the commit case reads real git checkouts; a
// stub could not tell the two folders apart (#6895)
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type {
	ExtensionFactory,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "../clients/deps/typebox.js";
import {
	flushLatencyLog,
	getLatencyLogPath,
} from "../clients/latency-logger.js";
import { normalizeMapKey } from "../clients/path-utils.js";
import { execFileSync } from "./support/git-fixture-env.js";
import { readNdjsonRows } from "./support/ndjson-rows.js";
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
	warmGuardedSession,
	writeTarget,
} from "./support/pi-session-commit-gate.js";
import {
	fauxToolCall,
	type PiFauxReply,
	type PiSession,
	type PiSessionOptions,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";

const fixture = piSessionFixture();
const BUDGET = 90_000;

beforeAll(() => warmGuardedSession(fixture.root));
afterEach(() => vi.unstubAllEnvs());

const ALL = () => step(fauxToolCall("lens_diagnostics", { mode: "all" }));

function project(name: string, files: Record<string, string> = {}): string {
	const root = path.join(fixture.root, name);
	for (const [file, text] of Object.entries({
		"package.json": '{"name":"p","type":"module","private":true}\n',
		...files,
	})) {
		fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		fs.writeFileSync(path.join(root, file), text);
	}
	return root;
}

const linkModules = (root: string): void =>
	fs.symlinkSync(
		path.join(process.cwd(), "node_modules"),
		path.join(root, "node_modules"),
		"junction",
	);

/** What pi has saved for a folder, where the host's own store reads it. */
function answerFor(root: string, answer: boolean): void {
	const agent = path.join(fixture.root, "saved-answers");
	fs.mkdirSync(agent, { recursive: true });
	fs.writeFileSync(
		path.join(agent, "trust.json"),
		JSON.stringify({ [root]: answer }),
	);
	vi.stubEnv("PI_CODING_AGENT_DIR", agent);
}

/** What a second session's edit of a badly spaced file leaves on disk. */
async function formattedAsSecond(
	name: string,
	answer: boolean,
	options: Partial<PiSessionOptions>,
) {
	// pi-lens starts the folder's own formatter only when its lock names it.
	const { version } = JSON.parse(
		fs.readFileSync("node_modules/@biomejs/biome/package.json", "utf8"),
	) as { version: string };
	const root = project(name, {
		"package.json": JSON.stringify({
			name: "p",
			devDependencies: { "@biomejs/biome": version },
		}),
		"package-lock.json": JSON.stringify({
			lockfileVersion: 3,
			packages: { "node_modules/@biomejs/biome": { version } },
		}),
		"biome.json": "{}\n",
	});
	linkModules(root);
	answerFor(root, answer);
	const flags: [string, boolean][] = [["no-autoformat", false]];
	await open(project(`${name}-first`), [], flags);
	const file = path.join(root, "m.ts");
	const second = await open(
		root,
		[step(writeTarget(file, "export const m   =   2;\n")), endTurn()],
		flags,
		options,
	);
	await second.prompt("edit");
	expect(second.errors).toEqual([]);
	return fs.readFileSync(file, "utf8");
}

const open = (
	cwd: string,
	responses: readonly PiFauxReply[],
	flags: ReadonlyArray<[string, boolean]> = [],
	options: Partial<PiSessionOptions> = {},
): Promise<PiSession> =>
	startPiSession({
		root: fixture.root,
		cwd,
		flags: new Map([...GUARDED_FLAGS, ...flags]),
		responses,
		...options,
	});

/** Evaluated beside the entry the other sessions load: a second loaded copy. */
const SECOND_COPY: Partial<PiSessionOptions> = {
	inlineFactory: async () =>
		(await import("../index.js")).default as unknown as ExtensionFactory,
};

const git = (cwd: string, ...args: string[]): unknown =>
	execFileSync("git", args, { cwd });

/** The rows one phase has logged in this file so far. */
async function phaseRows(phase: string) {
	await flushLatencyLog();
	return readNdjsonRows(getLatencyLogPath()).rows.filter(
		(row) => row.phase === phase,
	);
}

const seededCount = (row: unknown): number =>
	(row as { metadata: { seeded: number } }).metadata.seeded;

const last = (handle: PiSession, tool: string): string =>
	toolResults(handle.requests.at(-1) ?? [], tool).at(-1)?.text ?? "";

describe(
	"#6895: each session works in its own folder",
	{ timeout: BUDGET },
	() => {
		it("names the importer a second session's edit broke, in its own folder", async () => {
			const files = {
				".pi-lens.json": JSON.stringify({
					lsp: {
						serverOverrides: {
							typescript: {
								command: [
									process.execPath,
									path.resolve("node_modules/typescript/bin/tsc"),
									"--lsp",
									"--stdio",
								],
							},
						},
						disabledServers: [
							"typos",
							"opengrep",
							"ast-grep",
							"zizmor",
							"deno",
						],
					},
				}),
				"tsconfig.json":
					'{"compilerOptions":{"strict":true,"module":"nodenext","noEmit":true},"include":["*.ts"]}\n',
				"index.ts": "export function one(): number {\n\treturn 1;\n}\n",
				"two.ts":
					'import { one } from "./index.js";\nexport const two: number = one() + 1;\n',
			};
			const folders = ["cascade-a", "cascade-b"].map((name) => {
				const root = project(name, files);
				linkModules(root);
				return root;
			});
			answerFor(folders[1]!, true);
			const lsp: [string, boolean][] = [["no-lsp", false]];
			await open(folders[0]!, [], lsp);
			const second = await open(
				folders[1]!,
				[
					step(writeTarget(path.join(folders[1]!, "warm.ts"), CLEAN_FILE)),
					step(
						writeTarget(
							path.join(folders[1]!, "index.ts"),
							'export function one(): string {\n\treturn "x";\n}\n',
						),
					),
					ALL(),
					endTurn(),
				],
				lsp,
			);
			await second.prompt("change the export");
			// The edit's own result names it, or the report does once the server answers.
			expect(
				`${last(second, "write")}\n${last(second, "lens_diagnostics")}`,
			).toContain("two.ts");
		});

		it("lists each session's own folder, and says what it leaves out", async () => {
			const [a, b] = [project("two-a"), project("two-b")];
			const first = await open(a, [
				step(writeTarget(path.join(a, "mine_a.ts"), BLOCKING_FILE)),
				endTurn(),
				ALL(),
				endTurn(),
				ALL(),
				endTurn(),
			]);
			await first.prompt("write");
			const second = await open(b, [
				step(writeTarget(path.join(b, "mine_b.ts"), BLOCKING_FILE)),
				ALL(),
				endTurn(),
			]);
			await second.prompt("write and read");
			const ofB = last(second, "lens_diagnostics");
			expect(ofB).toContain("mine_b.ts");
			expect(ofB).not.toContain("mine_a.ts");
			expect(ofB).toContain("1 files diagnosed this session");
			expect(ofB).toContain(
				"Not listed: 1 file with findings in another session's folder.",
			);
			await first.prompt("read");
			const ofA = last(first, "lens_diagnostics");
			expect(ofA).toContain("mine_a.ts");
			expect(ofA).not.toContain("mine_b.ts");
			await second.dispose();
			await first.prompt("read again");
			expect(last(first, "lens_diagnostics")).toContain("mine_a.ts");
			expect(first.errors).toEqual([]);
		});

		it("shows another session's finding in the same folder, as another session's", async () => {
			const root = project("one-folder");
			const first = await open(root, [
				step(writeTarget(path.join(root, "mine_a.ts"), BLOCKING_FILE)),
				endTurn(),
			]);
			await first.prompt("write");
			const second = await open(root, [
				step(fauxToolCall("lens_diagnostics", { mode: "delta" })),
				step(writeTarget(path.join(root, "mine_b.ts"), CLEAN_FILE)),
				ALL(),
				step(commitAttempt()),
				endTurn(),
			]);
			await second.prompt("write and read");
			expect(
				toolResults(second.requests.at(-1) ?? [], "lens_diagnostics")[0]?.text,
			).toMatch(/findings? across 1 file from another session — use mode=all/);
			const text = last(second, "lens_diagnostics");
			expect(text).toMatch(/mine_a\.ts .*\(from another session\)/);
			expect(text).not.toMatch(/mine_b\.ts .*\(from another session\)/);
			expect(text).toContain("2 files diagnosed, 1 by another session");
			// The tree is shared, so its commit is held by either session's blocker.
			expect(last(second, "bash")).toContain(GATE_BLOCK);
		});

		it("keeps the folders apart when the second session starts during an edit turn", async () => {
			const [a, b] = [project("mid-a"), project("mid-b")];
			let second: PiSession | undefined;
			const first = await open(a, [
				step(writeTarget(path.join(a, "one_a.ts"), BLOCKING_FILE)),
				async () => {
					second = await open(b, [
						step(writeTarget(path.join(b, "one_b.ts"), BLOCKING_FILE)),
						ALL(),
						endTurn(),
					]);
					await second.prompt("write and read");
					return step(
						writeTarget(path.join(a, "two_a.ts"), BLOCKING_FILE),
					) as never;
				},
				ALL(),
				endTurn(),
			]);
			await first.prompt("write");
			const ofA = last(first, "lens_diagnostics");
			expect(ofA).toContain("one_a.ts");
			expect(ofA).toContain("two_a.ts");
			expect(ofA).not.toContain("one_b.ts");
			const ofB = last(second!, "lens_diagnostics");
			expect(ofB).toContain("one_b.ts");
			expect(ofB).not.toContain("one_a.ts");
		});

		it.each([
			["no saved settings", "gate", undefined],
			["saved settings of its own", "gate-saved", false],
		] as const)(
			"holds a commit on the blockers of its own folder only: %s",
			async (_name, folder, answer) => {
				const [a, b] = [project(`${folder}-a`), project(`${folder}-b`)];
				if (answer !== undefined) answerFor(b, answer);
				for (const cwd of [a, b]) git(cwd, "init", "-q");
				const first = await open(a, [
					step(writeTarget(path.join(a, "bad.ts"), BLOCKING_FILE)),
					endTurn(),
				]);
				await first.prompt("write");
				const second = await open(b, [
					step(writeTarget(path.join(b, "good.ts"), CLEAN_FILE)),
					endTurn(),
					step(commitAttempt()),
					endTurn(),
					step(writeTarget(path.join(b, "bad.ts"), BLOCKING_FILE)),
					endTurn(),
					step(commitAttempt()),
					endTurn(),
				]);
				await second.prompt("write");
				await second.prompt("commit");
				expect(last(second, "bash")).toContain(RAN_MARKER);
				await second.prompt("break it");
				await second.prompt("commit");
				expect(last(second, "bash")).toContain(GATE_BLOCK);
			},
		);

		it.each([
			["one loaded copy, formatter on", true, {}],
			["one loaded copy, formatter off", false, {}],
			["two loaded copies, formatter off", false, SECOND_COPY],
		] as const)(
			"a second session uses its own folder's settings: %s",
			async (name, on, options) => {
				expect(
					await formattedAsSecond(name.replaceAll(/\W+/g, "-"), on, options),
				).toBe(on ? "export const m = 2;\n" : "export const m   =   2;\n");
			},
		);

		// Seen from a folder inside its project, a file has no root of its own.
		it.each([
			["write", (file: string) => writeTarget(file, BLOCKING_FILE)],
			[
				"bash",
				(file: string) =>
					fauxToolCall("bash", {
						command: `printf 'export function f() {\n\tdebugger;\n}\n' > ${file}`,
					}),
			],
		] as const)(
			"checks a file above a second session's folder as the first session does: %s",
			async (tool, write) => {
				const root = project(`above-${tool}`);
				const sub = path.join(root, "sub");
				fs.mkdirSync(sub);
				git(root, "init", "-q");
				const first = await open(root, [
					ALL(),
					endTurn(),
					step(commitAttempt()),
					endTurn(),
				]);
				const second = await open(sub, [
					step(write(path.join(root, "above.ts"))),
					ALL(),
					endTurn(),
					step(commitAttempt()),
					endTurn(),
				]);
				await second.prompt("write above");
				expect(last(second, tool)).toContain("debugger");
				expect(last(second, "lens_diagnostics")).toContain("above.ts");
				await first.prompt("read");
				expect(last(first, "lens_diagnostics")).toMatch(
					/above\.ts .*\(from another session\)/,
				);
				// Its call watches its own folder: a write above is told, not credited.
				if (tool === "bash") return;
				await second.prompt("commit");
				expect(last(second, "bash")).toContain(GATE_BLOCK);
				await first.prompt("commit");
				expect(last(first, "bash")).toContain(GATE_BLOCK);
			},
		);

		it("keeps the old text of a file above its folder that a command names", async () => {
			const root = project("above-old");
			const sub = path.join(root, "sub");
			fs.mkdirSync(sub);
			const file = path.join(root, "old.ts");
			fs.writeFileSync(file, BLOCKING_FILE);
			const delta: [string, boolean][] = [["no-delta", false]];
			await open(root, [], delta, SECOND_COPY);
			const second = await open(
				sub,
				[
					step(
						fauxToolCall("bash", {
							command: `echo 'export const n = 1;' >> ${file}`,
						}),
					),
					endTurn(),
				],
				delta,
				SECOND_COPY,
			);
			await second.prompt("append");
			// The seed tells an old finding from a new one; its row names the file.
			const captures = (await phaseRows("pre_edit_capture")).filter(
				(row) => path.basename(String(row.filePath)) === "old.ts",
			);
			expect(captures).toHaveLength(1);
			expect(captures[0]).toMatchObject({ result: "seeded" });
			expect(seededCount(captures[0])).toBeGreaterThan(0);
		});

		/** A checkout with one committed file, a first session, and a second in `sub`. */
		async function aboveSecond(
			name: string,
			file: string,
			text: string,
			calls: (above: string, sub: string) => readonly PiFauxReply[],
			options: Partial<PiSessionOptions> = {},
		) {
			const root = project(name, { [file]: text, "sub/own.ts": CLEAN_FILE });
			const sub = path.join(root, "sub");
			for (const args of [
				["init", "-q"],
				["add", "-A"],
				["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base"],
			])
				git(root, ...args);
			await open(root, [], [], SECOND_COPY);
			const above = path.join(root, file);
			const second = await open(sub, [...calls(above, sub), endTurn()], [], {
				...SECOND_COPY,
				...options,
			});
			await second.prompt("work above");
			expect(second.errors).toEqual([]);
			return { root, sub, above, second };
		}

		it("lets a second session edit the line above its folder that its grep showed", async () => {
			const { above } = await aboveSecond(
				"above-grep",
				"seen.ts",
				CLEAN_FILE,
				(file) => [
					step(
						fauxToolCall("bash", { command: "grep -n 'return a' ../seen.ts" }),
					),
					step(
						fauxToolCall("edit", {
							path: file,
							edits: [{ oldText: "return a;", newText: "return a + 1;" }],
						}),
					),
				],
			);
			expect(fs.readFileSync(above, "utf8")).toContain("return a + 1;");
		});

		it("publishes each file above its folder or in it that a second session removes under the folder that checks it", async () => {
			const { root, sub } = await aboveSecond(
				"above-rm",
				"gone.ts",
				CLEAN_FILE,
				() => [step(fauxToolCall("bash", { command: "rm ../gone.ts own.ts" }))],
			);
			const rows = (await phaseRows("agent_delete_published"))
				.map((row) => normalizeMapKey(String(row.filePath)))
				.filter((at) => at.startsWith(normalizeMapKey(root)));
			expect(rows.sort()).toEqual([root, sub].map(normalizeMapKey));
		});

		it("sends a file a command wrote above its folder to that folder's servers", async () => {
			const { root } = await aboveSecond(
				"above-send",
				"sent.ts",
				CLEAN_FILE,
				() => [
					step(
						fauxToolCall("bash", {
							command: "echo 'export const n = 1;' >> ../sent.ts",
						}),
					),
				],
			);
			const roots = (await phaseRows("disk_change_published"))
				.filter((row) => JSON.stringify(row).includes("bash-recovery"))
				.map((row) => normalizeMapKey(String(row.filePath)))
				.filter((at) => at.startsWith(normalizeMapKey(root)));
			expect(roots).toEqual([normalizeMapKey(root)]);
		});

		it("checks a file above its folder that another extension's tool rewrote", async () => {
			const { above } = await aboveSecond(
				"above-tool",
				"tool.ts",
				CLEAN_FILE,
				(file) => [
					step(fauxToolCall("blind_patch", { file_path: file })),
					ALL(),
				],
				{
					customTools: [
						{
							name: "blind_patch",
							label: "Blind patch",
							description: "Rewrite one file.",
							parameters: Type.Object({ file_path: Type.String() }),
							async execute(_id: string, { file_path }: { file_path: string }) {
								fs.writeFileSync(file_path, BLOCKING_FILE);
								return { content: [{ type: "text", text: "ok" }], details: {} };
							},
						} as ToolDefinition,
					],
				},
			);
			// Its result waits for the check only under the budget of an unknown
			// tool, so the check itself is what is asserted: it ran, and under the
			// folder whose trust answer lets its linters start.
			await expect
				.poll(
					async () =>
						(await phaseRows("dispatch_lint")).map((row) =>
							normalizeMapKey(String(row.filePath)),
						),
					{ timeout: 10_000 },
				)
				.toContain(normalizeMapKey(above));
			const refused = readNdjsonRows(getLatencyLogPath()).rows.filter(
				(row) =>
					normalizeMapKey(String(row.filePath)) === normalizeMapKey(above) &&
					JSON.stringify(row.metadata ?? {}).includes("trust-refused"),
			);
			expect(refused).toEqual([]);
		});

		it("holds its commit on a staged blocker above its folder that nobody wrote through pi", async () => {
			const { second } = await aboveSecond(
				"above-staged",
				"staged.ts",
				CLEAN_FILE,
				(file) => [
					async () => {
						fs.writeFileSync(file, BLOCKING_FILE);
						git(path.dirname(file), "add", "staged.ts");
						return step(commitAttempt()) as never;
					},
				],
			);
			expect(last(second, "bash")).toContain(GATE_BLOCK);
			// A bare name would read as the session's own `sub/staged.ts`.
			expect(last(second, "bash")).toMatch(/[\\/]staged\.ts/);
		});

		it("calls a folder its own after its session became the first one", async () => {
			const [a, b] = [project("gone-a"), project("gone-b")];
			const write = (root: string, name: string) =>
				step(writeTarget(path.join(root, name), BLOCKING_FILE));
			const first = await open(a, [write(a, "mine_a.ts"), endTurn()]);
			await first.prompt("write");
			let second = await open(b, [write(b, "mine_b.ts"), endTurn()]);
			await second.prompt("write");
			await first.dispose();
			second = await second.restart({ reason: "reload" }, [ALL(), endTurn()]);
			await second.prompt("read");
			const text = last(second, "lens_diagnostics");
			expect(text).toContain("mine_b.ts");
			expect(text).not.toMatch(/mine_a\.ts|mine_b\.ts .*another session/);
			expect(text).toContain("Not listed: 1 file with findings");
		});
	},
);
