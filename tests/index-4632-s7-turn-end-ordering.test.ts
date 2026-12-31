/**
 * Slice 7 of #4632: the turn-end ordering on the REAL host.
 *
 * Every case here was moved out of a file that drove the hand-built pi double
 * (`tests/support/pi-mock.ts`), and every one of them pins the same ORDER: a
 * `tool_result` starts the cascade compute, `turn_end` composes its line, and
 * the NEXT model request carries it. The double could only check the payload
 * `index.ts` handed a handler; a case here reads the transcript pi actually
 * built and sent (`tests/support/pi-session.ts`, tier 2), so a break in the
 * order between those three hooks changes what the model receives.
 *
 * Moved from `tests/clients/cascade-unanswered-primary-4403.test.ts` (7 of its
 * 10 cases: the five cause-matrix cells and two of its three scripts). Three
 * STAY on the double, with the probe that keeps them there:
 *
 * - "delivers the line once: a section the cap cut, then the next turn" and
 *   "delivers the line once: the cascade section leads and the cap cuts it".
 *   CLASS: `internal-seam` — both script `RUNTIME_CONFIG.turnEnd.maxChars`,
 *   which `clients/runtime-config.ts` declares `as const` and
 *   `clients/runtime-turn.ts` reads from its OWN copy of that module. The
 *   loaded copy owns a second object, so a test-side mutation reaches nothing:
 *   probed by setting `maxChars` to 40 here and watching the whole section
 *   deliver anyway (the cap ran at 1000). A cap-bound claim needs a payload
 *   over 1000 chars, which no scripted provider can produce.
 * - "b.ts, then its neighbour c.ts, which nothing imports" is environment-
 *   dependent: it reds in the plegma sandbox (the line rides turn 1, not turn
 *   2) and passes on the orchestrator's host, where 3 of 3 head runs and
 *   master's own copy are green. It stays on the double until that dependence
 *   is understood (#4632 remainder).
 *
 * `runTurns` attributes a delivery to the requests a prompt actually made
 * (`session.requests.length` before and after it), never to the prompt's index
 * in the schedule: pi makes one request per tool-call round trip, so the two
 * arrays do not line up, and an index taken from the prompts array sampled
 * turn 1's write continuation and read plus turn 2's write continuation while
 * turns 2 and 3's reads were never read (#4716 round 1 F2). It also counts
 * each line's occurrences across the whole run, so a section composed twice in
 * one message fails (#4716 round 3 F7).
 *
 * Language servers are the host boundary, as in the file this moves from: each
 * server's command is a project override pointing at a shim that runs the
 * shared fake server, which answers every pull with no findings. A missing
 * server's command points at a path that does not exist. That is why this file
 * runs in the serialized `lsp-spawn-heavy` lane: real children, one of them
 * held 2 s before it answers.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { computeCascadeForFile } from "../clients/dispatch/integration.js";
import { getLSPService, resetLSPService } from "../clients/lsp/index.js";
import { normalizeMapKey } from "../clients/path-utils.js";
import { RuntimeCoordinator } from "../clients/runtime-coordinator.js";
import { readNdjsonRows } from "./support/ndjson-rows.js";
import { endTurn, step, textBlocks } from "./support/pi-session-commit-gate.js";
import {
	type PiFauxReply,
	type PiProviderRequest,
	drainPiSessionWrites,
	fauxAssistantMessage,
	fauxToolCall,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";

const fixture = piSessionFixture();

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const fakeServer = path.join(
	repoRoot,
	"tests",
	"fixtures",
	"fake-lsp-server.mjs",
);

const FALLBACK_CAUSE =
	"it is disabled in config by lsp.disabledServers or lsp.servers.<id>.enabled, and its fallback could not be started, or was still starting";
const DISABLED_CAUSE =
	"it is disabled in config by lsp.disabledServers or lsp.servers.<id>.enabled";
const UNSTARTED_CAUSE = "it could not be started, or was still starting";

const cascadeLine = (ids: string, cause: string): string =>
	`⚠️ Cascade: no primary language server answered for neighbor files of ${ids} (${cause}), so their cross-file errors were not confirmed (not a clean result).`;

const UNSTARTED_LINE = cascadeLine("typescript", UNSTARTED_CAUSE);

type Case = {
	name: string;
	typescript: "working" | "slow" | "disabled" | "missing";
	deno: "missing" | "disabled";
	/** The cascade lines the first turn shows; later turns show none. */
	firstTurn: string[];
	/** Default 2. */
	turns?: number;
};

