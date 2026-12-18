// #6266: scripts/merge-lcov.mjs turns the five Unit-shard lcov reports into the
// one report the SonarCloud scan reads. Sonar reads a missing or partial report
// as a low coverage figure, never as an error, so every case below is a way an
// unproven report must NOT reach it. The workflow side (artifact names, report
// path, advisory posture) is tests/config/sonar-coverage-scope.test.ts.
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	formatLcov,
	LcovError,
	mergeLcov,
	mergeShards,
	parseArgs,
	parseLcov,
	readShards,
	relativizeToRoot,
} from "../../scripts/merge-lcov.mjs";

const FIXTURE = resolve(
	import.meta.dirname,
	"../fixtures/lcov/vitest-5.1.2-ci-shard-4.info",
);

const TWIN_FIXTURE = resolve(
	import.meta.dirname,
	"../fixtures/lcov/vitest-5.1.2-ci-shard-5-unmapped-twin.info",
);

const record = (
	file: string,
	{
		da = [[1, 1]],
		fn = [] as Array<[number, string, number]>,
		br = [] as Array<[string, string]>,
	} = {},
) =>
	[
		"TN:",
		`SF:${file}`,
		...fn.map(([line, name]) => `FN:${line},${name}`),
		...fn.map(([, name, hits]) => `FNDA:${hits},${name}`),
		...da.map(([line, hits]) => `DA:${line},${hits}`),
		...br.map(([id, hits]) => `BRDA:${id},${hits}`),
		"end_of_record",
		"",
	].join("\n");

let work: string;
let root: string;
let shards: string;

/** A checkout holding `files`, and shard artifacts named `<k>-of-<n>`. */
function layout(files: string[]) {
	for (const file of files) {
		mkdirSync(join(root, file, ".."), { recursive: true });
		writeFileSync(join(root, file), "// source\n");
	}
}
function shard(name: string, text: string | null) {
	mkdirSync(join(shards, name), { recursive: true });
	if (text !== null) writeFileSync(join(shards, name, "lcov.info"), text);
}

