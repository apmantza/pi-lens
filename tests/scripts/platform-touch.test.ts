// #5981: the weekly Windows full-suite run skips a test file only when
// scripts/lib/platform-touch.mjs proves its whole import closure platform-free.
// Every cell below plants a small tree and asks the classifier about one test
// file; each is written against the way a skip would be wrong (a file that can
// differ on Windows left out of the run), because that is the only direction
// that loses coverage. A mutation that classifies everything as free reds the
// "reaches ..." and "cannot be resolved" cells and the real-tree census.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	classifyPlatformTouch,
	SAFE_SPECIFIERS,
} from "../../scripts/lib/platform-touch.mjs";
import {
	listWeeklyTestFiles,
	main,
	weeklyPopulation,
} from "../../scripts/windows-weekly-population.mjs";
import { getWin32LaneFiles } from "../../scripts/lib/win32-gate-population.mjs";
import {
	setupTestEnvironment,
	useTrackedTempDirs,
} from "../clients/test-utils.js";
import { stripSource } from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

// The one host call the population walk makes that a real run cannot schedule:
// `readdirSync` of a directory that vanished between its parent's listing and
// its own. `vanish.dir` names that directory for one cell; every other call
// passes through to the real module.
const vanish = vi.hoisted(() => ({ dir: undefined as string | undefined }));
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		readdirSync: (dir: string, options: { withFileTypes: true }) => {
			if (dir === vanish.dir) {
				throw Object.assign(
					new Error(`ENOENT: no such file or directory, scandir '${dir}'`),
					{ code: "ENOENT" },
				);
			}
			return actual.readdirSync(dir, options);
		},
	};
});

useTrackedTempDirs("pi-lens-platform-touch-");

const ROOT = resolve(import.meta.dirname, "../..");

// One walk and one classification for both real-tree cells.
let computed: ReturnType<typeof weeklyPopulation> | undefined;
const population = () => (computed ??= weeklyPopulation(ROOT));

/** Plant `files` (relative path to source) under a fresh tracked directory. */
function plant(files: Record<string, string>): string {
	const dir = setupTestEnvironment("pi-lens-platform-touch-").tmpDir;
	for (const [rel, source] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, rel)), { recursive: true });
		writeFileSync(join(dir, rel), source);
	}
	return dir;
}

/** Plant `files` and classify `entry`. */
async function classify(
	files: Record<string, string>,
	entry = "a.test.ts",
	options?: { readFile?: (file: string, encoding: "utf8") => string },
) {
	const dir = plant(files);
	const result = (await classifyPlatformTouch(
		[join(dir, entry)],
		options,
	)) as Map<string, { verdict: "free" | "touch" | "unknown"; reason: string }>;
	return result.get(join(dir, entry)) as {
		verdict: "free" | "touch" | "unknown";
		reason: string;
	};
}

const PURE = `export const add = (a: number, b: number) => a + b;\n`;
const TEST = (imports: string, body = "") =>
	`import { it, expect } from "vitest";\n${imports}\nit("x", () => { expect(1).toBe(1); ${body} });\n`;

describe("a test file that touches no host surface is free", () => {
	// Recurrence prevented: the classifier skipping nothing is safe but useless
	// (the run keeps its whole cost); this is the one cell where a skip is right.
	it("skips a pure-logic file over a pure helper", async () => {
		expect(
			await classify({
				"a.test.ts": TEST(`import { add } from "./util.js";`, "add(1, 2);"),
				"util.ts": PURE,
			}),
		).toEqual({ verdict: "free", reason: "" });
	});

	it("admits process.env alone, a JSON import and a type-only import of a host-touching module", async () => {
		expect(
			(
				await classify({
					"a.test.ts": TEST(
						`import type { T } from "./touches.js";\nimport data from "./d.json";`,
						"process.env.FOO; data;",
					),
					"touches.ts": `import fs from "node:fs";\nexport type T = typeof fs;\n`,
					"d.json": "{}",
				})
			).verdict,
		).toBe("free");
	});

	it("resolves a .js spelling to its .ts twin, a bare path to a file, a directory to its index and a cycle once", async () => {
		expect(
			(
				await classify({
					"a.test.ts": TEST(
						`import { x } from "./one.js";\nimport { y } from "./two";\nimport { z } from "./dir";`,
					),
					"one.ts": `import { y } from "./two.js";\nexport const x = y;\n`,
					"two.ts": `import { x } from "./one.js";\nexport const y = 1; export const w = x;\n`,
					"dir/index.ts": PURE,
				})
			).verdict,
		).toBe("free");
	});
});