const CASES: readonly Case[] = [
	{
		name: "typescript working",
		typescript: "working",
		deno: "disabled",
		firstTurn: [],
		turns: 1,
	},
	// Still starting when b.ts is written: the cascade defers a cold server's
	// neighbours (clients/lsp/cascade-tier.ts) rather than naming it, so a
	// session's first edit does not report a server that is only warming up.
	// The hold is 2 s (#3801): the cascade touch waits 1-2 s, and a 1 ms wait
	// names the server and reds this case. The former 8 s hold gave the same
	// verdict 5.5 s slower.
	{
		name: "typescript still starting",
		typescript: "slow",
		deno: "disabled",
		firstTurn: [],
	},
	{
		name: "typescript disabled, deno missing",
		typescript: "disabled",
		deno: "missing",
		firstTurn: [cascadeLine("deno, typescript", FALLBACK_CAUSE)],
	},
	{
		name: "typescript disabled, deno disabled",
		typescript: "disabled",
		deno: "disabled",
		// deno stands in only for a disabled typescript, so with both off
		// both are the file's disabled primaries.
		firstTurn: [cascadeLine("typescript, deno", DISABLED_CAUSE)],
	},
	{
		name: "typescript missing, deno disabled",
		typescript: "missing",
		deno: "disabled",
		firstTurn: [UNSTARTED_LINE],
		// The one three-turn case: a repeat can come later than the next turn
		// (#4716 round 1 F1).
		turns: 3,
	},
];

/**
 * a.ts and c.ts import b.ts, d.ts imports a.ts, and f.ts imports e.ts, which
 * nothing else touches. g.ts lacks the fake server's clean marker, so a
 * reporting typos (`typos: "reporting"`) gives it a blocker.
 */
const CLEAN = "// fake-lsp-clean\n";
const FILES: Record<string, (n: number) => string> = {
	a: (n) => `import { b } from "./b";\nexport const a = b + ${n};\n${CLEAN}`,
	b: (n) => `export const b = ${n};\n${CLEAN}`,
	c: (n) => `import { b } from "./b";\nexport const c = b + ${n};\n${CLEAN}`,
	d: (n) => `import { a } from "./a";\nexport const d = a + ${n};\n${CLEAN}`,
	e: (n) => `export const e = ${n};\n${CLEAN}`,
	f: (n) => `import { e } from "./e";\nexport const f = e + ${n};\n${CLEAN}`,
	g: (n) => `export const g = ${n};\n`,
};

/** One turn's writes, in order: a file name and the value it is given. */
type Turn = ReadonlyArray<readonly [name: string, n: number]>;

type Setup = Pick<Case, "name" | "typescript" | "deno"> & {
	/** typos answers a file without the clean marker with one error. */
	typos?: "reporting";
};

/**
 * The project this case runs in: its own directory under the file's ONE
 * fixture root (the helper refuses a second root), carrying the project LSP
 * config the loaded copy reads and the servers' shim scripts.
 */