beforeEach(() => {
	work = mkdtempSync(join(tmpdir(), "pi-lens-test-merge-lcov-"));
	root = join(work, "checkout");
	shards = join(work, "shards");
	mkdirSync(root);
	mkdirSync(shards);
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

describe("merge-lcov (#6266)", () => {
	// Recurrence: a report summed only on lines, or one that kept a shard's own
	// LF/LH totals, would show a file covered in one shard and absent in the next
	// as partly uncovered, or count a covered line twice.
	it("adds hits per line, function and branch and recomputes the totals", () => {
		const a = parseLcov(
			record("clients/x.ts", {
				da: [
					[1, 1],
					[2, 0],
				],
				fn: [[1, "f", 1]],
				br: [
					["1,0,0", "1"],
					["1,0,1", "-"],
				],
			}),
		);
		const b = parseLcov(
			record("clients/x.ts", {
				da: [
					[1, 0],
					[2, 3],
				],
				fn: [[1, "f", 0]],
				br: [
					["1,0,0", "0"],
					["1,0,1", "2"],
				],
			}) + record("clients/y.ts", { da: [[5, 0]] }),
		);
		const { text, lines } = formatLcov(mergeLcov([a, b]));
		expect(text).toContain("SF:clients/x.ts");
		expect(text).toContain("DA:1,1\nDA:2,3\nLF:2\nLH:2");
		expect(text).toContain("FNDA:1,f\nFNF:1\nFNH:1");
		expect(text).toContain("BRDA:1,0,0,1\nBRDA:1,0,1,2\nBRF:2\nBRH:2");
		expect(text).toContain("SF:clients/y.ts\nFNF:0\nFNH:0\nDA:5,0\nLF:1\nLH:0");
		expect(lines).toEqual({ found: 3, hit: 2 });
	});

	// Recurrence: a branch no shard reached is `-`, which must stay `-` (not
	// executed) and not turn into a 0 the scanner reads as a taken-zero branch.
	it("keeps a branch nobody reached as `-`", () => {
		const one = parseLcov(record("a.ts", { br: [["3,0,0", "-"]] }));
		const { text } = formatLcov(mergeLcov([one, one]));
		expect(text).toContain("BRDA:3,0,0,-\nBRF:1\nBRH:0");
	});

	// Recurrence (#6266 F4): the first version read only hand-made records and a
	// two-file report, and refused the first real shard (945 negative BRDA
	// counts). The fixture is 13 records copied unchanged from the Unit shard 4
	// report of CI run 49825026778: the first 8 source files, in report order, that
	// hold a negative count, plus the three `dist/` records, `package.json`
	// and `extension-build-guard.mjs` the unscoped config also reported.
	describe("a real vitest 5.1.2 shard report", () => {
		const real = readFileSync(FIXTURE, "utf8");
		const negativeIds = [...real.matchAll(/^BRDA:(\d+,\d+,\d+),-\d+$/gm)].map(
			(match) => match[1],
		);
		const records = (text: string) =>
			text.split("end_of_record\n").filter((block) => block.trim() !== "");
		const withoutDist = records(real)
			.filter((block) => !/^SF:dist\//m.test(block))
			.map((block) => `${block}end_of_record\n`)
			.join("");
		/** A checkout holding every source the report names but `dist/`. */
		const checkoutOf = (text: string) =>
			layout(
				[...text.matchAll(/^SF:(.*)$/gm)]
					.map((match) => match[1])
					.filter((file) => !file.startsWith("dist/")),
			);

		it("reads every negative branch count as 0 and sums two copies", () => {
			expect(negativeIds.length).toBe(17);
			const once = parseLcov(withoutDist, "fixture");
			const twice = mergeLcov([once, parseLcov(withoutDist, "fixture")]);
			const out = formatLcov(twice).text;
			expect(out).not.toMatch(/^BRDA:.*,-\d+$/m);
			for (const id of negativeIds)
				expect(out).toMatch(new RegExp(`^BRDA:${id},0$`, "m"));
			const sum = (map: typeof once) =>
				[...map.values()].reduce(
					(total, file) =>
						total + [...file.lines.values()].reduce((a, b) => a + b, 0),
					0,
				);
			expect(sum(twice)).toBe(2 * sum(once));
			// The written report parses back to itself.
			expect(formatLcov(parseLcov(out)).text).toBe(out);
		});

		// The exclusion in vitest.coverage.config.ts keeps `dist/` out of the shard
		// report; this is the proof the merge still refuses one that gets through,
		// naming the paths (the scanner would drop them and read the files as
		// uncovered).
		it("still refuses the `dist/` records the unscoped config reported", () => {
			checkoutOf(real);
			expect(() => relativizeToRoot(parseLcov(real, "fixture"), root)).toThrow(
				/3 report paths name no file in .*: dist\/clients\/bounded-cache\.js, dist\/clients\/env-utils\.js, dist\/clients\/lsp\/server-traits\.js/,
			);
		});

		it("writes the one report from a real shard, end to end", () => {
			checkoutOf(real);
			shard("unit-coverage-lcov-1-of-1", withoutDist);
			const out = join(work, "out", "lcov.info");
			const result = mergeShards({ root, shardsDir: shards, out });
			expect(result.shards).toBe(1);
			expect(result.files).toBe(10);
			expect(readFileSync(out, "utf8")).not.toMatch(/^BRDA:.*,-\d+$/m);
		});
	});

	describe("a report the scanner would take silently is refused", () => {
		const names = (n: number, ks: number[]) =>
			ks.map((k) => `unit-coverage-lcov-${k}-of-${n}`);

		it("accepts every shard of one count", () => {
			for (const name of names(3, [1, 2, 3])) shard(name, record("a.ts"));
			expect(readShards(shards).map((entry) => entry.name)).toEqual(
				names(3, [1, 2, 3]),
			);
		});

		// Recurrence: a lost upload leaves four reports; the scan would publish the
		// coverage of four fifths of the suite as the whole.
		it("names the missing shard", () => {
			for (const name of names(5, [1, 2, 4, 5])) shard(name, record("a.ts"));
			expect(() => readShards(shards)).toThrow(/missing shard 3 of 5/);
		});

		// Recurrence: a re-shard (#3753) that leaves an old artifact in the mix.
		it("refuses artifacts that disagree on the shard count", () => {
			shard("unit-coverage-lcov-1-of-5", record("a.ts"));
			shard("unit-coverage-lcov-2-of-4", record("a.ts"));
			expect(() => readShards(shards)).toThrow(/disagree on the count/);
		});

		// Recurrence: `-01-of-5` and `-1-of-5` read as the same shard, so a count
		// by directory would call five reports complete with shard 2 missing.
		it("refuses one shard named twice", () => {
			shard("unit-coverage-lcov-1-of-2", record("a.ts"));
			shard("unit-coverage-lcov-01-of-2", record("a.ts"));
			expect(() => readShards(shards)).toThrow(/appears twice/);
		});

		it("refuses a shard outside 1..n and a stranger in the directory", () => {
			shard("unit-coverage-lcov-6-of-5", record("a.ts"));
			expect(() => readShards(shards)).toThrow(/outside 1\.\.5/);
			rmSync(join(shards, "unit-coverage-lcov-6-of-5"), { recursive: true });
			shard("unit-test-results-linux-shard-1", record("a.ts"));
			expect(() => readShards(shards)).toThrow(
				/not a Unit shard coverage artifact/,
			);
		});

		it("refuses an empty directory and one that does not exist", () => {
			expect(() => readShards(shards)).toThrow(/holds no shard/);
			expect(() => readShards(join(work, "nowhere"))).toThrow(LcovError);
		});

		// Recurrence: vitest writes no lcov on a run that measured nothing.
		it("refuses a shard with no report, an empty one, and one naming no file", () => {
			shard("unit-coverage-lcov-1-of-1", null);
			expect(() => readShards(shards)).toThrow(/has no lcov\.info/);
			shard("unit-coverage-lcov-1-of-1", "");
			expect(() => readShards(shards)).toThrow(/names no file/);
		});

		// Fail closed on an unknown record kind: a version bump that adds one
		// (`VER`, `FNL`) must not be dropped by a merge that does not know it.
		it("refuses an unknown record", () => {
			expect(() => parseLcov("SF:a.ts\nVER:2\nend_of_record\n", "r")).toThrow(
				/unknown record/,
			);
		});

		it.each([
			["a bad DA", "SF:a.ts\nDA:x,1\nend_of_record\n", /bad DA/],
			["a bad BRDA", "SF:a.ts\nBRDA:1,0,1\nend_of_record\n", /bad BRDA/],
			["an FNDA for no FN", "SF:a.ts\nFNDA:1,f\nend_of_record\n", /bad FNDA/],
			["an unclosed record", "SF:a.ts\nDA:1,1\n", /not closed/],
			["a line outside a record", "DA:1,1\n", /outside a record/],
		])("refuses %s", (_name, text, message) => {
			expect(() => parseLcov(text, "r")).toThrow(message);
		});

		// Recurrence (#6266 F8, F13): `Number()` read an empty field as 0 and `0x10`
		// as 16, so a truncated record became a valid uncovered line.
		it("refuses a number that is empty, hex, exponent or negative", () => {
			for (const [body, message] of [
				["DA:,3", /bad DA/],
				["DA:5,", /bad DA/],
				["DA:-4,1", /bad DA/],
				["DA:0x10,1", /bad DA/],
				["DA:1e1,1", /bad DA/],
				// Round 2 verify R2-3: a line 0, and a count past a safe integer
				// (400 nines read as Infinity and was written out).
				["DA:0,1", /bad DA/],
				[`DA:1,${"9".repeat(400)}`, /bad DA/],
				["FN:0,f", /bad FN /],
				["BRDA:1,0,0,", /bad BRDA/],
				["FN:,f", /bad FN /],
				["FN:1,f\nFNDA:-1,f", /bad FNDA/],
			] as const)
				expect(
					() => parseLcov(`SF:a.ts\n${body}\nend_of_record\n`, "r"),
					body,
				).toThrow(message);
		});
	});

	describe("source paths match the checkout", () => {
		// Recurrence (#6266): a report in compiled `.js` lines, or one whose paths
		// carry another machine's prefix, names no file the scan job's checkout
		// holds; the scanner drops each record and the file reads as uncovered.
		it("refuses a path the checkout does not hold, naming it", () => {
			layout(["clients/a.ts"]);
			const report = parseLcov(
				record("clients/a.ts") + record("clients/a.js") + record("tests/t.ts"),
			);
			expect(() => relativizeToRoot(report, root)).toThrow(
				/2 report paths name no file in .*: clients\/a\.js, tests\/t\.ts/,
			);
		});

		// Recurrence (#6266 round 3, run 49862997250): shard 5 reported two files as
		// compiled `.js` twins with no source map applied, while the other four
		// shards reported them as `.ts`; the merge refused the whole report and the
		// scan never ran. The records below are that shard's two, verbatim. They are
		// dropped by name, counted, and the `.ts` figure comes from the other shards.
		it("drops the real unmapped compiled twins by name and keeps the .ts figure", () => {
			layout([
				"clients/instance-reaper-state.ts",
				"clients/installer/managed-tool-refresh.ts",
			]);
			const twins = readFileSync(TWIN_FIXTURE, "utf8");
			shard(
				"unit-coverage-lcov-1-of-2",
				record("clients/instance-reaper-state.ts", { da: [[6, 15]] }) +
					record("clients/installer/managed-tool-refresh.ts", { da: [[1, 2]] }),
			);
			shard("unit-coverage-lcov-2-of-2", twins);
			const out = join(work, "out", "lcov.info");
			const result = mergeShards({ root, shardsDir: shards, out });
			expect(result.unmapped).toEqual([
				"clients/installer/managed-tool-refresh.js",
				"clients/instance-reaper-state.js",
			]);
			expect(result.files).toBe(2);
			const text = readFileSync(out, "utf8");
			expect(text).not.toMatch(/^SF:.*\.js$/m);
			// 15 hits from shard 1 alone: the twin's 14 are not filed under the .ts.
			expect(text).toContain("DA:6,15");
		});

		// Recurrence: a `.js` with no `.ts` beside it is not a twin of anything, and
		// the admission is opt-in per call, so every other caller still refuses.
		it("still refuses a .js with no .ts twin, and every .js when the caller does not opt in", () => {
			layout(["clients/a.ts", "clients/b.js"]);
			const dropped: string[] = [];
			expect(() =>
				relativizeToRoot(parseLcov(record("clients/c.js")), root, dropped),
			).toThrow(/name no file/);
			expect(dropped).toEqual([]);
			// A real `.js` file with no `.ts` beside it is a source, not a twin.
			expect([
				...relativizeToRoot(
					parseLcov(record("clients/b.js")),
					root,
					dropped,
				).keys(),
			]).toEqual(["clients/b.js"]);
			expect(() =>
				relativizeToRoot(parseLcov(record("clients/a.js")), root),
			).toThrow(/name no file/);
		});

		it("refuses a directory, which exists but is no source file", () => {
			layout(["clients/a.ts"]);
			expect(() =>
				relativizeToRoot(parseLcov(record("clients")), root),
			).toThrow(/name no file/);
		});

		it("rewrites an absolute path under the root and refuses one outside it", () => {
			layout(["clients/a.ts"]);
			const inside = relativizeToRoot(
				parseLcov(record(join(root, "clients", "a.ts"))),
				root,
			);
			expect([...inside.keys()]).toEqual(["clients/a.ts"]);
			expect(() =>
				relativizeToRoot(parseLcov(record("/runner/other/a.ts")), root),
			).toThrow(/outside/);
			expect(() =>
				relativizeToRoot(parseLcov(record("../x/a.ts")), root),
			).toThrow(/outside/);
		});
	});

	it("writes one merged report from five shard artifacts", () => {
		layout(["clients/a.ts", "tools/b.ts"]);
		for (const k of [1, 2, 3, 4, 5])
			shard(
				`unit-coverage-lcov-${k}-of-5`,
				record("clients/a.ts", {
					da: [
						[1, k === 2 ? 1 : 0],
						[2, 0],
					],
				}) + (k === 5 ? record("tools/b.ts", { da: [[1, 4]] }) : ""),
			);
		const out = join(work, "out", "coverage", "lcov.info");
		expect(mergeShards({ root, shardsDir: shards, out })).toEqual({
			shards: 5,
			files: 2,
			lines: { found: 3, hit: 2 },
			unmapped: [],
		});
		expect(readFileSync(out, "utf8")).toContain(
			"SF:clients/a.ts\nFNF:0\nFNH:0\nDA:1,1\nDA:2,0\nLF:2\nLH:1",
		);
	});

	it("writes nothing when a shard is refused", () => {
		layout(["clients/a.ts"]);
		shard("unit-coverage-lcov-1-of-2", record("clients/a.ts"));
		const out = join(work, "lcov.info");
		expect(() => mergeShards({ root, shardsDir: shards, out })).toThrow(
			/missing shard 2 of 2/,
		);
		expect(() => readFileSync(out)).toThrow(/ENOENT/);
	});

	it("parses the three flags and refuses the rest", () => {
		expect(parseArgs(["--root", ".", "--shards", "s", "--out", "o"])).toEqual({
			root: ".",
			shardsDir: "s",
			out: "o",
		});
		expect(() => parseArgs(["--root", "."])).toThrow(/--shards is required/);
		expect(() => parseArgs(["--bogus", "x"])).toThrow(/unknown argument/);
		expect(() => parseArgs(["--root"])).toThrow(/needs a value/);
	});

	it("refuses a flag with no value at the end of argv", () => {
		expect(() => parseArgs(["--root"])).toThrow("--root needs a value");
		expect(() => parseArgs(["--shards", "s", "--out"])).toThrow(
			"--out needs a value",
		);
	});
});