describe("a test file whose closure reaches a host surface runs", () => {
	// Recurrence prevented: a classifier that reads only the test file's own
	// imports skips the file whose helper opens the filesystem.
	it("follows an import through two helpers to node:fs", async () => {
		const verdict = await classify({
			"a.test.ts": TEST(`import { one } from "./one.js";`),
			"one.ts": `import { two } from "./two.js";\nexport const one = two;\n`,
			"two.ts": `import { readFileSync } from "node:fs";\nexport const two = readFileSync;\n`,
		});
		expect(verdict.verdict).toBe("touch");
		expect(verdict.reason).toContain("node:fs");
		expect(verdict.reason).toContain("a.test.ts > one.ts > two.ts");
	});

	it.each([
		["node:path", `import path from "node:path";`],
		["node:os", `import os from "node:os";`],
		["node:child_process", `import { spawn } from "node:child_process";`],
		["a bare fs", `import fs from "fs";`],
		["fs/promises", `import fs from "node:fs/promises";`],
		["path/win32", `import p from "node:path/win32";`],
	])("reaches %s", async (_label, imp) => {
		expect((await classify({ "a.test.ts": TEST(imp) })).verdict).toBe("touch");
	});

	// Recurrence prevented: a mock names the module a test fakes, and the fake's
	// own module is still in the closure; a literal mock specifier is followed.
	it("follows a literal vi.mock specifier and reads a host module named in one", async () => {
		expect(
			(
				await classify({
					"a.test.ts": TEST(
						`import { vi } from "vitest";`,
						`vi.mock("./helper.js", () => ({}));`,
					),
					"helper.ts": `import os from "node:os";\nexport const h = os;\n`,
				})
			).verdict,
		).toBe("touch");
		expect(
			(
				await classify({
					"a.test.ts": TEST("", `vi.mock("node:fs", () => ({}));`),
				})
			).verdict,
		).toBe("touch");
	});

	it.each([
		["process.platform", "process.platform;"],
		["a bound process", "const p = process; p.cwd();"],
		["a computed process member", `process["plat" + "form"];`],
		["a spawn helper", "safeSpawnAsync();"],
		["an exec helper", "execFileSync();"],
		["import.meta", "import.meta.url;"],
	])("reaches %s", async (_label, body) => {
		expect((await classify({ "a.test.ts": TEST("", body) })).verdict).toBe(
			"touch",
		);
	});
});