function makeWorkspace(testCase: Setup, slug: string): string {
	const workspace = path.join(fixture.root, slug);
	fs.mkdirSync(path.join(workspace, ".pi-lens"), { recursive: true });
	const shim = (serverId: string, delayMs = 0, reporting = false): string[] => {
		const file = path.join(workspace, `${serverId}-server.mjs`);
		fs.writeFileSync(
			file,
			[
				`await new Promise((resolve) => setTimeout(resolve, ${delayMs}));`,
				reporting ? "" : 'process.env.FAKE_LSP_RESPOND_PULL_WITH = "empty";',
				`import(${JSON.stringify(pathToFileURL(fakeServer).href)});`,
				"",
			].join("\n"),
		);
		return [process.execPath, file];
	};
	const missing = (serverId: string): string[] => [
		path.join(workspace, "missing", serverId),
		"--stdio",
	];
	fs.writeFileSync(
		path.join(workspace, "package.json"),
		'{"name":"synthetic-4632-s7","private":true}\n',
	);
	for (const [name, content] of Object.entries(FILES))
		fs.writeFileSync(path.join(workspace, `${name}.ts`), content(1));
	fs.writeFileSync(
		path.join(workspace, ".pi-lens", "lsp.json"),
		JSON.stringify({
			serverOverrides: {
				typescript: {
					command:
						testCase.typescript === "missing"
							? missing("typescript-language-server")
							: shim("typescript", testCase.typescript === "slow" ? 2_000 : 0),
				},
				deno: { command: missing("deno") },
				typos: {
					command: shim("typos", 0, testCase.typos === "reporting"),
				},
				opengrep: { command: shim("opengrep") },
			},
			disabledServers: [
				"ast-grep",
				"zizmor",
				...(testCase.typescript === "disabled" ? ["typescript"] : []),
				...(testCase.deno === "disabled" ? ["deno"] : []),
			],
			// A configured warm file that does not exist: session_start's
			// dominant-language warm-up would otherwise start servers early.
			warmFiles: ["no-such-warm-file.ts"],
		}),
	);
	return workspace;
}

/** Every text block of one request, as one string. */
function requestText(request: PiProviderRequest): string {
	return request.flatMap(textBlocks).join("\n");
}

/**
 * The cascade lines one request carries, in order and with repeats kept.
 *
 * A section is an entry of the transcript (#5905), so every later request holds
 * it again: `runTurns` counts what a request adds.
 *
 * Repeats inside ONE request are kept for the same reason (#4716 round 3 F7):
 * a message that carries the line twice composed it twice, and de-duplicating
 * here would hide that from every case below. Callers that want one entry per
 * distinct line union the lists themselves.
 */
function cascadeLinesIn(request: PiProviderRequest): string[] {
	const lines: string[] = [];
	for (const line of requestText(request)
		.split("\n")
		.map((entry) => entry.trim())) {
		if (line.includes("Cascade")) lines.push(line);
	}
	return lines;
}

/** The prompt that opens the next turn; one per turn. */
const READ_TURN = "continue";

/**
 * Run `turns` through one real session and return, for each turn, the cascade
 * lines its requests carried.
 *
 * A turn's writes are the tool calls of ONE scripted reply: pi fires `turn_end`
 * after every reply, so writes in separate replies never share one. Each turn
 * closes with a text-only reply. The read prompt then opens the next turn, and its first
 * request is the one pi-lens's `context_with_system` injection reaches.
 */
