// flake-shape: real-process-spawn — the census asks the TypeScript checker, which runs only as the typescript 7 native process; a hand-built symbol table would re-derive the binder, the shape the round-1 review of #6268 failed
/**
 * #6247 slice 2: every LSP method the client sends or handles has a rule row,
 * and every rule row names a method the client sends or handles.
 *
 * Recurrence this file prevents: slice 1's rule list covered the diagnostics
 * path only, while the client sent or answered 46 methods. A send or a handler
 * added with no rule (an edit path, a capability check) gets no spec reading,
 * no default and no nightly row; a rule left behind after its method went
 * names behaviour nothing exercises. The census is
 * `tests/support/lsp-method-census.ts`; its state table is in the slice-2 PR
 * body. The round-1 census matched spellings and failed open on a renamed
 * wrapper, a for-of variable and a catch-all handler outside three files
 * (#6268 review F1, F2, F3); the plants below are those forms and their kin.
 */
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { SPEC_RULES, type SpecRule } from "../../clients/lsp/spec-contract.js";
import { censusSourceFiles } from "../support/ast-census.js";
import {
	type HitForm,
	type MethodCensus,
	type MethodDirection,
	runMethodCensus,
} from "../support/lsp-method-census.js";
import { readWalkedFile, relativePosix } from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

const ROOT = path.resolve(import.meta.dirname, "../..");

/** The client's production source: the code that sends and handles LSP messages. */
const POPULATION_ROOTS = ["clients", "tools", "mcp", "index.ts"];

/** Every source extension: a file the checker cannot read is a hit, not a skip. */
const SOURCE_EXTENSIONS = [
	".ts",
	".mts",
	".cts",
	".tsx",
	".js",
	".mjs",
	".cjs",
	".jsx",
];

const POPULATION = censusSourceFiles(
	POPULATION_ROOTS.map((root) => path.join(ROOT, root)),
	{ extensions: SOURCE_EXTENSIONS, skipTests: true },
).map((file) => relativePosix(ROOT, file));

/** Run the census on the real tree, with `overlay` files laid over it. */
function realCensus(
	overlay: Record<string, string> = {},
	added: readonly string[] = [],
): MethodCensus {
	return runMethodCensus({
		root: ROOT,
		tsconfig: path.join(ROOT, "tsconfig.json"),
		population: [...POPULATION, ...added],
		overlay: Object.fromEntries(
			Object.entries(overlay).map(([rel, text]) => [
				path.join(ROOT, rel),
				text,
			]),
		),
	});
}

/** A project that exists only in memory, beside the repo's node_modules. */
const PLANT_ROOT = path.join(ROOT, ".census-plant");
const PLANT_TSCONFIG = JSON.stringify({
	compilerOptions: {
		target: "ES2022",
		module: "nodenext",
		moduleResolution: "nodenext",
		strict: true,
		noEmit: true,
		allowImportingTsExtensions: true,
		lib: ["ES2022"],
		types: [],
	},
	include: ["**/*.ts"],
});
const PLANT_HEADER = [
	'import type { CancellationToken, MessageConnection, ProgressType } from "vscode-jsonrpc";',
	"declare const c: MessageConnection;",
	"declare const h: () => void;",
	"declare function register(f: unknown): void;",
	"declare function pick(): string;",
	"",
].join("\n");

/** Run the census on in-memory files (`p.ts` by default), each given the header. */
function plant(files: string | Record<string, string>): MethodCensus {
	const sources = typeof files === "string" ? { "p.ts": files } : files;
	const overlay: Record<string, string> = {
		[path.join(PLANT_ROOT, "tsconfig.json")]: PLANT_TSCONFIG,
	};
	for (const [rel, text] of Object.entries(sources))
		overlay[path.join(PLANT_ROOT, rel)] = rel.endsWith(".ts")
			? `${PLANT_HEADER}${text}`
			: text;
	return runMethodCensus({
		root: PLANT_ROOT,
		tsconfig: path.join(PLANT_ROOT, "tsconfig.json"),
		population: Object.keys(sources),
		overlay,
	});
}

const forms = (census: MethodCensus): HitForm[] =>
	census.hits.map((hit) => hit.form);

const sitesOf = (census: MethodCensus): string[] =>
	census.sites.map((s) => `${s.direction} ${s.method} ${s.form}`).sort();

const rules: readonly SpecRule[] = SPEC_RULES;

