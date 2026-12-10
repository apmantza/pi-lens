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
import { describe, expect, it } from "vitest";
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
const censuses = new Map<string, KernelCensus>();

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

function liveCensus(entry: Kernel): KernelCensus {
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
const REASON = "a planted row's reason, long enough to count as one";

/** The problems one planted file raises against a kernel with no rows. */
function plant(base: Kernel, ...lines: string[]): string[] {
	return auditKernel(base, [
		{ rel: "clients/planted.ts", source: lines.join("\n") },
	]);
}

describe("kernel registry sweep (#6001)", () => {
	it(
		"keeps every primitive inside its owner and its pinned rows",
		() => {
			const files = runtimeFiles();
			const problems: string[] = [];
			for (const entry of KERNELS) {
				// Re-pin from the live census: `PI_LENS_PRINT_PINS=1`. A raw stderr
				// write, since vitest drops a passing test's console output.
				const census = liveCensus(entry);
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
					...auditKernel(entry, files, census),
				);
			}
			// Each kernel's problems carry its own remedy, so one run names them all.
			expect(problems).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it("gives every row a known primitive, its site keys, a reason and an order", () => {
		expect(KERNELS.flatMap(rowProblems)).toEqual([]);
		expect(new Set(KERNELS.map((entry) => entry.id)).size).toBe(KERNELS.length);
	});
});

// AGENTS.md shape 69: a detector that lists the spellings it knows passes the
// next one. Each plant is a new, unpinned file; each must red, except the
// comment and string plants, which are prose.
describe("kernel registry sweep: planted bypasses", () => {
	it("reds a raw realpath, a path.resolve key, a climb and a file URI", () => {
		const problems = plant(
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
		).join("\n");
		for (const primitive of PATH_IDENTITY.primitives)
			expect(problems).toMatch(
				new RegExp(
					`clients/planted\\.ts#${primitive} \\S+@\\d+ \\(pinned nothing\\)`,
				),
			);
	});

	it("reds a project JSON file read and parsed outside the reader", () => {
		expect(
			plant(
				JSON_READ,
				'import * as fs from "node:fs";',
				'export const load = (p: string) => JSON.parse(fs.readFileSync(p, "utf8"));',
			).join("\n"),
		).toMatch(
			/clients\/planted\.ts#json-parse-of-file-text \S+@1 \(pinned nothing\)/,
		);
	});

	it("reds an aliased primitive", () => {
		expect(
			plant(
				PATH_IDENTITY,
				'import * as fs from "node:fs";',
				"const canon = fs.realpathSync;",
				"export const real = (p: string) => canon(p);",
			).join("\n"),
		).toMatch(/clients\/planted\.ts#raw-realpath \S+@1 \(pinned nothing\)/);
		expect(
			plant(
				JSON_READ,
				'import { readFileSync } from "node:fs";',
				"const parse = JSON.parse;",
				'export const load = (p: string) => parse(readFileSync(p, "utf8"));',
			).join("\n"),
		).toMatch(
			/clients\/planted\.ts#json-parse-of-file-text \S+@1 \(pinned nothing\)/,
		);
	});

	it("reds a computed member reach of a primitive", () => {
		expect(
			plant(
				PATH_IDENTITY,
				'import * as fs from "node:fs";',
				'export const real = (p: string) => fs["realpathSync"](p);',
			).join("\n"),
		).toMatch(/clients\/planted\.ts#raw-realpath \S+@1 \(pinned nothing\)/);
		expect(
			plant(
				JSON_READ,
				'import * as fs from "node:fs";',
				'export const load = (p: string) => JSON["parse"](fs.readFileSync(p, "utf8"));',
			).join("\n"),
		).toMatch(
			/clients\/planted\.ts#json-parse-of-file-text \S+@1 \(pinned nothing\)/,
		);
	});

	it("passes a bypass that sits only in a comment or a template's prose", () => {
		expect(
			plant(
				PATH_IDENTITY,
				'import * as path from "node:path";',
				"// fs.realpathSync(p) and seen.set(path.resolve(p), 1) would bypass the seam",
				"/* while (dir !== path.dirname(dir)) dir = path.dirname(dir); */",
				"export const join = (a: string) => path.join(a, 'b');",
			),
		).toEqual([]);
		expect(
			plant(
				JSON_READ,
				'import * as fs from "node:fs";',
				"// JSON.parse(fs.readFileSync(p)) would read a BOM as a syntax error",
				'export const note = "JSON.parse(readFileSync(p))";',
				"export const text = fs.existsSync;",
			),
		).toEqual([]);
	});

	it("passes the owner's own use of its primitive", () => {
		const source = [
			'import * as fs from "node:fs";',
			"export const real = (p: string) => fs.realpathSync(p);",
		].join("\n");
		expect(
			auditKernel(PATH_IDENTITY, [{ rel: PATH_IDENTITY.owner, source }]),
		).toEqual([]);
		expect(
			auditKernel(PATH_IDENTITY, [{ rel: "clients/other.ts", source }]),
		).not.toEqual([]);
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
	const keysOf = (text: string): string[] =>
		(
			censusKernel(PATH_IDENTITY, [{ rel, source: text }]).sites.get(
				`${rel}#raw-realpath`,
			) ?? []
		).map((site) => site.key);
	const pinnedTo = (text: string) =>
		withRows(PATH_IDENTITY, {
			[`${rel}#raw-realpath`]: { sites: keysOf(text), reason: REASON },
		});
	const pinned = pinnedTo(source(A, B));
	const audit = (text: string, kernelRows = pinned) =>
		auditKernel(kernelRows, [{ rel, source: text }]);

	it("passes a pinned file at its keys, below them and at zero", () => {
		expect(keysOf(source(A, B))).toHaveLength(2);
		expect(audit(source(A, B))).toEqual([]);
		expect(audit(source(B))).toEqual([]);
		expect(audit("export const none = 1;")).toEqual([]);
	});

	it("reds a swap: one pinned site out and a new one in, at the same count", () => {
		expect(audit(source(A, C)).join("\n")).toMatch(
			/clients\/pinned\.ts#raw-realpath c:[0-9a-f]{8}@1 \(pinned nothing\)/,
		);
	});

	it("reds a new site in a row that fell to zero, and admits its old lines", () => {
		expect(audit(source(C))).not.toEqual([]);
		expect(audit(source(A))).toEqual([]);
	});

	it("reds an identical line live more times than it is pinned", () => {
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
		expect(new Set(keysOf(twice)).size).toBe(1);
		expect(audit(twice, pinnedTo(once)).join("\n")).toMatch(
			/#raw-realpath f:[0-9a-f]{8}@2 \(pinned 1\)/,
		);
		expect(audit(twice, pinnedTo(twice))).toEqual([]);
	});

	it("names every live site of a red row with its line and key", () => {
		expect(audit(source(A, B, C)).join("\n")).toMatch(
			/clients\/pinned\.ts#raw-realpath sites: :3 a:[0-9a-f]{8} .*\| :6 b:.*\| :9 c:/,
		);
	});

	it("reds a row whose file left the scanned tree", () => {
		expect(
			auditKernel(pinned, [
				{ rel: "clients/other.ts", source: "export const none = 1;" },
			]).join("\n"),
		).toContain(`${rel}#raw-realpath`);
	});

	it("reds a row with an unknown primitive, the owner, no keys, a bad key or no reason", () => {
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

	it("reds rows out of key order", () => {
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
	const floorRed = (kernelRows: Kernel, live: number) =>
		floorProblems(kernelRows, censusKernel(kernelRows, realpaths(live))).filter(
			(problem) => problem.includes("raw-realpath"),
		);

	it("takes four fifths of the pinned keys, and at least one", () => {
		expect(floorOf(rows(5), "raw-realpath")).toBe(4);
		expect(floorOf(rows(95), "raw-realpath")).toBe(76);
		expect(floorOf(rows(1), "raw-realpath")).toBe(1);
		expect(floorOf(rows(1), "raw-file-uri")).toBe(1);
	});

	it("reds a population under the floor and passes one at it", () => {
		expect(floorRed(rows(5), 3)).toEqual([
			expect.stringContaining(
				"kernel path-identity: raw-realpath has 3 live sites, under its floor of 4",
			),
		]);
		expect(floorRed(rows(5), 4)).toEqual([]);
	});

	it(
		"reds the live tree when a matcher goes blind on large files",
		() => {
			const real = kernel("path-identity");
			const live = liveCensus(real);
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

// #6019 review F1: a ceiling on a count passed a swap (one pinned site out,
// one new site in, same count), which master's path-identity sweep had redded
// through its identity hash (AGENTS.md shape 36). The rows pin each site's
// key, so the swap is a new key. Run on the live file with its real rows.
describe("kernel registry sweep: a swap in a live pinned row", () => {
	// The first live raw-realpath row, found in the registry: the test follows
	// the row when its file is fixed or renamed, and names no line or file
	// (#6019 review V2: a literal line reds when its site falls).
	const real = kernel("path-identity");
	const row = Object.keys(real.exceptions).find((key) =>
		key.endsWith("#raw-realpath"),
	);
	const rel = (row ?? "").slice(0, (row ?? "").indexOf("#"));
	const rows = withRows(
		real,
		Object.fromEntries(
			Object.entries(real.exceptions).filter(([key]) =>
				key.startsWith(`${rel}#`),
			),
		),
	);
	const base = readWalkedFile(path.join(REPO_ROOT, rel)) ?? "";
	const escaped = rel.replace(/[.]/g, "\\.");
	const audit = (source: string) => auditKernel(rows, [{ rel, source }]);
	const siteLines = (source: string): number[] =>
		(censusKernel(rows, [{ rel, source }]).sites.get(row ?? "") ?? []).map(
			(site) => site.line,
		);
	// A pinned site fallen: its line blanked, the rest of the file as it is.
	const lines = base.split("\n");
	const [first] = siteLines(base);
	const removed = lines[(first ?? 1) - 1] ?? "";
	const fallen = lines
		.map((line, index) => (index === (first ?? 0) - 1 ? "" : line))
		.join("\n");

	it("passes the file as it is and with a pinned site removed", () => {
		expect(row).toBeDefined();
		expect(first).toBeDefined();
		expect(siteLines(fallen)).toHaveLength(siteLines(base).length - 1);
		expect(audit(base)).toEqual([]);
		expect(audit(fallen)).toEqual([]);
	});

	it("reds a new site that takes the removed site's place", () => {
		const swapped = `${fallen}\nexport function plantedIdentity() {\n${removed}\n}\n`;
		expect(siteLines(swapped)).toHaveLength(siteLines(base).length);
		expect(audit(swapped).join("\n")).toMatch(
			new RegExp(
				`${escaped}#raw-realpath plantedIdentity:[0-9a-f]{8}@1 \\(pinned nothing\\)`,
			),
		);
	});
});

// The deleted project JSON read ratchet's own plants (#5980), run through the
// registry instead of the bare scan: every verdict it gave is the same here.
describe("kernel registry sweep: the #5980 ratchet's plants", () => {
	const red = (...lines: string[]): boolean =>
		plant(JSON_READ, ...lines).length > 0;

	it("reds the plain read-and-parse, a read alias and a value through a binding", () => {
		expect(
			red(
				'import * as fs from "node:fs";',
				"const read = fs.readFileSync;",
				'export const load = (p: string) => JSON.parse(read(p, "utf8"));',
			),
		).toBe(true);
		expect(
			red(
				'import * as fs from "node:fs";',
				"export function load(p: string) {",
				'\tconst text = fs.readFileSync(p, "utf8");',
				"\tconst copy = text;",
				"\treturn JSON.parse(copy);",
				"}",
			),
		).toBe(true);
	});

	it("reds JSON.parse as a callback and JSON aliased to another name", () => {
		expect(
			red(
				'import * as fs from "node:fs";',
				"export const all = (a: string[]) => a.map(JSON.parse);",
			),
		).toBe(true);
		expect(
			red(
				'import * as fs from "node:fs";',
				"const J = JSON;",
				"export const load = (t: string) => J.parse(t);",
			),
		).toBe(true);
	});

	it("reds a file that loads fs through a dynamic or computed specifier", () => {
		expect(
			red(
				"export async function load(p: string) {",
				'\tconst fs = await import("node:fs");',
				'\treturn JSON.parse(fs.readFileSync(p, "utf8"));',
				"}",
			),
		).toBe(true);
		expect(
			red(
				'const name = ["f", "s"].join("");',
				"const fs = require(name);",
				'export const load = (p: string) => JSON.parse(fs.slurp(p, "utf8"));',
			),
		).toBe(true);
	});

	it("reds a read through a helper whose name holds read and Text, File or Sync", () => {
		expect(
			red(
				'import { readTextIfExists } from "./helpers.js";',
				'export const load = (p: string) => JSON.parse(readTextIfExists(p) ?? "{}");',
			),
		).toBe(true);
	});

	it("passes JSON.stringify, and a parse in a file that holds no file text", () => {
		expect(
			red(
				'import * as fs from "node:fs";',
				"export const save = (p: string, v: unknown) => fs.writeFileSync(p, JSON.stringify(v));",
			),
		).toBe(false);
		// Named residual, an admitted form that is too broad: the read is another
		// module's, and it is scanned there.
		expect(
			red("export const parseOutput = (stdout: string) => JSON.parse(stdout);"),
		).toBe(false);
	});
});