async function runTurns(
	testCase: Setup,
	slug: string,
	turns: readonly Turn[],
): Promise<string[][]> {
	const workspace = makeWorkspace(testCase, slug);
	const responses: PiFauxReply[] = [];
	const prompts: Array<{ text: string; turnIndex: number }> = [];
	for (const [turnIndex, writes] of turns.entries()) {
		responses.push(
			fauxAssistantMessage(
				writes.map(([name, n]) =>
					fauxToolCall("write", {
						path: path.join(workspace, `${name}.ts`),
						content: FILES[name](n),
					}),
				),
			),
		);
		responses.push(endTurn(`turn ${turnIndex + 1} done`));
		responses.push(endTurn(`read ${turnIndex + 1}`));
		prompts.push(
			{ text: `turn ${turnIndex + 1}`, turnIndex },
			{ text: READ_TURN, turnIndex },
		);
	}
	const session = await startPiSession({
		root: fixture.root,
		cwd: workspace,
		// The tier's defaults leave the language servers off; this claim IS the
		// turn-end line they produce, so the flag is turned off rather than
		// deleted (`false` removes it from the host's flag map, see `flagMap`).
		flags: new Map<string, boolean>([["no-lsp", false]]),
		responses,
	});
	/** Each turn's half-open request range, taken from the session itself. */
	const requestWindows: Array<{ from: number; to: number }> = turns.map(() => ({
		from: -1,
		to: 0,
	}));
	for (const prompt of prompts) {
		// The request boundary comes from the session, never from the prompt's
		// position: one prompt makes several requests (one per tool-call round
		// trip), so a prompt index is not a request index.
		const before = session.requests.length;
		await session.prompt(prompt.text);
		const window = requestWindows[prompt.turnIndex];
		if (!window) throw new Error(`no request window for turn ${prompt.text}`);
		if (window.from < 0) window.from = before;
		window.to = session.requests.length;
	}
	// #5905: an entry stays in every later request, so a delivery is the lines a
	// request holds beyond the ones the request before it held.
	const perRequest = session.requests.map((request, index) => {
		const earlier = cascadeLinesIn(session.requests[index - 1] ?? []);
		return cascadeLinesIn(request).filter((line) => {
			const at = earlier.indexOf(line);
			if (at >= 0) earlier.splice(at, 1);
			return at < 0;
		});
	});
	expect(
		perRequest[0] ?? [],
		"the first request carries no cascade line",
	).toEqual([]);
	expect(session.errors, "every handler resolved").toEqual([]);
	// Delivered ONCE: the line rides one request and no later request carries
	// it again. #4716 round 1 F1/F2: the previous sampling read requests 1, 3
	// and 5 only, so a re-delivery on turn 3 (request 8) was invisible.
	const firstCarrier = perRequest.findIndex((lines) => lines.length > 0);
	const laterCarriers = perRequest.flatMap((lines, index) =>
		index > firstCarrier && lines.length > 0 ? [index] : [],
	);
	expect(
		laterCarriers,
		`no request after the first one that carries a cascade line (request ${firstCarrier}) carries one again`,
	).toEqual([]);
	// Delivered ONCE per line: a request that composes the same section twice
	// carries the line twice, which no request-level rule above can see.
	// #4716 round 3 F7.
	const lineOccurrences = perRequest
		.flat()
		.reduce<Map<string, number>>(
			(counts, line) => counts.set(line, (counts.get(line) ?? 0) + 1),
			new Map<string, number>(),
		);
	expect(
		[...lineOccurrences],
		"every cascade line is delivered exactly once",
	).toEqual([...lineOccurrences.keys()].map((line) => [line, 1]));
	return requestWindows.map(({ from, to }) => {
		const delivered: string[] = [];
		for (let index = from; index < to; index += 1) {
			for (const line of perRequest[index] ?? []) {
				if (!delivered.includes(line)) delivered.push(line);
			}
		}
		return delivered;
	});
}

const previousInstall = process.env.PI_LENS_DISABLE_LSP_INSTALL;

beforeAll(() => {
	// A server the project config points at is never installed over: the
	// missing-server cases assert the "could not be started" line, which an
	// installer run would replace with an npm failure.
	process.env.PI_LENS_DISABLE_LSP_INSTALL = "1";
});

/**
 * One process-global LSP service (`clients/lsp/service-singleton.ts`, keyed on
 * `globalThis`) serves every activation, so the previous case's warm clients
 * and its project's config stay reachable to the next case's session. This is
 * the SAME reset the production `session_start`/`session_shutdown` handlers
 * call; it carries no assertion, and no case reads the service.
 */
afterEach(async () => {
	await getLSPService().shutdown();
	resetLSPService();
});

