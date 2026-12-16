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
 * body. The plants below are the forms it must refuse, each one a spelling
 * the census was not written around.
 */
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { SPEC_RULES, type SpecRule } from "../../clients/lsp/spec-contract.js";
import { censusSourceFiles } from "../support/ast-census.js";
import {
	type CensusFile,
	type MethodCensus,
	type MethodDirection,
	runMethodCensus,
	type TypeResolver,
} from "../support/lsp-method-census.js";
import { readWalkedFile, relativePosix } from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

const ROOT = path.resolve(import.meta.dirname, "../..");

/** The client's production source: the code that sends and handles LSP messages. */
const POPULATION_ROOTS = ["clients", "tools", "mcp", "index.ts"];

/**
 * The files that import vscode-jsonrpc or name its `MessageConnection`, where
 * the everyday-named primitives (`onProgress`, `trace`) are read. A file that
 * starts holding a connection joins this list on purpose, never silently.
 */
const BOUND_FILES = [
	"clients/deps/vscode-jsonrpc.ts",
	"clients/install-diagnostics.ts",
	"clients/lsp/client.ts",
];

/**
 * The two non-literal method arguments, each resolved through a closed type.
 * Every claim is checked against the source; a widened type, a changed
 * binding or a vanished site is a hit.
 */
const RESOLVERS: readonly TypeResolver[] = [
	{
		file: "clients/lsp/client.ts",
		inFunction: "clientPingLiveness",
		expression: "probe.method",
		binding: { name: "probe", value: /^chooseLivenessProbe\(state\)$/ },
		source: {
			file: "clients/lsp/client.ts",
			owner: "LivenessProbe",
			property: "method",
		},
		why: "the liveness ping picks one of three read-only requests by advertised capability (#1969)",
	},
	{
		file: "clients/lsp/client.ts",
		inFunction: "setupIncomingHandlers",
		expression: "analyzedNotification",
		binding: {
			name: "analyzedNotification",
			value:
				/^getStrategy\( state\.serverId, state\.launchVariant, \)\.emptyUntilAnalyzed$/,
		},
		source: {
			file: "clients/lsp/wait-policy/strategies.ts",
			owner: "DiagnosticStrategy",
			property: "emptyUntilAnalyzed",
		},
		why: "a server's analyzed-version notice is a strategy field (#6050)",
	},
];

function population(): CensusFile[] {
	const out: CensusFile[] = [];
	for (const file of censusSourceFiles(
		POPULATION_ROOTS.map((root) => path.join(ROOT, root)),
		{ extensions: [".ts", ".mts", ".mjs", ".js"], skipTests: true },
	)) {
		const source = readWalkedFile(file);
		if (source !== undefined)
			out.push({ file: relativePosix(ROOT, file), source });
	}
	return out;
}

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

/** One in-memory file, for the plants. */
const plant = (source: string, file = "clients/lsp/planted.ts") =>
	runMethodCensus([{ file, source: `import "vscode-jsonrpc";\n${source}` }]);