describe("a test file the classifier cannot resolve runs (fail closed)", () => {
	// Recurrence prevented: the one the maintainer named. A dynamic import hides
	// the module it loads, so the file cannot be proven free.
	it("runs a file with a dynamic import, literal or computed", async () => {
		for (const spec of [`"./util.js"`, "name"])
			expect(
				await classify({
					"a.test.ts": TEST("", `const name = "./util.js"; import(${spec});`),
					"util.ts": PURE,
				}),
			).toMatchObject({
				verdict: "unknown",
				reason: expect.stringContaining("dynamic import()"),
			});
	});

	it.each([
		["require", `require("./util.js");`],
		["createRequire", `createRequire(import.meta.url);`],
		["eval", `eval("1");`],
		["Function", `new Function("return 1");`],
		["globalThis", `globalThis.process;`],
		// Recurrence prevented: review r1 of #6031 (F1, Greptile B1). `process` is
		// flagged only as a bare identifier, so a route through Node's `global`
		// alias read platform-free; vitest runs each spelling and reads the real
		// platform.
		["global.process", `expect(global.process.platform).toBe("linux");`],
		["a cast global", `expect((global as any).process.cwd()).toBe("/");`],
		[
			"a computed key on global",
			`expect((global as any)["pro" + "cess"].platform).toBe("linux");`,
		],
		["vi.importActual", `vi.importActual("./util.js");`],
		["a computed vi.mock specifier", `vi.mock(name, () => ({}));`],
		["an escaped string that can spell a module", `const m = "\\u006ee";`],
	])("runs a file that uses %s", async (_label, body) => {
		const verdict = (
			await classify({
				"a.test.ts": TEST("", body),
				"util.ts": PURE,
			})
		).verdict;
		expect(["unknown", "touch"]).toContain(verdict);
		expect(verdict).not.toBe("free");
	});

	it("runs a file that imports a package outside the safe list, or a missing file", async () => {
		expect(
			await classify({ "a.test.ts": TEST(`import yaml from "js-yaml";`) }),
		).toMatchObject({
			verdict: "unknown",
			reason: expect.stringContaining("unrecognized module js-yaml"),
		});
		expect(
			await classify({ "a.test.ts": TEST(`import { x } from "./gone.js";`) }),
		).toMatchObject({
			verdict: "unknown",
			reason: expect.stringContaining("unresolved import ./gone.js"),
		});
		expect(
			(await classify({ "a.test.ts": TEST(`import d from "./gone.json";`) }))
				.verdict,
		).toBe("unknown");
	});

	it("runs a file the parser cannot read whole, and a helper it cannot read", async () => {
		expect((await classify({ "a.test.ts": "const x = (;\n" })).verdict).toBe(
			"unknown",
		);
		expect(
			(
				await classify({
					"a.test.ts": TEST(`import { x } from "./broken.js";`),
					"broken.ts": "export const = ;;; {{{",
				})
			).verdict,
		).toBe("unknown");
	});

	// Recurrence prevented: review r1 of #6031 (F4). The cell above plants a
	// readable helper with bad syntax, so the parser supplied the verdict and the
	// read-error branch could return "free" unseen. Here the helper is valid and
	// only the read fails.
	it("runs a file whose valid helper cannot be read", async () => {
		const verdict = await classify(
			{
				"a.test.ts": TEST(`import { add } from "./util.js";`, "add(1, 2);"),
				"util.ts": PURE,
			},
			"a.test.ts",
			{
				readFile: (file, encoding) => {
					if (file.endsWith("util.ts"))
						throw Object.assign(new Error("denied"), { code: "EACCES" });
					return readFileSync(file, encoding);
				},
			},
		);
		expect(verdict).toMatchObject({
			verdict: "unknown",
			reason: expect.stringContaining("unreadable"),
		});
	});

	it("keeps the safe list short and free of any host surface", () => {
		expect(SAFE_SPECIFIERS.length).toBeLessThanOrEqual(10);
		for (const name of SAFE_SPECIFIERS)
			expect(name).not.toMatch(/^(?:node:)?(?:fs|path|os|child_process)\b/);
	});
});