afterAll(() => {
	if (previousInstall === undefined)
		delete process.env.PI_LENS_DISABLE_LSP_INSTALL;
	else process.env.PI_LENS_DISABLE_LSP_INSTALL = previousInstall;
});

describe("a cascade neighbour no primary answered for, on the real host (#4403 N2)", () => {
	for (const [index, testCase] of CASES.entries()) {
		it(`${testCase.name}: ${testCase.firstTurn.length > 0 ? "one cause-named line, then none" : "no cascade line"}`, async () => {
			// Two writes of b.ts in the first turn: the first run is superseded
			// at turn_end, so the line must ride the second.
			const later: Turn[] = Array.from(
				{ length: (testCase.turns ?? 2) - 1 },
				(_, turn) => [["b", 4 + turn]],
			);
			const turns = await runTurns(testCase, `matrix-${index}`, [
				[
					["b", 2],
					["b", 3],
				],
				...later,
			]);
			expect(turns).toEqual([testCase.firstTurn, ...later.map(() => [])]);
		}, 180_000);
	}

	// Round 5 (V1): the server is marked once the line is delivered, so a run
	// that turn_end drops does not use the line up, and two runs that name the
	// same server in one turn show it once. The write of its neighbour a.ts
	// supersedes b.ts's run; the runs of a.ts and the unrelated e.ts survive.
	it("delivers the line once: one run superseded, two that name the server", async () => {
		const turns = await runTurns(
			{ name: "script", typescript: "missing", deno: "disabled" },
			"script",
			[
				[
					["b", 2],
					["a", 2],
					["e", 2],
				],
			],
		);
		expect(turns).toEqual([[UNSTARTED_LINE]]);
	}, 180_000);
});

/**
 * #6162: a primary with blockers skips its cascade, so its importers are never
 * checked. The edit that clears the blocker may be in a dependency two hops
 * below it, where that edit's own cascade stops one hop short of the importer.
 *
 * The server here reads the workspace from disk, so one file's edit changes
 * another's diagnostics: the shared fake server cannot. a.ts breaks while b.ts
 * spells `sig2`; b.ts has a blocker while it spells BLOCKER, or while neither
 * h.ts nor g.ts spells OK_H. a imports b, b imports h, h imports g.
 */
const CROSS_FILE_SERVER = `
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
let buffer = Buffer.alloc(0);
const send = (message) => {
	const json = JSON.stringify(message);
	process.stdout.write("Content-Length: " + Buffer.byteLength(json) + "\\r\\n\\r\\n" + json);
};
const read = (file) => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } };
const diagnostics = (uri) => {
	const file = fileURLToPath(uri);
	const sibling = (name) => read(path.join(path.dirname(file), name));
	const found = [];
	const report = (message) => found.push({ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, source: "cross", message });
	if (path.basename(file) === "a.ts" && sibling("b.ts").includes("sig2")) report("IMPORTER_BROKEN");
	if (path.basename(file) === "b.ts" && (read(file).includes("BLOCKER") || !(sibling("h.ts") + sibling("g.ts")).includes("OK_H"))) report("PRIMARY_BLOCKER");
	return found;
};
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", (chunk) => {
	buffer = Buffer.concat([buffer, chunk]);
	for (;;) {
		const header = buffer.indexOf("\\r\\n\\r\\n");
		if (header < 0) return;
		const end = header + 4 + Number(buffer.subarray(0, header).toString().split(":")[1]);
		if (buffer.length < end) return;
		const message = JSON.parse(buffer.subarray(header + 4, end).toString());
		buffer = buffer.subarray(end);
		if (message.method === "exit") process.exit(0);
		if (message.id === undefined || !message.method) continue;
		const result = message.method === "initialize"
			? { capabilities: { textDocumentSync: 1, diagnosticProvider: { interFileDependencies: true, workspaceDiagnostics: false } } }
			: message.method === "textDocument/diagnostic"
				? { kind: "full", items: diagnostics(message.params.textDocument.uri) }
				: null;
		send({ jsonrpc: "2.0", id: message.id, result });
	}
});
`;

