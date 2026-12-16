/**
 * #6001: one sweep enforces every shared kernel in the registry
 * (`tests/support/kernel-registry.ts`). It replaces the path-identity sweep
 * (#4689) and the project JSON read ratchet (#5980), whose recurrences are
 * now the `path-identity` and `project-json-read` rows.
 *
 * Recurrences: before #4689 the read guard, the bash attribution subtraction,
 * analysis-root and the diagnostics tool each derived a path identity with a
 * raw `realpath` or a raw `path.resolve` key, and each disagreed with the
 * POSIX key for a symlinked file (AGENTS.md shape 1). Before #5980,
 * `tsconfig.json` and `.pi-lens.json` were parsed with a bare
 * `JSON.parse(fs.readFileSync(...))`, so a BOM file read as "no config". Each
 * fix moved the sites onto the owner; this sweep keeps the next one off.
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
	auditKernel,
	censusKernel,
	floorOf,
	floorProblems,
	KERNELS,
	type Kernel,
	type KernelCensus,
	type KernelException,
	MIN_SCANNED_FILES,
	rowProblems,
	SCAN_ROOT_FILES,
	SCAN_ROOTS,
	type ScannedFile,
} from "../support/kernel-registry.js";
import { CLIMB_NAMES } from "../support/project-root-scan.js";
import {
	assertNonEmptyScan,
	listSourceFiles,
	readWalkedFile,
	relativePosix,
} from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);

// One walk and one census per kernel for the whole file: each walk and each
// matcher pass over the tree costs gigabytes of peak memory, and the live
// describe blocks share the result (#6019 verify V1: three walks peaked at
// 3992 MB, over the 2048 MB per-worker budget; one walk is 1495 MB).
let scanned: ScannedFile[] | undefined;
const censuses = new Map<string, Promise<KernelCensus>>();

function runtimeFiles(): ScannedFile[] {
	if (scanned !== undefined) return scanned;
	const files: ScannedFile[] = [];
	for (const absolute of [
		...SCAN_ROOTS.flatMap((tree) =>
			listSourceFiles(path.join(REPO_ROOT, tree), { skipTests: true }),
		),
		...SCAN_ROOT_FILES.map((file) => path.join(REPO_ROOT, file)),
	]) {
		const source = readWalkedFile(absolute);
		if (source !== undefined)
			files.push({ rel: relativePosix(REPO_ROOT, absolute), source });
	}
	scanned = files;
	return files;
}

function liveCensus(entry: Kernel): Promise<KernelCensus> {
	let census = censuses.get(entry.id);
	if (census === undefined) {
		census = censusKernel(entry, runtimeFiles());
		censuses.set(entry.id, census);
	}
	return census;
}

function kernel(id: string): Kernel {
	const found = KERNELS.find((candidate) => candidate.id === id);
	if (found === undefined) throw new Error(`no kernel ${id}`);
	return found;
}

/** The kernel with its rows replaced, so a plant is judged on its own. */
function withRows(
	base: Kernel,
	exceptions: Readonly<Record<string, KernelException>>,
): Kernel {
	return { ...base, exceptions };
}

const PATH_IDENTITY = withRows(kernel("path-identity"), {});
const JSON_READ = withRows(kernel("project-json-read"), {});
const PROJECT_ROOT = withRows(kernel("project-root"), {});
const REASON = "a planted row's reason, long enough to count as one";

/** The problems one planted file raises against a kernel with no rows. */
function plant(base: Kernel, ...lines: string[]): Promise<string[]> {
	return auditKernel(base, [
		{ rel: "clients/planted.ts", source: lines.join("\n") },
	]);
}