describe("the weekly population on a planted tree", () => {
	// Recurrence prevented: review r1 of #6031 (F4). The collected population is
	// `tests/**` outside `tests/fixtures/`; a fixture left in would be counted and
	// classified though vitest never collects it, and the exact count check would
	// then red every run.
	it("leaves a test-named file under tests/fixtures/ out of the population", () => {
		const dir = plant({
			"tests/a.test.ts": TEST(""),
			"tests/fixtures/x.test.ts": TEST(""),
			"tests/fixtures/deep/y.test.ts": TEST(""),
			"tests/sub/b.test.ts": TEST(""),
		});
		expect(listWeeklyTestFiles(dir)).toEqual([
			"tests/a.test.ts",
			"tests/sub/b.test.ts",
		]);
	});

	// Recurrence prevented: review r1 of #6031 (F4). A run from a directory that
	// is not the repository (a wrong cwd, a sparse checkout) would write a skip
	// list for a handful of files and the comparison would hold the run to that
	// shrunken population, reading clean.
	it("refuses to select from a tree with too few test files, writing nothing", async () => {
		const dir = plant({ "tests/a.test.ts": TEST("") });
		const skipFile = join(dir, "skip.txt");
		const errors: string[] = [];
		const code = await main(["--skip-file", skipFile], dir, {
			log: () => {},
			error: (line: string) => errors.push(line),
		});
		expect(code).toBe(1);
		expect(errors.join("\n")).toContain("only 1 test files found");
		expect(existsSync(skipFile)).toBe(false);
	});

	// Recurrence prevented: verify round 2 of #6031 (B7). The walk's vanished-
	// directory callback throws, so a directory that disappears mid-walk fails the
	// run. A no-op callback shrinks the population with no record, and the exact
	// population check cannot see it because runFiles comes from the same walk.
	it("fails the walk when a tests directory vanishes mid-walk instead of shrinking the population", () => {
		const dir = plant({
			"tests/a.test.ts": TEST(""),
			"tests/vanish/b.test.ts": TEST(""),
		});
		const vanished = join(dir, "tests", "vanish");
		vanish.dir = vanished;
		try {
			expect(() => listWeeklyTestFiles(dir)).toThrow(
				`a tests directory vanished during the population walk: ${vanished}`,
			);
		} finally {
			vanish.dir = undefined;
		}
	});
});

describe("the weekly population over the real tree", () => {
	// Recurrence prevented: a classifier that skips everything (the mutation) or
	// one that skips a file that plainly uses the filesystem. The check reads the
	// test file's own text, an independent route from the classifier's.
	it(
		"skips no file that names a host module or process.platform in its own text",
		async () => {
			const { skipped } = await population();
			const platformFree = [...skipped]
				.filter(([, why]) => why === "platform-free")
				.map(([file]) => file);
			expect(platformFree.length).toBeGreaterThan(0);
			for (const file of platformFree) {
				const text = stripSource(readFileSync(join(ROOT, file), "utf8"), {
					strings: "keep",
				});
				expect(
					text,
					`${file} is classified platform-free but names a host surface`,
				).not.toMatch(
					/\b(?:from|import|mock)\s*\(?\s*["'](?:node:)?(?:fs|path|os|child_process)(?:\/[\w/]*)?["']|process\.platform/,
				);
			}
		},
		TREE_WALK_TIMEOUT_MS * 4,
	);

	// Recurrence prevented: the two lanes drifting. The per-PR lane's files are
	// derived from the same call at run time, so a file that joins the PR lane
	// leaves the weekly run and one that leaves it rejoins, with no list here.
	it(
		"leaves out exactly the per-PR lane's files plus the platform-free ones, and runs the rest",
		async () => {
			const { skipped, counts } = await population();
			const all = listWeeklyTestFiles(ROOT);
			const lane = new Set(getWin32LaneFiles(ROOT));
			for (const file of all)
				if (lane.has(file)) expect(skipped.get(file), file).toBe("pr-lane");
				else
					expect(["platform-free", undefined], file).toContain(
						skipped.get(file),
					);
			expect(counts.testFiles).toBe(all.length);
			expect(counts.runFiles).toBe(all.length - skipped.size);
			expect(counts.prLane).toBe(all.filter((f) => lane.has(f)).length);
			expect(counts.prLane + counts.platformFree + counts.runFiles).toBe(
				all.length,
			);
			// What runs is exactly what reaches a host surface or cannot be resolved.
			expect(counts.touch + counts.unknown).toBe(counts.runFiles);
		},
		TREE_WALK_TIMEOUT_MS * 4,
	);
});