describe("LSP method census (#6247)", () => {
	let census: MethodCensus | undefined;
	const real = (): MethodCensus => {
		census ??= runMethodCensus(population(), RESOLVERS);
		return census;
	};

	it(
		"reads every send and handler as a resolved method, with no hit",
		{ timeout: TREE_WALK_TIMEOUT_MS },
		() => {
			const { hits, sites, wrappers, boundFiles } = real();
			expect(hits).toEqual([]);
			// An emptied population would pass the coverage checks below vacuously.
			expect(sites.length).toBeGreaterThan(50);
			expect([...wrappers.keys()].sort()).toEqual([
				"navRequest",
				"safeSendNotification",
				"safeSendRequest",
				"sendFenced",
			]);
			expect([...boundFiles].sort()).toEqual(BOUND_FILES);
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

describe("the census admits only its known-good forms (#6247)", () => {
	it("reads a literal, a wrapper parameter and the library's cancel", () => {
		const census = plant(`
			async function send(c, method: string, params) {
				return c.sendRequest(method as never, params, token);
			}
			function go(c) {
				void send(c, "textDocument/hover", {});
				c.onNotification("window/showMessage", () => {});
				c.onProgress(token, () => {});
			}
		`);
		expect(census.hits).toEqual([]);
		expect(
			census.sites.map((s) => `${s.direction} ${s.method} ${s.form}`).sort(),
		).toEqual([
			"handle $/progress literal",
			"handle window/showMessage literal",
			"send $/cancelRequest wire",
			"send textDocument/hover literal",
		]);
	});

	it("sees nothing in a comment or in a method-shaped string that is not a method argument", () => {
		const census = plant(`
			// c.sendRequest("textDocument/rename", {});
			const known = "workspace/applyEdit";
			if (registration.method === "textDocument/diagnostic") log(known);
		`);
		expect(census.sites).toEqual([]);
		expect(census.hits).toEqual([]);
	});

	it.each([
		[
			"an alias",
			"const send = c.sendRequest;\nsend('textDocument/hover', {});",
			"aliased",
		],
		[
			"a destructure",
			"const { onRequest } = c;\nonRequest('x/y', h);",
			"aliased",
		],
		[
			"a call through .call",
			"c.sendNotification.call(c, 'exit', {});",
			"aliased",
		],
		["a primitive passed as a value", "register(c.onNotification);", "aliased"],
		[
			"a concatenated method",
			"c.sendRequest('textDocument/' + 'hover', {});",
			"computed",
		],
		[
			"a templated method",
			"c.sendRequest(`textDocument/${kind}`, {});",
			"computed",
		],
		[
			"an escaped literal",
			"c.sendRequest('textDocument\\u002fhover', {});",
			"computed",
		],
		[
			"a local variable",
			"const m = 'exit';\nc.sendNotification(m, {});",
			"via-variable",
		],
		["a member read", "c.sendNotification(table.exit, {});", "via-variable"],
		["a type object", "c.sendRequest(HoverRequest.type, {});", "via-variable"],
		["a method from a call", "c.sendRequest(pick(), {});", "computed"],
		["a quoted needle", "c['sendRequest']('exit', {});", "needle-as-string"],
		// Split so the seam guard's computed-call needle does not read the plant.
		["a computed callee", "c[verb]" + "('exit', {});", "computed-callee"],
		["a catch-all handler", "c.onUnhandledNotification(h);", "unknown"],
		["a trace that sends $/setTrace", "void c.trace(v, t, true);", "unknown"],
		[
			"a trace with sendNotification",
			"void c.trace(v, t, { sendNotification: on });",
			"unknown",
		],
		[
			"a trace with a spread option",
			"void c.trace(v, t, { ...opts });",
			"unknown",
		],
		["a missing method", "c.sendNotification();", "unknown"],
		// A label is not an identifier leaf: only the count check sees it.
		[
			"a labelled needle",
			"sendRequest: for (;;) break sendRequest;",
			"uncounted",
		],
	] as const)("refuses %s", (_name, source, form) => {
		const census = plant(source);
		expect(census.hits.map((hit) => hit.form)).toContain(form);
	});

	it("refuses a wrapper whose method parameter is reassigned or shadowed", () => {
		for (const body of [
			"method = 'exit'; return c.sendNotification(method, {});",
			"{ const method = pick(); return c.sendNotification(method, {}); }",
		]) {
			const census = plant(`function send(c, method) { ${body} }`);
			expect(
				census.hits.map((hit) => hit.form),
				body,
			).toContain("via-variable");
		}
	});

	it("refuses a wrapper with no name to follow", () => {
		const census = plant(
			"register((c, method) => c.sendNotification(method, {}));",
		);
		expect(census.hits.map((hit) => hit.form)).toContain("via-variable");
	});

	it("follows a wrapper's callers, and refuses a non-literal one", () => {
		const census = plant(`
			function send(c, method) { return c.sendNotification(method, {}); }
			send(c, "exit");
			send(c, name);
		`);
		expect(census.sites.map((s) => s.method)).toEqual(["exit"]);
		expect(census.hits.map((hit) => hit.form)).toEqual(["via-variable"]);
	});

	it("counts the everyday-named primitives only in a file bound to vscode-jsonrpc", () => {
		const census = runMethodCensus([
			{
				file: "tools/unbound.ts",
				source: "options.onProgress(3);\nlogger.trace('x', y, true);",
			},
		]);
		expect(census.hits).toEqual([]);
		expect(census.sites).toEqual([]);
		expect(census.boundFiles).toEqual([]);
	});

	it("resolves a declared expression through its closed union, and refuses a widened type or a moved binding", () => {
		const resolver: TypeResolver = {
			file: "clients/lsp/planted.ts",
			inFunction: "ping",
			expression: "probe.method",
			binding: { name: "probe", value: /^choose\(\)$/ },
			source: {
				file: "clients/lsp/planted.ts",
				owner: "Probe",
				property: "method",
			},
			why: "plant",
		};
		const source = (type: string, bind: string) => `
			interface Probe { method: ${type}; }
			function ping(c) {
				const probe = ${bind};
				return c.sendRequest(probe.method, {});
			}
		`;
		const run = (type: string, bind: string) =>
			runMethodCensus(
				[{ file: resolver.file, source: source(type, bind) }],
				[resolver],
			);
		const closed = run('"a/b" | "c/d"', "choose()");
		expect(closed.hits).toEqual([]);
		expect(closed.sites.map((s) => s.method).sort()).toEqual(["a/b", "c/d"]);
		for (const [type, bind] of [
			["string", "choose()"],
			['"a/b" | string', "choose()"],
			['"a/b" | Other', "choose()"],
			['"a/b"', "other()"],
		]) {
			const census = run(type, bind);
			expect(
				census.hits.map((hit) => hit.form),
				`${type} / ${bind}`,
			).toContain("via-variable");
			expect(census.sites, `${type} / ${bind}`).toEqual([]);
		}
	});
});