function methods(census: MethodCensus, direction: MethodDirection): string[] {
	return [
		...new Set(
			census.sites
				.filter((site) => site.direction === direction)
				.map((site) => site.method),
		),
	].sort();
}

function ruled(direction: MethodDirection): string[] {
	return [
		...new Set(
			rules.flatMap((rule) =>
				direction === "send" ? (rule.sends ?? []) : (rule.handles ?? []),
			),
		),
	].sort();
}

describe("LSP method census (#6247)", () => {
	let census: MethodCensus | undefined;
	const real = (): MethodCensus => {
		census ??= realCensus();
		return census;
	};

	it(
		"reads every send and handler as a resolved method, with no hit",
		{ timeout: TREE_WALK_TIMEOUT_MS },
		() => {
			const { hits, sites, wrappers } = real();
			expect(hits).toEqual([]);
			// An emptied population would pass the coverage checks below vacuously.
			expect(POPULATION.length).toBeGreaterThan(400);
			expect(sites.length).toBeGreaterThan(50);
			expect([...wrappers].sort()).toEqual([
				["navRequest", 1],
				["onNotification", 0],
				["safeSendNotification", 1],
				["safeSendRequest", 1],
				["sendFenced", 3],
				["sendRequest", 0],
			]);
		},
	);

	it(
		"gives every sent method a rule, and every rule's sent method a send",
		{ timeout: TREE_WALK_TIMEOUT_MS },
		() => {
			expect(methods(real(), "send")).toEqual(ruled("send"));
		},
	);

	it(
		"gives every handled method a rule, and every rule's handled method a handler",
		{ timeout: TREE_WALK_TIMEOUT_MS },
		() => {
			expect(methods(real(), "handle")).toEqual(ruled("handle"));
		},
	);

	it(
		"finds a wire rule's method only on the wire, and every other method in source",
		{ timeout: TREE_WALK_TIMEOUT_MS },
		() => {
			const wire = new Set(
				real()
					.sites.filter((site) => site.form === "wire")
					.map((site) => site.method),
			);
			const source = new Set(
				real()
					.sites.filter((site) => site.form !== "wire")
					.map((site) => site.method),
			);
			const misfiled = rules.flatMap((rule) =>
				[...(rule.sends ?? []), ...(rule.handles ?? [])]
					.filter((method) =>
						rule.census === "wire"
							? !wire.has(method) || source.has(method)
							: !source.has(method),
					)
					.map((method) => `${rule.id}: ${method}`),
			);
			expect(misfiled).toEqual([]);
			expect([...wire]).toEqual(["$/cancelRequest"]);
		},
	);
});

describe("the census fails closed on the real tree (#6268 review r1)", () => {
	const client = readWalkedFile(path.join(ROOT, "clients/lsp/client.ts")) ?? "";
	const SEND_LINE =
		"await connection.sendNotification(method as never, ...paramsArgs(params));";

	it(
		"refuses safeSendNotification sending a for-of variable (F2)",
		{ timeout: TREE_WALK_TIMEOUT_MS },
		() => {
			expect(client).toContain(SEND_LINE);
			const census = realCensus({
				"clients/lsp/client.ts": client.replace(
					SEND_LINE,
					`for (const method of ["workspace/didChangeFoo"]) ${SEND_LINE}`,
				),
			});
			expect(forms(census)).toContain("widened");
		},
	);

	it(
		"follows navRequest through a renamed re-export to an unruled method (F1)",
		{ timeout: TREE_WALK_TIMEOUT_MS },
		() => {
			const census = realCensus(
				{
					"clients/lsp/client.ts": `${client}\nexport { navRequest as nr };\n`,
					"clients/lsp/planted-nr.ts": [
						'import { nr } from "./client.ts";',
						"export const go = (s: Parameters<typeof nr>[0]) =>",
						'\tnr(s, "textDocument/foldingRange", {});',
						"",
					].join("\n"),
				},
				["clients/lsp/planted-nr.ts"],
			);
			expect(methods(census, "send")).toContain("textDocument/foldingRange");
			expect(ruled("send")).not.toContain("textDocument/foldingRange");
		},
	);

	it(
		"refuses a catch-all handler in a clients/ file of its own (F3)",
		{ timeout: TREE_WALK_TIMEOUT_MS },
		() => {
			const census = realCensus(
				{
					"clients/lsp/planted-catch-all.ts": [
						'import type { MessageConnection } from "vscode-jsonrpc";',
						"export const b = (k: MessageConnection) =>",
						"\tk.onUnhandledNotification(() => {});",
						"",
					].join("\n"),
				},
				["clients/lsp/planted-catch-all.ts"],
			);
			expect(forms(census)).toEqual(["catch-all"]);
		},
	);
});