const G_BROKEN = "export const g = 1;\n";
const G_FIXED = "export const g = 1;\n// OK_H\n";
// No concatenation: Biome's useTemplate, found only with node_modules/.bin on
// PATH, would block b.ts.
const B_SIG2 =
	'import { h } from "./h";\nexport const b: string = String(h); // sig2\n';

/** Runs each turn's writes; returns what each turn delivered and the log. */
async function runCrossFileTurns(
	slug: string,
	turns: ReadonlyArray<ReadonlyArray<readonly [string, string]>>,
	extraImporters = 0,
	overrides: Record<string, string> = {},
): Promise<{
	turns: string[];
	/** Every request the model got, tool results included. */
	seen: string;
	log: Array<Record<string, unknown>>;
}> {
	const workspace = path.join(fixture.root, slug);
	fs.mkdirSync(path.join(workspace, ".pi-lens"), { recursive: true });
	const server = path.join(workspace, "cross-file-server.mjs");
	fs.writeFileSync(server, CROSS_FILE_SERVER);
	const files = {
		"package.json": '{"name":"synthetic-6162","private":true}\n',
		"a.ts": 'import { b } from "./b";\nexport const a: number = b;\n',
		"b.ts": 'import { h } from "./h";\nexport const b: number = h;\n',
		"h.ts": 'import { g } from "./g";\nexport const h = g;\n',
		"g.ts": G_FIXED,
		...Object.fromEntries(
			Array.from({ length: extraImporters }, (_, i) => [
				`c${i}.ts`,
				`import { b } from "./b";\nexport const c${i}: number = b;\n`,
			]),
		),
		...overrides,
	};
	for (const [name, content] of Object.entries(files))
		fs.writeFileSync(path.join(workspace, name), content);
	fs.writeFileSync(
		path.join(workspace, ".pi-lens", "lsp.json"),
		JSON.stringify({
			serverOverrides: { typescript: { command: [process.execPath, server] } },
			disabledServers: ["ast-grep", "zizmor", "typos", "opengrep", "deno"],
			warmFiles: ["no-such-warm-file.ts"],
		}),
	);
	const responses: PiFauxReply[] = turns.flatMap((writes, turn) => [
		...writes.map(([name, content]) =>
			step(
				fauxToolCall("write", { path: path.join(workspace, name), content }),
				`writing ${name}`,
			),
		),
		endTurn(`turn ${turn} done`),
		endTurn(`read ${turn}`),
	]);
	const session = await startPiSession({
		root: fixture.root,
		cwd: workspace,
		flags: new Map<string, boolean>([["no-lsp", false]]),
		responses,
	});
	const texts: string[] = [];
	for (const turn of turns.keys()) {
		await session.prompt(`turn ${turn}`);
		const before = session.requests.length;
		await session.prompt(READ_TURN);
		// The injected section rides the read prompt's one request.
		expect(session.requests.length).toBe(before + 1);
		texts.push(requestText(session.requests[before] ?? []));
	}
	expect(session.errors, "every handler resolved").toEqual([]);
	await drainPiSessionWrites();
	// startPiSession pins PI_LENS_HOME at <root>/home.
	const read = readNdjsonRows(path.join(fixture.root, "home", "cascade.log"));
	expect(read.skipped).toBe(0);
	return {
		turns: texts,
		seen: session.requests.map(requestText).join("\n"),
		log: read.rows.filter((row) => String(row.filePath).includes(`/${slug}/`)),
	};
}

