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
	type Kernel,
	type KernelCensus,
	type KernelException,
	KERNELS,
	MIN_SCANNED_FILES,
	population,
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

function runtimeFiles(): ScannedFile[] {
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
	return files;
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

/** Throws when the walk or a primitive's live population is under its floor. */
function assertFloors(entry: Kernel, census: KernelCensus): void {
	assertNonEmptyScan(
		`kernel ${entry.id}: runtime files read`,
		census.scanned,
		MIN_SCANNED_FILES,
	);
	for (const [primitive, floor] of Object.entries(entry.primitives))
		assertNonEmptyScan(
			`kernel ${entry.id}: ${primitive} sites`,
			population(census, primitive),
			floor,
		);
}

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
				const census = censusKernel(entry, files);
				if (process.env.PI_LENS_PRINT_PINS === "1")
					for (const [row, sites] of census.sites)
						process.stderr.write(
							`PIN\t${JSON.stringify(row)}: { count: ${sites.length} }\n`,
						);
				assertFloors(entry, census);
				problems.push(...auditKernel(entry, files, census));
			}
			// Each kernel's problems carry its own remedy, so one run names them all.
			expect(problems).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it("gives every row a known primitive, a count, a reason and an order", () => {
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
		for (const primitive of Object.keys(PATH_IDENTITY.primitives))
			expect(problems).toMatch(
				new RegExp(
					`clients/planted\\.ts#${primitive}@\\d+ \\(pinned nothing\\)`,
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
		).toContain(
			"clients/planted.ts#json-parse-of-file-text@1 (pinned nothing)",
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
		).toContain("clients/planted.ts#raw-realpath@1 (pinned nothing)");
		expect(
			plant(
				JSON_READ,
				'import { readFileSync } from "node:fs";',
				"const parse = JSON.parse;",
				'export const load = (p: string) => parse(readFileSync(p, "utf8"));',
			).join("\n"),
		).toContain(
			"clients/planted.ts#json-parse-of-file-text@1 (pinned nothing)",
		);
	});

	it("reds a computed member reach of a primitive", () => {
		expect(
			plant(
				PATH_IDENTITY,
				'import * as fs from "node:fs";',
				'export const real = (p: string) => fs["realpathSync"](p);',
			).join("\n"),
		).toContain("clients/planted.ts#raw-realpath@1 (pinned nothing)");
		expect(
			plant(
				JSON_READ,
				'import * as fs from "node:fs";',
				'export const load = (p: string) => JSON["parse"](fs.readFileSync(p, "utf8"));',
			).join("\n"),
		).toContain(
			"clients/planted.ts#json-parse-of-file-text@1 (pinned nothing)",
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

// The one-sided count mode on a real kernel: a pinned file may lose sites
// without an edit here, and only a rise reds (#6001, the census's 47% re-pins).
describe("kernel registry sweep: pinned rows", () => {
	const TWO_REALPATHS = [
		'import * as fs from "node:fs";',
		"export const a = (p: string) => fs.realpathSync(p);",
		"export const b = (p: string) => fs.realpathSync.native(p);",
	].join("\n");
	const pinned = withRows(PATH_IDENTITY, {
		"clients/pinned.ts#raw-realpath": { count: 2, reason: REASON },
	});

	it("passes a pinned file at its count and below it", () => {
		expect(
			auditKernel(pinned, [
				{ rel: "clients/pinned.ts", source: TWO_REALPATHS },
			]),
		).toEqual([]);
		expect(
			auditKernel(pinned, [
				{ rel: "clients/pinned.ts", source: "export const none = 1;" },
			]),
		).toEqual([]);
	});

	it("reds a pinned file whose count rose, and names the sites", () => {
		const problems = auditKernel(pinned, [
			{
				rel: "clients/pinned.ts",
				source: `${TWO_REALPATHS}\nexport const c = fs.realpath;`,
			},
		]).join("\n");
		expect(problems).toContain("clients/pinned.ts#raw-realpath@3 (pinned 2)");
		expect(problems).toMatch(
			/clients\/pinned\.ts#raw-realpath sites: :2 .*\| :3 .*\| :4 /,
		);
	});

	it("reds a row whose file left the scanned tree", () => {
		expect(
			auditKernel(pinned, [
				{ rel: "clients/other.ts", source: "export const none = 1;" },
			]).join("\n"),
		).toContain("clients/pinned.ts#raw-realpath");
	});

	it("reds a row with an unknown primitive, the owner, no count or no reason", () => {
		expect(
			rowProblems(
				withRows(PATH_IDENTITY, {
					"clients/a.ts#raw-realpth": { count: 1, reason: REASON },
					"clients/b.ts#raw-realpath": { count: 0, reason: REASON },
					"clients/c.ts#raw-realpath": { count: 1, reason: "spelling memo" },
					"clients/path-utils.ts#raw-realpath": { count: 1, reason: REASON },
				}),
			),
		).toEqual([
			"clients/a.ts#raw-realpth: path-identity has no primitive raw-realpth",
			"clients/b.ts#raw-realpath: count 0 is not a positive integer",
			"clients/c.ts#raw-realpath: the reason is under 30 characters",
			"clients/path-utils.ts#raw-realpath: the owner needs no row; it is never scanned",
		]);
	});

	it("reds rows out of key order", () => {
		expect(
			rowProblems(
				withRows(PATH_IDENTITY, {
					"clients/b.ts#raw-realpath": { count: 1, reason: REASON },
					"clients/a.ts#raw-realpath": { count: 1, reason: REASON },
				}),
			),
		).toEqual(["kernel path-identity: rows are not sorted by key"]);
	});

	it("reds a walk or a primitive population under its floor", () => {
		const realpaths = Array.from({ length: MIN_SCANNED_FILES }, (_, index) => ({
			rel: `clients/f${index}.ts`,
			source: "export const r = fs.realpathSync;",
		}));
		expect(() =>
			assertFloors(
				PATH_IDENTITY,
				censusKernel(PATH_IDENTITY, realpaths.slice(1)),
			),
		).toThrow("kernel path-identity: runtime files read: scanned/matched 264");
		// Enough files, but only one primitive matches: the next one is short.
		expect(() =>
			assertFloors(PATH_IDENTITY, censusKernel(PATH_IDENTITY, realpaths)),
		).toThrow(
			"kernel path-identity: hand-rolled-upward-walk sites: scanned/matched 0",
		);
		expect(
			population(censusKernel(PATH_IDENTITY, realpaths), "raw-realpath"),
		).toBe(MIN_SCANNED_FILES);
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