describe("the census admits only its known-good forms (#6247)", () => {
	it("reads a literal, a const, a literal union and a commented argument", () => {
		const census = plant(`
			c.sendNotification("exit");
			const m = "shutdown";
			c.sendRequest(m, {});
			declare const u: "a/b" | "c/d";
			c.sendRequest(u);
			c.sendNotification(/* note */ "initialized");
		`);
		expect(census.hits).toEqual([]);
		expect(sitesOf(census)).toEqual([
			"send a/b union",
			"send c/d union",
			"send exit literal",
			"send initialized literal",
			"send shutdown literal",
		]);
	});

	it("reads a wrapper parameter, the library's cancel and $/progress", () => {
		const census = plant(`
			declare const token: CancellationToken;
			declare const type: ProgressType<number>;
			async function send(
				/* the connection */ k: MessageConnection,
				method: string,
				t: CancellationToken,
			) {
				return k.sendRequest(method as never, {}, t);
			}
			void send(c, "textDocument/hover", token);
			c.onNotification("window/showMessage", h);
			c.onProgress(type, 1, h);
			void c.sendProgress(type, 1, 2);
		`);
		expect(census.hits).toEqual([]);
		expect(sitesOf(census)).toEqual([
			"handle $/progress literal",
			"handle window/showMessage literal",
			"send $/cancelRequest wire",
			"send $/progress literal",
			"send textDocument/hover literal",
		]);
		expect([...census.wrappers]).toEqual([["send", 1]]);
	});

	it("follows a wrapper renamed, re-exported, named as an expression, or a method", () => {
		const census = plant({
			"w.ts": `
				export function navRequest(k: MessageConnection, m: string) {
					return k.sendRequest(m);
				}
				export { navRequest as nr };
				export const send = function forward(k: MessageConnection, m: string) {
					void k.sendNotification(m);
				};
				export class Box {
					constructor(private readonly k: MessageConnection) {}
					post(m: string) {
						void this.k.sendNotification(m);
					}
				}
				export type Reply = ReturnType<typeof navRequest>;
			`,
			"u.ts": `
				import { Box, navRequest as nav2, nr, send } from "./w.ts";
				void nr(c, "a/1");
				void nav2(c, "a/2");
				send(c, "a/3");
				new Box(c).post("a/4");
			`,
		});
		expect(census.hits).toEqual([]);
		expect(census.sites.map((s) => s.method).sort()).toEqual([
			"a/1",
			"a/2",
			"a/3",
			"a/4",
		]);
		expect([...census.wrappers.keys()].sort()).toEqual([
			"navRequest",
			"post",
			"send",
		]);
	});

	it("leaves the everyday names to their own symbols, and reads no comment or bare string", () => {
		const census = plant(`
			declare const options: { onProgress(n: number): void };
			options.onProgress(3);
			declare const logger: { trace(...a: unknown[]): void };
			logger.trace("x", 1, true);
			export const level = "trace";
			// c.sendRequest("textDocument/rename", {});
			export const known = "workspace/applyEdit";
		`);
		expect(census.hits).toEqual([]);
		expect(census.sites).toEqual([]);
	});

	it("admits a trace that cannot send $/setTrace", () => {
		const census = plant(`
			declare const v: Parameters<MessageConnection["trace"]>[0];
			declare const t: Parameters<MessageConnection["trace"]>[1];
			void c.trace(v, t);
			void c.trace(v, t, false);
			void c.trace(v, t, { sendNotification: false });
			void c.trace(v, t, {});
		`);
		expect(census.hits).toEqual([]);
	});

	it.each([
		["a reassigned let", "let m = 'exit';\nc.sendNotification(m);", "widened"],
		["a concatenation", "c.sendRequest('textDocument/' + 'hover');", "widened"],
		["a template", "c.sendRequest(`textDocument/${pick()}`);", "widened"],
		[
			"a member read",
			"declare const table: Record<string, string>;\nc.sendRequest(table.exit);",
			"widened",
		],
		["a call result", "c.sendRequest(pick());", "widened"],
		[
			"a union with a non-literal member",
			"declare const u: 'a/b' | undefined;\nc.sendNotification(u as never);",
			"widened",
		],
		[
			"an assertion over a string",
			"c.sendNotification(pick() as 'exit');",
			"widened",
		],
		// #6268 verify F17: each layer the census looks through, so the type is
		// the checker's and never the assertion's.
		[
			"an angle-bracket assertion",
			"c.sendNotification(<'exit'>pick());",
			"widened",
		],
		[
			"a parenthesised assertion",
			"c.sendNotification((pick() as 'exit'));",
			"widened",
		],
		[
			"a non-null assertion",
			"c.sendNotification((pick() as 'exit' | undefined)!);",
			"widened",
		],
		// #6268 verify F16: a send through a handle typed by anything but the
		// library's own declaration.
		[
			"a send through a local interface",
			"interface Sender { sendNotification(m: string): void }\nconst s: Sender = c;\ns.sendNotification('secret/x');",
			"foreign",
		],
		[
			"a send through a generic constraint",
			"function g<T extends { sendNotification(m: string): unknown }>(t: T) { t.sendNotification('secret/x'); }\ng(c);",
			"foreign",
		],
		[
			"a send through a class that implements the connection",
			"declare class Conn implements Pick<MessageConnection, 'sendNotification'> { sendNotification(m: string): Promise<void>; }\nnew Conn().sendNotification('secret/x');",
			"foreign",
		],
		[
			"an unrelated local named like a wrapper",
			"function w(k: MessageConnection, m: string) { k.sendNotification(m); }\nw(c, 'exit');\n{ const w = (m: string) => m; w('x'); }",
			"foreign",
		],
		[
			"a for-of variable",
			"for (const m of ['x/y']) c.sendNotification(m);",
			"widened",
		],
		[
			"a destructured binding",
			"declare const o: { m: string };\nconst { m } = o;\nc.sendNotification(m);",
			"widened",
		],
		["a missing method", "c.sendNotification();", "unseen"],
		[
			"a spread method",
			"declare const a: ['exit'];\nc.sendNotification(...a);",
			"unseen",
		],
		[
			"an any-typed connection",
			"declare const a: any;\na.sendRequest('x/y');",
			"unresolved",
		],
		// Split so a computed-call needle elsewhere does not read the plant.
		[
			"a computed callee",
			"declare const verb: string;\n(c as any)[verb]" + "('exit');",
			"computed-callee",
		],
		[
			"a computed callee typed as a primitive",
			"declare const k: 'sendNotification';\nc[k]" + "('exit');",
			"computed-callee",
		],
		[
			"a string spelling a primitive",
			"Reflect.get(c, 'sendRequest');",
			"needle-as-string",
		],
		[
			"an anonymous wrapper",
			"register((k: MessageConnection, m: string) => k.sendNotification(m));",
			"anonymous-wrapper",
		],
		["an alias", "const s = c.sendRequest;\nvoid s;", "aliased"],
		["a destructure", "const { onRequest } = c;\nvoid onRequest;", "aliased"],
		["a call through .call", "c.sendNotification.call(c, 'exit');", "aliased"],
		["a primitive passed as a value", "register(c.onNotification);", "aliased"],
		[
			"a wrapper passed as a value",
			"function w(k: MessageConnection, m: string) { k.sendNotification(m); }\nregister(w);",
			"aliased",
		],
		[
			"a wrapper sending two parameters",
			"function w(k: MessageConnection, m: string, n: string) { k.sendNotification(m); k.sendNotification(n); }\nw(c, 'a/b', 'x/secret');",
			"two-edges",
		],
		[
			"a wrapper sending and handling one parameter",
			"function w(k: MessageConnection, m: string) { k.sendNotification(m); k.onNotification(m, h); }\nw(c, 'a/b');",
			"two-edges",
		],
		["a catch-all handler", "c.onUnhandledNotification(h);", "catch-all"],
		["a catch-all progress handler", "c.onUnhandledProgress(h);", "catch-all"],
		[
			"a sendProgress that is not the library's",
			"declare const o: { sendProgress(): void };\no.sendProgress();",
			"catch-all",
		],
		[
			"a trace that sends $/setTrace",
			"void c.trace(0, h, true);",
			"trace-sends",
		],
		[
			"a trace with sendNotification",
			"declare const on: boolean;\nvoid c.trace(0, h, { sendNotification: on });",
			"trace-sends",
		],
		// CodeRabbit on #6268: a value typed without `sendNotification` may
		// still carry it at run time; only a fresh literal proves its keys.
		[
			"a trace option typed without sendNotification",
			"declare const o: { traceFormat: 'json' };\nvoid c.trace(0, h, o);",
			"trace-sends",
		],
		[
			"a trace option literal with a spread",
			"declare const o: { traceFormat: 'json' };\nvoid c.trace(0, h, { ...o });",
			"trace-sends",
		],
		[
			"a trace option literal with a computed key",
			"declare const k: string;\nvoid c.trace(0, h, { [k]: true });",
			"trace-sends",
		],
		[
			"a trace with a spread option",
			"declare const a: [0, () => void, true];\nvoid c.trace(...a);",
			"trace-sends",
		],
	] as const)("refuses %s", (_name, source, form) => {
		expect(forms(plant(source))).toContain(form);
	});

	it.each([
		["an assignment", "m = 'x/y';", "written"],
		["a compound assignment", "m += '';", "written"],
		["a destructuring assignment", "[m] = ['x/y'];", "written"],
		[
			"an object destructuring assignment",
			"({ m } = { m: 'x/y' });",
			"written",
		],
		["a for-of head", "for (m of ['x/y']) break;", "written"],
		["a for-in head", "for (m in {}) break;", "written"],
		["an increment", "m++;", "written"],
		["a decrement", "--m;", "written"],
		["a parenthesised assignment", "(m) = 'x/y';", "written"],
		["an asserted assignment", "(m as string) = 'x/y';", "written"],
		["a non-null assignment", "m! = 'x/y';", "written"],
		["a spread in an array pattern", "[...m] = [] as never;", "written"],
		["a spread in an object pattern", "({ ...m } = {} as never);", "written"],
		[
			"a property in an object pattern",
			"({ k: m } = { k: 'x/y' });",
			"written",
		],
		[
			"a for-of declaration",
			"for (const m of ['x/y']) k.sendNotification(m);",
			"widened",
		],
		[
			"a catch binding",
			"try { pick(); } catch (m) { k.sendNotification(m as never); }",
			"widened",
		],
		[
			"a nested declaration",
			"{ const m = pick(); k.sendNotification(m); }",
			"widened",
		],
		[
			"a nested class",
			"{ class m {} k.sendNotification(m as never); }",
			"widened",
		],
	] as const)(
		"refuses a wrapper whose parameter meets %s",
		(_name, body, form) => {
			const census = plant(`
			function w(k: MessageConnection, m: string) {
				${body}
				k.sendNotification(m);
			}
			w(c, "exit");
		`);
			expect(forms(census)).toContain(form);
		},
	);

	it.each([
		[
			"a rest parameter",
			"function w(k: MessageConnection, ...m: string[]) { k.sendNotification(m as never); }\nw(c, 'exit');",
		],
		[
			"a this parameter",
			"function w(this: void, k: MessageConnection, m: string) { k.sendNotification(m); }\nw(c, 'exit', 'x/secret');",
		],
	] as const)("refuses a wrapper whose method is %s", (_name, source) => {
		const census = plant(source);
		expect(forms(census)).toContain("widened");
		expect(census.sites).toEqual([]);
	});

	it("follows a type alias, an intersection and a Pick of the connection", () => {
		const census = plant(`
			type Alias = MessageConnection;
			declare const a: Alias;
			declare const b: MessageConnection & { extra: 1 };
			declare const p: Pick<MessageConnection, "sendNotification">;
			void a.sendNotification("a/1");
			void b.sendNotification("a/2");
			void p.sendNotification("a/3");
		`);
		expect(census.hits).toEqual([]);
		expect(census.sites.map((s) => s.method).sort()).toEqual([
			"a/1",
			"a/2",
			"a/3",
		]);
	});

	it("refuses a wrapper reached through an any", () => {
		const census = plant(`
			export function nav(k: MessageConnection, m: string) {
				return k.sendRequest(m);
			}
			declare const mod: any;
			mod.nav(c, "x/y");
		`);
		expect(forms(census)).toEqual(["unresolved"]);
	});

	it("follows a wrapper's callers, and refuses a non-literal one", () => {
		const census = plant(`
			function send(k: MessageConnection, method: string) {
				return k.sendNotification(method);
			}
			void send(c, "exit");
			void send(c, pick());
		`);
		expect(census.sites.map((s) => s.method)).toEqual(["exit"]);
		expect(forms(census)).toEqual(["widened"]);
	});

	it("refuses a population file the checker cannot read", () => {
		const census = plant({ "p.ts": "", "q.mjs": "export {};\n" });
		expect(census.hits).toEqual([
			{ file: "q.mjs", line: 0, form: "unchecked", text: "q.mjs" },
		]);
	});
});