/** Ten importers were added, and a cut is on record and told to the agent. */
function expectWidening(
	run: Awaited<ReturnType<typeof runCrossFileTurns>>,
	truncated: boolean,
): void {
	const widening = run.log.find(
		(row) => row.neighborFile === "[blocked-exporter]",
	);
	expect(widening?.diagnosticCount).toBe(10);
	const result = run.log
		.filter(
			(row) =>
				row.phase === "cascade_result" &&
				String(row.filePath).endsWith("/g.ts"),
		)
		.at(-1);
	expect(result?.metadata).toMatchObject({ transitiveTruncated: truncated });
	expect(
		run.seen.includes("transitive expansion was capped"),
		"the agent is told",
	).toBe(truncated);
}

const importerChecked = (text: string): boolean =>
	text.includes("a.ts: 1 error(s)");
const widened = (log: Array<Record<string, unknown>>): number =>
	log.filter((row) => row.neighborFile === "[blocked-exporter]").length;

describe("a blocked primary's importers, once another edit clears it (#6162)", () => {
	it("checks them when the clearing edit is two dependencies below", async () => {
		const run = await runCrossFileTurns(
			"blocked-two-hop",
			[
				[
					["g.ts", G_BROKEN],
					["b.ts", B_SIG2],
				],
				[["g.ts", G_FIXED]],
			],
			9,
		);
		expect(run.turns.map(importerChecked)).toEqual([false, true]);
		// Ten importers, a.ts among them, are the cap: none is dropped.
		expectWidening(run, false);
		// The skip stays on record.
		expect(run.log.some((row) => row.reason === "primary_has_blockers")).toBe(
			true,
		);
	}, 180_000);

	// #3811: the only importer reaches b.ts through a barrel, which the
	// reverse-deps index (direct imports only) does not follow.
	it("checks an importer behind a barrel", async () => {
		const run = await runCrossFileTurns(
			"blocked-barrel",
			[
				[
					["g.ts", G_BROKEN],
					["b.ts", B_SIG2],
				],
				[["g.ts", G_FIXED]],
			],
			0,
			{
				"a.ts": 'import { b } from "./index";\nexport const a: number = b;\n',
				"index.ts": 'export * from "./b";\n',
			},
		);
		expect(run.turns.map(importerChecked)).toEqual([false, true]);
	}, 180_000);

	it("stops widening once the file's own cascade has run", async () => {
		const run = await runCrossFileTurns("blocked-own-clear", [
			[["b.ts", `${B_SIG2}BLOCKER;\n`]],
			// The signature does not change; only the blocker goes.
			[["b.ts", B_SIG2]],
			[["g.ts", `${G_FIXED}// later\n`]],
		]);
		expect(run.turns.slice(0, 2).map(importerChecked)).toEqual([false, true]);
		expect(widened(run.log)).toBe(0);
	}, 180_000);
});

describe("the once-blocked importer lookup's cap (#6162)", () => {
	// Recurrence: importers past the cap were dropped and nothing said so.
	it("reports 11 importers as truncated", async () => {
		const run = await runCrossFileTurns(
			"blocked-cap-11",
			[
				[
					["g.ts", G_BROKEN],
					["b.ts", B_SIG2],
				],
				[["g.ts", G_FIXED]],
			],
			// a.ts is one of them.
			10,
		);
		expectWidening(run, true);
	}, 180_000);
});

describe("which blocked files are remembered (#6162)", () => {
	// Recurrence: a non-code file's cascade returns before the delete, so its
	// mark stayed for the session and 64 of them evicted a source file's.
	it("remembers only files the graph can widen from", async () => {
		const cwd = path.join(fixture.root, "blocked-kinds");
		const runtime = new RuntimeCoordinator();
		const sessionOwner = runtime.captureCascadeCell(runtime.sessionScope);
		for (const name of ["b.ts", "c.yaml", "d.md"])
			await computeCascadeForFile(path.join(cwd, name), cwd, {
				hasBlockers: true,
				sessionOwner,
			});
		const marks = sessionOwner?.cell.blockedExporters;
		expect(marks?.has(normalizeMapKey(path.join(cwd, "b.ts")))).toBe(true);
		expect(marks?.size).toBe(1);
	});
});