describe("kernel registry sweep (#6001)", () => {
	it(
		"keeps every primitive inside its owner and its pinned rows",
		async () => {
			const files = runtimeFiles();
			const problems: string[] = [];
			for (const entry of KERNELS) {
				// Re-pin from the live census: `PI_LENS_PRINT_PINS=1`. A raw stderr
				// write, since vitest drops a passing test's console output.
				const census = await liveCensus(entry);
				if (process.env.PI_LENS_PRINT_PINS === "1")
					for (const [row, sites] of census.sites)
						process.stderr.write(
							`PIN\t${JSON.stringify(row)}: { sites: ${JSON.stringify(sites.map((site) => site.key))} }\n`,
						);
				assertNonEmptyScan(
					`kernel ${entry.id}: runtime files read`,
					census.scanned,
					MIN_SCANNED_FILES,
				);
				problems.push(
					...floorProblems(entry, census),
					...(await auditKernel(entry, files, census)),
				);
			}
			// Each kernel's problems carry its own remedy, so one run names them all.
			expect(problems).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it("gives every row a known primitive, its site keys, a reason and an order", async () => {
		expect(KERNELS.flatMap(rowProblems)).toEqual([]);
		expect(new Set(KERNELS.map((entry) => entry.id)).size).toBe(KERNELS.length);
	});
});

// AGENTS.md shape 69: a detector that lists the spellings it knows passes the
// next one. Each plant is a new, unpinned file; each must red, except the
// comment and string plants, which are prose.
describe("kernel registry sweep: planted bypasses", () => {
	it("reds a raw realpath, a path.resolve key, a climb and a file URI", async () => {
		const problems = (
			await plant(
				PATH_IDENTITY,
				'import * as fs from "node:fs";',
				'import * as path from "node:path";',
				'import { pathToFileURL } from "node:url";',
				"export const real = (p: string) => fs.realpathSync(p);",
				"const seen = new Map<string, number>();",
				"export const mark = (p: string) => seen.set(path.resolve(p), 1);",
				"export function up(dir: string) {",
				"\twhile (dir !== path.dirname(dir)) dir = path.dirname(dir);",
				"\treturn dir;",
				"}",
				"export const uri = (p: string) => pathToFileURL(p).href;",
			)
		).join("\n");
		for (const primitive of PATH_IDENTITY.primitives)
			expect(problems).toMatch(
				new RegExp(
					`clients/planted\\.ts#${primitive} \\S+@\\d+ \\(pinned nothing\\)`,
				),
			);
	});

	it("reds a project JSON file read and parsed outside the reader", async () => {
		expect(
			(
				await plant(
					JSON_READ,
					'import * as fs from "node:fs";',
					'export const load = (p: string) => JSON.parse(fs.readFileSync(p, "utf8"));',
				)
			).join("\n"),
		).toMatch(
			/clients\/planted\.ts#json-parse-of-file-text \S+@1 \(pinned nothing\)/,
		);
	});

	it("reds an aliased primitive", async () => {
		expect(
			(
				await plant(
					PATH_IDENTITY,
					'import * as fs from "node:fs";',
					"const canon = fs.realpathSync;",
					"export const real = (p: string) => canon(p);",
				)
			).join("\n"),
		).toMatch(/clients\/planted\.ts#raw-realpath \S+@1 \(pinned nothing\)/);
		expect(
			(
				await plant(
					JSON_READ,
					'import { readFileSync } from "node:fs";',
					"const parse = JSON.parse;",
					'export const load = (p: string) => parse(readFileSync(p, "utf8"));',
				)
			).join("\n"),
		).toMatch(
			/clients\/planted\.ts#json-parse-of-file-text \S+@1 \(pinned nothing\)/,
		);
	});

	it("reds a computed member reach of a primitive", async () => {
		expect(
			(
				await plant(
					PATH_IDENTITY,
					'import * as fs from "node:fs";',
					'export const real = (p: string) => fs["realpathSync"](p);',
				)
			).join("\n"),
		).toMatch(/clients\/planted\.ts#raw-realpath \S+@1 \(pinned nothing\)/);
		expect(
			(
				await plant(
					JSON_READ,
					'import * as fs from "node:fs";',
					'export const load = (p: string) => JSON["parse"](fs.readFileSync(p, "utf8"));',
				)
			).join("\n"),
		).toMatch(
			/clients\/planted\.ts#json-parse-of-file-text \S+@1 \(pinned nothing\)/,
		);
	});

	it("passes a bypass that sits only in a comment or a template's prose", async () => {
		expect(
			await plant(
				PATH_IDENTITY,
				'import * as path from "node:path";',
				"// fs.realpathSync(p) and seen.set(path.resolve(p), 1) would bypass the seam",
				"/* while (dir !== path.dirname(dir)) dir = path.dirname(dir); */",
				"export const join = (a: string) => path.join(a, 'b');",
			),
		).toEqual([]);
		expect(
			await plant(
				JSON_READ,
				'import * as fs from "node:fs";',
				"// JSON.parse(fs.readFileSync(p)) would read a BOM as a syntax error",
				'export const note = "JSON.parse(readFileSync(p))";',
				"export const text = fs.existsSync;",
			),
		).toEqual([]);
	});

	it("passes the owner's own use of its primitive", async () => {
		const source = [
			'import * as fs from "node:fs";',
			"export const real = (p: string) => fs.realpathSync(p);",
		].join("\n");
		expect(
			await auditKernel(PATH_IDENTITY, [{ rel: PATH_IDENTITY.owner, source }]),
		).toEqual([]);
		expect(
			await auditKernel(PATH_IDENTITY, [{ rel: "clients/other.ts", source }]),
		).not.toEqual([]);
	});
});

// #6086: a new nearest-marker climb outside clients/tool-cwd.ts is a new
// answer to "which directory is this file's project" that the agreement grid
// never sees. The three plants are the spellings the matcher was not written
// around (STATE_TABLE in the PR body); each reds at the name it had to spell.
describe("kernel registry sweep: project-root plants (#6086)", () => {
	const climb = /clients\/planted\.ts#root-climb \S+@\d+ \(pinned nothing\)/;

	it("reds a direct climb and an aliased import of the walk", async () => {
		expect(
			(
				await plant(
					PROJECT_ROOT,
					'import { findNearestMarkerRoot } from "./path-utils.js";',
					'export const root = (d: string) => findNearestMarkerRoot(d, ["x.toml"]);',
				)
			).join("\n"),
		).toMatch(climb);
		expect(
			(
				await plant(
					PROJECT_ROOT,
					'import { walkUpDirs as up } from "./path-utils.js";',
					"export function root(d: string) {",
					"\tfor (const dir of up(d)) return dir;",
					"}",
				)
			).join("\n"),
		).toMatch(climb);
	});

	it("reds an indirect call and a value reached through a namespace binding", async () => {
		expect(
			(
				await plant(
					PROJECT_ROOT,
					'import * as pu from "./path-utils.js";',
					"const pick = [pu.findNearestContaining][0];",
					'export const root = (d: string) => pick(d, ["go.mod"]);',
				)
			).join("\n"),
		).toMatch(climb);
		expect(
			(
				await plant(
					PROJECT_ROOT,
					'import * as pu from "./path-utils.js";',
					'const walk = pu["walkUpDirs"];',
					"export const first = (d: string) => [...walk(d)][0];",
				)
			).join("\n"),
		).toMatch(climb);
	});

	// Recurrence (review r1, CodeRabbit on project-root-scan.ts): a string with
	// an identity escape (`"\walkUpDirs"` is `walkUpDirs` in sloppy mode) cooked
	// to nothing and was dropped, though the header said the path-identity row
	// counted it (its lenient reading decodes it, so it never did).
	it("reds a climb spelled with an identity or a legacy octal escape", async () => {
		for (const spelled of ['"\\walkUpDirs"', '"\\167alkUpDirs"'])
			expect(
				(
					await plant(
						PROJECT_ROOT,
						'import * as pu from "./path-utils.js";',
						"const walk = pu[" + spelled + "];",
						"export const first = (d: string) => [...walk(d)][0];",
					)
				).join("\n"),
			).toMatch(climb);
	});

	// `\400` is a legacy octal escape neither reading decodes: fail closed.
	it("reds a string it cannot cook rather than reading it as no climb", async () => {
		expect(
			(
				await plant(
					PROJECT_ROOT,
					'import * as pu from "./path-utils.js";',
					'const walk = pu["\\400walkUpDirs"];',
				)
			).join("\n"),
		).toMatch(climb);
	});

	// Recurrence (review r1 F2): the live census lets a fifth of the pins
	// vanish, so dropping a name from CLIMB_NAMES left the tree green. Each
	// name is witnessed here from a list this file owns, so a drop reds the
	// name's own case and an addition reds the equality below.
	const WITNESSED_CLIMB_NAMES = [
		"walkUpDirs",
		"findNearestContaining",
		"findNearestMarkerRoot",
		"findNearestMarkerRootDetailed",
		"findNearestDirWithMarker",
		"findNearestDirWithAnyBasename",
		"NearestRoot",
		"createRootDetector",
		"PriorityRoot",
		"WorkspacePriorityRoot",
		"findAncestorFile",
		"findAncestorFileAmong",
		"findUp",
		"nearestProjectRoot",
		"findNearestProjectRoot",
		"findRepoRoot",
	];

	it.each(WITNESSED_CLIMB_NAMES)("reds a climb through %s", async (name) => {
		expect(
			(
				await plant(
					PROJECT_ROOT,
					"export const root = (d: string) => " + name + "(d);",
				)
			).join("\n"),
		).toMatch(climb);
	});

	it("matches exactly the climb names it witnesses", () => {
		expect([...CLIMB_NAMES].sort()).toEqual([...WITNESSED_CLIMB_NAMES].sort());
	});

	// Without the sloppy-mode reading eleven live strings (`tool\.ruff` in a
	// template) would count as uncookable sites; the reading keeps them clean.
	it("passes a string whose unknown escape holds no climb name", async () => {
		expect(
			await plant(PROJECT_ROOT, "export const header = `tool\\.ruff`;"),
		).toEqual([]);
	});

	it("passes a climb named only in a comment or in a string's prose", async () => {
		expect(
			await plant(
				PROJECT_ROOT,
				"// walkUpDirs(dir) would climb past the owner",
				'export const note = "ask resolveToolCwd, never findNearestMarkerRoot";',
			),
		).toEqual([]);
	});

	it("passes the owner's own climb", async () => {
		const source = [
			'import { walkUpDirs } from "./path-utils.js";',
			"export const first = (d: string) => [...walkUpDirs(d)][0];",
		].join("\n");
		expect(
			await auditKernel(PROJECT_ROOT, [{ rel: PROJECT_ROOT.owner, source }]),
		).toEqual([]);
	});
});

// #6086 slice 2: seven private marker lists answered one file with four roots
// before every subject's rule moved into ROOT_RULES (clients/tool-cwd.ts). A
// list of root marker names written anywhere else is the next private rule;
// the plants are the spellings the matcher was not written around.
describe("kernel registry sweep: marker-list plants (#6086)", () => {
	const list = /clients\/planted\.ts#marker-list \S+@\d+ \(pinned nothing\)/;
	const reds = async (...lines: string[]) =>
		(await plant(PROJECT_ROOT, ...lines)).join("\n");

	it("reds a list held under its own name", async () => {
		expect(
			await reds('export const MINE = ["go.mod", "go.work"] as const;'),
		).toMatch(list);
	});

	it("reds a list nested in another value and one reached through a call", async () => {
		expect(
			await reds('export const rule = { m: [["pyproject.toml"]] };'),
		).toMatch(list);
		expect(
			await reds("export const names = new Set(Object.freeze([`deno.json`]));"),
		).toMatch(list);
	});

	it("reds a marker spelled with an escape, and a string it cannot cook", async () => {
		expect(await reds('export const a = ["Cargo\\u002etoml"];')).toMatch(list);
		expect(await reds('export const b = ["\\400x"];')).toMatch(list);
	});

	it("passes a list in prose, a spread of another list and other names", async () => {
		expect(
			await plant(
				PROJECT_ROOT,
				'// ["go.mod"] is a marker list in a comment',
				"export const note = '[\"go.mod\"]';",
				"export const all = [...note];",
				'export const exts = [".ts", ".tsx"];',
			),
		).toEqual([]);
	});

	it("passes the owner's own list", async () => {
		const source = 'export const ROWS = [["go.mod"]];';
		expect(
			await auditKernel(PROJECT_ROOT, [{ rel: PROJECT_ROOT.owner, source }]),
		).toEqual([]);
	});
});

// Pinned rows on a real kernel: a pinned file may lose sites without an edit
// here (#6001, the census's 47% re-pins), and every live site's key must be
// one of the row's pinned keys (#6019 review F1).
describe("kernel registry sweep: pinned rows", () => {
	const rel = "clients/pinned.ts";
	// Each site sits in its own function, which names its key.
	const A = "export function a(p: string) {\n\treturn fs.realpathSync(p);\n}";
	const B =
		"export function b(p: string) {\n\treturn fs.realpathSync.native(p);\n}";
	const C = "export function c(p: string) {\n\treturn fs.realpath(p);\n}";
	const source = (...lines: string[]) =>
		['import * as fs from "node:fs";', ...lines].join("\n");
	/** The keys the census gives one source: the pins a re-pin would write. */
	const keysOf = async (text: string): Promise<string[]> =>
		(
			(await censusKernel(PATH_IDENTITY, [{ rel, source: text }])).sites.get(
				`${rel}#raw-realpath`,
			) ?? []
		).map((site) => site.key);
	const pinnedTo = async (text: string) =>
		withRows(PATH_IDENTITY, {
			[`${rel}#raw-realpath`]: { sites: await keysOf(text), reason: REASON },
		});
	let pinned: Kernel;
	beforeAll(async () => {
		pinned = await pinnedTo(source(A, B));
	});
	const audit = (text: string, kernelRows?: Kernel) =>
		auditKernel(kernelRows ?? pinned, [{ rel, source: text }]);

	it("passes a pinned file at its keys, below them and at zero", async () => {
		expect(await keysOf(source(A, B))).toHaveLength(2);
		expect(await audit(source(A, B))).toEqual([]);
		expect(await audit(source(B))).toEqual([]);
		expect(await audit("export const none = 1;")).toEqual([]);
	});

	it("reds a swap: one pinned site out and a new one in, at the same count", async () => {
		expect((await audit(source(A, C))).join("\n")).toMatch(
			/clients\/pinned\.ts#raw-realpath c:[0-9a-f]{8}@1 \(pinned nothing\)/,
		);
	});

	it("reds a new site in a row that fell to zero, and admits its old lines", async () => {
		expect(await audit(source(C))).not.toEqual([]);
		expect(await audit(source(A))).toEqual([]);
	});

	it("reds an identical line live more times than it is pinned", async () => {
		const twice = source(
			"export function f(p: string) {",
			"\tfs.realpathSync(p);",
			"\tfs.realpathSync(p);",
			"}",
		);
		const once = source(
			"export function f(p: string) {",
			"\tfs.realpathSync(p);",
			"}",
		);
		// Both lines share one key: the row is a multiset, not a set.
		expect(new Set(await keysOf(twice)).size).toBe(1);
		expect((await audit(twice, await pinnedTo(once))).join("\n")).toMatch(
			/#raw-realpath f:[0-9a-f]{8}@2 \(pinned 1\)/,
		);
		expect(await audit(twice, await pinnedTo(twice))).toEqual([]);
	});

	it("names every live site of a red row with its line and key", async () => {
		expect((await audit(source(A, B, C))).join("\n")).toMatch(
			/clients\/pinned\.ts#raw-realpath sites: :3 a:[0-9a-f]{8} .*\| :6 b:.*\| :9 c:/,
		);
	});

	it("reds a row whose file left the scanned tree", async () => {
		expect(
			(
				await auditKernel(pinned, [
					{ rel: "clients/other.ts", source: "export const none = 1;" },
				])
			).join("\n"),
		).toContain(`${rel}#raw-realpath`);
	});

	it("reds a row with an unknown primitive, the owner, no keys, a bad key or no reason", async () => {
		const key = ["a:0123abcd"];
		expect(
			rowProblems(
				withRows(PATH_IDENTITY, {
					"clients/a.ts#raw-realpth": { sites: key, reason: REASON },
					"clients/b.ts#raw-realpath": { sites: [], reason: REASON },
					"clients/c.ts#raw-realpath": { sites: key, reason: "spelling memo" },
					"clients/d.ts#raw-realpath": { sites: ["a:12"], reason: REASON },
					"clients/path-utils.ts#raw-realpath": { sites: key, reason: REASON },
				}),
			),
		).toEqual([
			"clients/a.ts#raw-realpth: path-identity has no primitive raw-realpth",
			"clients/b.ts#raw-realpath: the row pins no site",
			"clients/c.ts#raw-realpath: the reason is under 30 characters",
			'clients/d.ts#raw-realpath: "a:12" is not a site key',
			"clients/path-utils.ts#raw-realpath: the owner needs no row; it is never scanned",
		]);
	});

	it("reds rows out of key order", async () => {
		expect(
			rowProblems(
				withRows(PATH_IDENTITY, {
					"clients/b.ts#raw-realpath": { sites: ["0123abcd"], reason: REASON },
					"clients/a.ts#raw-realpath": { sites: ["0123abcd"], reason: REASON },
				}),
			),
		).toEqual(["kernel path-identity: rows are not sorted by key"]);
	});
});

// #6019 review F2: fixed floors (5 against a live 95) passed a matcher blind
// on files over 20,000 characters, which fell from 95 path-resolve-keyed
// sites to 17. Each floor is now four fifths of the primitive's pinned keys.
describe("kernel registry sweep: floors derived from the pinned rows", () => {
	const rows = (count: number) =>
		withRows(PATH_IDENTITY, {
			"clients/a.ts#raw-realpath": {
				sites: Array.from({ length: count }, () => "0123abcd"),
				reason: REASON,
			},
		});
	const realpaths = (count: number) =>
		Array.from({ length: count }, (_, index) => ({
			rel: `clients/f${index}.ts`,
			source: "export const r = fs.realpathSync;",
		}));
	const floorRed = async (kernelRows: Kernel, live: number) =>
		floorProblems(
			kernelRows,
			await censusKernel(kernelRows, realpaths(live)),
		).filter((problem) => problem.includes("raw-realpath"));

	it("takes four fifths of the pinned keys, and at least one", async () => {
		expect(floorOf(rows(5), "raw-realpath")).toBe(4);
		// #6019 review T6: rounding down gave 3 of 4 (75%), under four fifths.
		expect(floorOf(rows(4), "raw-realpath")).toBe(4);
		expect(floorOf(rows(6), "raw-realpath")).toBe(5);
		expect(floorOf(rows(95), "raw-realpath")).toBe(76);
		expect(floorOf(rows(1), "raw-realpath")).toBe(1);
		expect(floorOf(rows(1), "raw-file-uri")).toBe(1);
	});

	it("reds a population under the floor and passes one at it", async () => {
		expect(await floorRed(rows(5), 3)).toEqual([
			expect.stringContaining(
				"kernel path-identity: raw-realpath has 3 live sites, under its floor of 4",
			),
		]);
		expect(await floorRed(rows(5), 4)).toEqual([]);
	});

	// #6019 review T6: four pinned keys with one fallen is 75%. The rounded-down
	// floor of 3 passed it as a matcher gone blind on a fourth of its sites.
	it("reds a primitive that kept three of four pinned keys", async () => {
		expect(await floorRed(rows(4), 3)).toEqual([
			expect.stringContaining(
				"kernel path-identity: raw-realpath has 3 live sites, under its floor of 4",
			),
		]);
		expect(await floorRed(rows(4), 4)).toEqual([]);
	});

	it(
		"reds the live tree when a matcher goes blind on large files",
		async () => {
			const real = kernel("path-identity");
			const live = await liveCensus(real);
			expect(floorProblems(real, live)).toEqual([]);
			// The census a matcher blind on files over 20,000 characters would give:
			// the shared live census minus its path-resolve-keyed sites in them.
			const large = new Set(
				runtimeFiles()
					.filter((file) => file.source.length > 20_000)
					.map((file) => file.rel),
			);
			const blind: KernelCensus = {
				scanned: live.scanned,
				sites: new Map(
					[...live.sites].filter(
						([row]) =>
							!(
								row.endsWith("#path-resolve-keyed") &&
								large.has(row.slice(0, row.indexOf("#")))
							),
					),
				),
			};
			// The floor is the registry's, and the plant is a plant only while the
			// blind census sits under it, so the test derives both.
			const floor = floorOf(real, "path-resolve-keyed");
			const surviving = [...blind.sites]
				.filter(([row]) => row.endsWith("#path-resolve-keyed"))
				.reduce((count, [, sites]) => count + sites.length, 0);
			expect(surviving).toBeLessThan(floor);
			expect(floorProblems(real, blind)).toEqual([
				expect.stringContaining(
					`path-resolve-keyed has ${surviving} live sites, under its floor of ${floor}`,
				),
			]);
		},
		TREE_WALK_TIMEOUT_MS,
	);
});

/**
 * The first pinned `primitive` row whose file still holds a live site of it.
 * A pinned row can be empty or its file gone while the live sweep stays green
 * (a valid fall), so a test that needs a live site must not take the first
 * pinned row (#6019 review T1: removing every site of the first row reded the
 * swap cases with the live sweep green).
 */
async function firstLiveRow(
	entry: Kernel,
	primitive: string,
	load: (rel: string) => string | undefined,
): Promise<string | undefined> {
	for (const key of Object.keys(entry.exceptions)) {
		if (!key.endsWith(`#${primitive}`)) continue;
		const rel = key.slice(0, key.indexOf("#"));
		const source = load(rel);
		if (source === undefined) continue;
		const census = await censusKernel(entry, [{ rel, source }]);
		if ((census.sites.get(key) ?? []).length > 0) return key;
	}
	return undefined;
}

describe("kernel registry sweep: the row a swap test uses", () => {
	const emptied = {
		"clients/emptied.ts#raw-realpath": { sites: ["0123abcd"], reason: REASON },
		"clients/gone.ts#raw-realpath": { sites: ["1123abcd"], reason: REASON },
		"clients/live.ts#raw-realpath": { sites: ["2123abcd"], reason: REASON },
	};
	const files: Record<string, string> = {
		"clients/emptied.ts": "export const none = 1;",
		"clients/live.ts": "export const r = fs.realpathSync;",
	};

	// #6019 review T1 and T3: the first pinned row, which a valid removal had
	// emptied, was the row the swap cases took.
	it("skips a pinned row whose file is gone or holds no live site", async () => {
		expect(
			await firstLiveRow(
				withRows(PATH_IDENTITY, emptied),
				"raw-realpath",
				(rel) => files[rel],
			),
		).toBe("clients/live.ts#raw-realpath");
	});

	it("finds none when no pinned row has a live site", async () => {
		expect(
			await firstLiveRow(
				withRows(PATH_IDENTITY, emptied),
				"raw-realpath",
				() => undefined,
			),
		).toBeUndefined();
	});
});

// #6019 review F1: a ceiling on a count passed a swap (one pinned site out,
// one new site in, same count), which master's path-identity sweep had redded
// through its identity hash (AGENTS.md shape 36). The rows pin each site's
// key, so the swap is a new key. Run on the live file with its real rows.
describe("kernel registry sweep: a swap in a live pinned row", () => {
	// The first raw-realpath row that still has a live site, found in the
	// registry: the test follows the row when its file is fixed or renamed, and
	// names no line or file (#6019 review V2: a literal line reds when its site
	// falls; T1: so does the first pinned row once a valid fall empties it).
	const real = kernel("path-identity");
	let row: string;
	let rel: string;
	let base: string;
	let first: number;
	let removed: string;
	let fallen: string;
	let audit: (source: string) => Promise<string[]>;
	let siteLines: (source: string) => Promise<number[]>;

	beforeAll(async () => {
		const found = await firstLiveRow(real, "raw-realpath", (file) =>
			readWalkedFile(path.join(REPO_ROOT, file)),
		);
		if (found === undefined) throw new Error("no raw-realpath row is live");
		row = found;
		rel = row.slice(0, row.indexOf("#"));
		const rows = withRows(
			real,
			Object.fromEntries(
				Object.entries(real.exceptions).filter(([key]) =>
					key.startsWith(`${rel}#`),
				),
			),
		);
		base = readWalkedFile(path.join(REPO_ROOT, rel)) ?? "";
		audit = (source) => auditKernel(rows, [{ rel, source }]);
		siteLines = async (source) =>
			((await censusKernel(rows, [{ rel, source }])).sites.get(row) ?? []).map(
				(site) => site.line,
			);
		// A pinned site fallen: its line blanked, the rest of the file as it is.
		const lines = base.split("\n");
		first = (await siteLines(base))[0] ?? 0;
		removed = lines[first - 1] ?? "";
		fallen = lines
			.map((line, index) => (index === first - 1 ? "" : line))
			.join("\n");
	});

	it("passes the file as it is and with a pinned site removed", async () => {
		expect(first).toBeGreaterThan(0);
		expect(await siteLines(fallen)).toHaveLength(
			(await siteLines(base)).length - 1,
		);
		expect(await audit(base)).toEqual([]);
		expect(await audit(fallen)).toEqual([]);
	});

	it("reds a new site that takes the removed site's place", async () => {
		const swapped = `${fallen}\nexport function plantedIdentity() {\n${removed}\n}\n`;
		expect(await siteLines(swapped)).toHaveLength(
			(await siteLines(base)).length,
		);
		const escaped = rel.replace(/[.]/g, "\\.");
		expect((await audit(swapped)).join("\n")).toMatch(
			new RegExp(
				`${escaped}#raw-realpath plantedIdentity:[0-9a-f]{8}@1 \\(pinned nothing\\)`,
			),
		);
	});
});

// The deleted project JSON read ratchet's own plants (#5980), run through the
// registry instead of the bare scan: every verdict it gave is the same here.
describe("kernel registry sweep: the #5980 ratchet's plants", () => {
	const red = async (...lines: string[]): Promise<boolean> =>
		(await plant(JSON_READ, ...lines)).length > 0;

	it("reds the plain read-and-parse, a read alias and a value through a binding", async () => {
		expect(
			await red(
				'import * as fs from "node:fs";',
				"const read = fs.readFileSync;",
				'export const load = (p: string) => JSON.parse(read(p, "utf8"));',
			),
		).toBe(true);
		expect(
			await red(
				'import * as fs from "node:fs";',
				"export function load(p: string) {",
				'\tconst text = fs.readFileSync(p, "utf8");',
				"\tconst copy = text;",
				"\treturn JSON.parse(copy);",
				"}",
			),
		).toBe(true);
	});

	it("reds JSON.parse as a callback and JSON aliased to another name", async () => {
		expect(
			await red(
				'import * as fs from "node:fs";',
				"export const all = (a: string[]) => a.map(JSON.parse);",
			),
		).toBe(true);
		expect(
			await red(
				'import * as fs from "node:fs";',
				"const J = JSON;",
				"export const load = (t: string) => J.parse(t);",
			),
		).toBe(true);
	});

	it("reds a file that loads fs through a dynamic or computed specifier", async () => {
		expect(
			await red(
				"export async function load(p: string) {",
				'\tconst fs = await import("node:fs");',
				'\treturn JSON.parse(fs.readFileSync(p, "utf8"));',
				"}",
			),
		).toBe(true);
		expect(
			await red(
				'const name = ["f", "s"].join("");',
				"const fs = require(name);",
				'export const load = (p: string) => JSON.parse(fs.slurp(p, "utf8"));',
			),
		).toBe(true);
	});

	it("reds a read through a helper whose name holds read and Text, File or Sync", async () => {
		expect(
			await red(
				'import { readTextIfExists } from "./helpers.js";',
				'export const load = (p: string) => JSON.parse(readTextIfExists(p) ?? "{}");',
			),
		).toBe(true);
	});

	it("passes JSON.stringify, and a parse in a file that holds no file text", async () => {
		expect(
			await red(
				'import * as fs from "node:fs";',
				"export const save = (p: string, v: unknown) => fs.writeFileSync(p, JSON.stringify(v));",
			),
		).toBe(false);
		// Named residual, an admitted form that is too broad: the read is another
		// module's, and it is scanned there.
		expect(
			await red(
				"export const parseOutput = (stdout: string) => JSON.parse(stdout);",
			),
		).toBe(false);
	});
});
