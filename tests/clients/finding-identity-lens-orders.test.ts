/**
 * #6085 review F1: what `lens_diagnostics mode=full` lists when the stored rows
 * meet one server's sweep must not depend on the order the server returned its
 * rows. The merge decided copy by copy, so for stored `alpha` and a sweep of
 * `bravo, alpha` it listed `alpha` twice and dropped `bravo`, while the sweep
 * `alpha, bravo` listed both once (42 of 135 orders listed a message twice).
 *
 * Round 3 (#6085): a sweep of more rows than the stored lane kept its copy of the
 * stored row too, so `alpha, bravo` against stored `alpha` listed `alpha` twice
 * (72 of 160 orders; master 0). Each message is now one row in every order.
 *
 * Driven through the real tool, the real widget store and the real sweep path
 * (the same drive as `finding-identity-table.test.ts`), over every ordered
 * sweep of up to three of four messages against four stored sets. Recurrence
 * it prevents: a merge that reads rows as they arrive.
 *
 * `PRINT_LENS_ORDERS=<file>` writes every case's listing, to compare a tree
 * with another.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	clearWidgetState,
	recordDiagnostics,
} from "../../clients/widget-state.js";
import { createLensDiagnosticsTool } from "../../tools/lens-diagnostics.js";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";
import { removeTempDirSync, setupTestEnvironment } from "./test-utils.js";

const MESSAGES = {
	alpha: "alpha: type str is not assignable to type int",
	bravo: "bravo: attribute is possibly unbound",
	charlie: "charlie: argument missing for parameter",
	// One finding of the first, worded differently by the server.
	delta: "delta: str cannot be assigned to int",
} as const;
type Name = keyof typeof MESSAGES;
const NAMES = Object.keys(MESSAGES) as Name[];
const POOL: Name[] = ["alpha", "bravo", "charlie", "delta"];

const RULE = "reportAssignmentType";
const sequences = (pool: readonly Name[], max: number): Name[][] => {
	const out: Name[][] = [];
	const extend = (prefix: Name[]) => {
		if (prefix.length > 0) out.push(prefix);
		if (prefix.length === max) return;
		for (const name of pool)
			if (!prefix.includes(name)) extend([...prefix, name]);
	};
	extend([]);
	return out;
};
const STORED: Name[][] = [
	[],
	["alpha"],
	["alpha", "bravo"],
	["bravo", "alpha"],
];
const SWEEPS = sequences(POOL, 3);

describe("lens_diagnostics mode=full against the order of the sweep (#6085)", () => {
	let tmp: string;
	let previousDataDir: string | undefined;

	beforeEach(() => {
		clearWidgetState();
		tmp = fs.realpathSync(setupTestEnvironment("pi-lens-6085-orders-").tmpDir);
		previousDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(tmp, ".data");
	});

	afterEach(() => {
		if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
		else process.env.PILENS_DATA_DIR = previousDataDir;
		clearWidgetState();
		removeTempDirSync(tmp);
	});

	/** The names `mode=full` lists, in report order, for one stored set and sweep. */
	async function listed(
		stored: Name[],
		sweep: Name[],
		storedByEslint: Name[] = [],
		eslintLine = 3,
	): Promise<Name[]> {
		clearWidgetState();
		const file = path.join(tmp, "app.py");
		fs.writeFileSync(file, "value: int = 's'\n".repeat(10));
		const past = (Date.now() - 60_000) / 1000;
		fs.utimesSync(file, past, past);
		if (stored.length + storedByEslint.length > 0)
			expect(
				recordDiagnostics(
					file,
					[
						...stored.map((name) => ({ name, tool: "pyright", line: 3 })),
						...storedByEslint.map((name) => ({
							name,
							tool: "eslint",
							line: eslintLine,
						})),
					].map(({ name, tool, line }) => ({
						tool,
						rule: RULE,
						message: MESSAGES[name],
						line,
						column: 5,
						severity: "error",
						semantic: "blocking",
					})),
					9,
				),
			).toBe(true);
		const service = makeLspServiceDouble({
			runWorkspaceDiagnostics: vi.fn(async () => [
				{
					filePath: file,
					// Older than the stored rows' write: the store rejects the sweep and
					// the stored rows stay to meet it in the merge (#1993).
					writeIndex: 3,
					count: sweep.length,
					diagnostics: sweep.map((name) => ({
						severity: 1,
						message: MESSAGES[name],
						source: "Pyright",
						code: RULE,
						range: {
							start: { line: 2, character: 4 },
							end: { line: 2, character: 5 },
						},
					})),
				},
			]),
		});
		const tool = createLensDiagnosticsTool(
			{ readCache: vi.fn(() => undefined) } as never,
			() => tmp,
			() => service as never,
		);
		const result = (await tool.execute(
			"1",
			{ mode: "full", paths: [file] },
			new AbortController().signal,
			null as never,
			{ cwd: tmp } as never,
		)) as { content: Array<{ text: string }> };
		const lines = result.content.flatMap((c) => c.text.split("\n"));
		return lines.flatMap((line) =>
			NAMES.filter((name) => line.includes(MESSAGES[name])),
		);
	}

	const sorted = (names: Name[]) => [...names].sort();

	it("lists each finding once, the same for every order of the sweep, and never loses one", async () => {
		const print: string[] = [];
		const problems: string[] = [];
		for (const stored of STORED) {
			const canonical = new Map<string, string>();
			for (const sweep of SWEEPS) {
				const shown = sorted(await listed(stored, sweep));
				print.push(`stored=${stored} sweep=${sweep} -> ${shown}`);
				const group = sorted(sweep).join(",");
				const first = canonical.get(group);
				if (first === undefined) canonical.set(group, shown.join(","));
				else if (first !== shown.join(","))
					problems.push(
						`stored=[${stored}] sweep=[${sweep}] lists ${shown} where another order of the same rows lists ${first}`,
					);
				// One message is one row, whatever tool reports it (#6085 r3): the
				// stored `alpha` beside a sweep of `alpha, bravo` listed it twice.
				for (const name of new Set(shown))
					if (shown.filter((n) => n === name).length > 1)
						problems.push(
							`stored=[${stored}] sweep=[${sweep}] lists ${name} twice`,
						);
				// A stored row is never dropped, and with nothing stored every
				// message the sweep names is listed (master listed only the first).
				for (const name of stored.length > 0 ? stored : sweep)
					if (!shown.includes(name))
						problems.push(`stored=[${stored}] sweep=[${sweep}] omits ${name}`);
			}
		}
		if (process.env.PRINT_LENS_ORDERS)
			fs.writeFileSync(process.env.PRINT_LENS_ORDERS, print.join("\n") + "\n");
		expect(problems).toEqual([]);
	}, 120_000);

	// The rule's own cells (#5816, the dispatcher's): one tool's messages at a
	// place are one row each; another tool's are copies of the standing lane's
	// unless it reports MORE messages, and then its rows stand beside the
	// standing lane's, each message once (#6085 r3: the copy of the stored row
	// is not listed again).
	it.each<[string, Name[], Name[], Name[]]>([
		["a sweep that repeats the stored row", ["alpha"], ["alpha"], ["alpha"]],
		[
			"a sweep of more rows adds the ones the stored lane lacks",
			["alpha"],
			["alpha", "bravo"],
			["alpha", "bravo"],
		],
		["in the other order", ["alpha"], ["bravo", "alpha"], ["alpha", "bravo"]],
		[
			"a larger sweep's reworded row is another message",
			["alpha"],
			["alpha", "delta"],
			["alpha", "delta"],
		],
		[
			"a sweep of more rows than two stored ones lists each once",
			["alpha", "bravo"],
			["alpha", "bravo", "charlie"],
			["alpha", "bravo", "charlie"],
		],
		[
			"a reworded row of another tool is a copy",
			["alpha"],
			["delta"],
			["alpha"],
		],
		[
			"a sweep of as many rows is a copy",
			["alpha", "bravo"],
			["charlie", "delta"],
			["alpha", "bravo"],
		],
	])("%s", async (_name, stored, sweep, expected) => {
		expect(sorted(await listed(stored, sweep))).toEqual(sorted(expected));
	});

	// #6085 r5 (H6): the report keeps every stored row, so a smaller stored
	// lane's message is in it although the merge chose the other lane. The
	// sweep's copy of it became a second row; master listed one.
	it("lists no second row for a message that another stored lane holds", async () => {
		expect(await listed(["alpha"], ["bravo", "charlie"], ["bravo"])).toEqual([
			"alpha",
			"bravo",
			"charlie",
		]);
		expect(
			await listed(["alpha"], ["alpha", "charlie"], ["delta", "charlie"]),
		).toEqual(["alpha", "delta", "charlie"]);
	});

	// #6085 r5: the same words at another line are another finding. Read by the
	// message alone, a stored row took the sweep's new blocker out of the report.
	it("lists a message again at a line that no stored row holds", async () => {
		expect(sorted(await listed([], ["alpha", "bravo"], ["alpha"], 4))).toEqual([
			"alpha",
			"alpha",
			"bravo",
		]);
	});
});
