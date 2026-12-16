// #6230: the warm edit-check latency of a version-less push server. Each step
// writes the file and runs `pilens_analyze` on it, as a host's post-write hook
// does, and records the elapsed time and whether the finding is reported. The
// sequence holds the shapes the publish-version reading turns on: a
// clean-to-clean edit (typescript-language-server and marksman publish nothing
// for it, so a send stays owed) followed by later edits that do publish.
//   typescript  typescript-language-server (built-in `typescript` server)
//   yaml        yaml-language-server
//   markdown    marksman
// The servers come from PATH: set VERIFY_SERVER_PATH to the directories that
// hold them (with PI_LENS_DISABLE_TOOL_INSTALL=1 so nothing is downloaded).
import path from "node:path";

export const variants = ["typescript", "yaml", "markdown"];

const CASES = {
	typescript: {
		file: "src/main.ts",
		dirty: (n) => `export const v${n}: number = "s${n}";\n`,
		clean: (n) => `export const v${n}: number = ${n};\n`,
		finding: /2322|not assignable/,
		extra: {
			"package.json": '{ "name": "x", "version": "0.0.0" }\n',
			"tsconfig.json": '{ "compilerOptions": { "strict": true } }\n',
		},
	},
	yaml: {
		file: "conf.yaml",
		dirty: (n) => `key${n}: [1, 2\n`,
		clean: (n) => `key${n}: ${n}\n`,
		finding: /flow|Unexpected|expected|error/i,
		extra: {},
	},
	markdown: {
		file: "doc.md",
		dirty: (n) => `# Title\n\nSee [here](#missing-${n}).\n`,
		clean: (n) => `# Title\n\nText ${n}.\n`,
		finding: /missing-|non-existent|not exist/i,
		extra: { ".marksman.toml": "" },
	},
};

// d: dirty, c: clean. "c c" is the clean-to-clean edit.
const SEQUENCE = ["d", "c", "c", "d", "c", "c", "d", "c"];

export async function setup(ctx, variant) {
	const dirs = process.env.VERIFY_SERVER_PATH;
	if (!dirs)
		throw new Error(
			"set VERIFY_SERVER_PATH to the directories holding the language servers",
		);
	process.env.PATH = `${dirs}${path.delimiter}${process.env.PATH}`;
	const spec = CASES[variant];
	for (const [rel, content] of Object.entries(spec.extra))
		ctx.write(rel, content);
	ctx.write(spec.file, spec.dirty(0));
}

export async function run(ctx, variant) {
	const spec = CASES[variant];
	// Warm the server: the first analysis spawns and opens.
	await ctx.call("pilens_analyze", { file: spec.file }, "warm: open dirty");
	const rows = [];
	for (const [index, kind] of SEQUENCE.entries()) {
		const n = index + 1;
		ctx.write(spec.file, kind === "d" ? spec.dirty(n) : spec.clean(n));
		const out = await ctx.call(
			"pilens_analyze",
			{ file: spec.file },
			`step ${n}: ${kind === "d" ? "dirty" : "clean"}`,
		);
		const reported = spec.finding.test(out.text);
		rows.push(`${n}${kind}:${out.ms}ms${reported ? "+" : "-"}`);
		ctx.expect(
			`step ${n} (${kind === "d" ? "dirty" : "clean"}) reports ${kind === "d" ? "the finding" : "no finding"}`,
			kind === "d" ? reported : !reported,
			`${out.ms} ms`,
		);
	}
	// A burst: the second edit is written while the first check still runs,
	// so its send goes out with the first send's answer owed. The later check
	// must still report the later bytes, within its budget.
	const n = SEQUENCE.length + 1;
	ctx.write(spec.file, spec.dirty(n));
	const first = ctx.call(
		"pilens_analyze",
		{ file: spec.file },
		`burst ${n}: dirty`,
	);
	await ctx.sleep(30);
	ctx.write(spec.file, spec.clean(n + 1));
	const second = ctx.call(
		"pilens_analyze",
		{ file: spec.file },
		`burst ${n + 1}: clean`,
	);
	const [, last] = await Promise.all([first, second]);
	rows.push(`burst:${last.ms}ms${spec.finding.test(last.text) ? "+" : "-"}`);
	ctx.expect(
		"burst: the later (clean) check reports no finding",
		!spec.finding.test(last.text),
		`${last.ms} ms`,
	);
	// After the burst: a server that coalesced the two sends into one publish
	// leaves one owed; the next ordinary checks must not pay for it.
	for (const [offset, kind] of ["d", "c", "c"].entries()) {
		const m = n + 2 + offset;
		ctx.write(spec.file, kind === "d" ? spec.dirty(m) : spec.clean(m));
		const out = await ctx.call(
			"pilens_analyze",
			{ file: spec.file },
			`after burst ${m}: ${kind === "d" ? "dirty" : "clean"}`,
		);
		const reported = spec.finding.test(out.text);
		rows.push(`${m}${kind}:${out.ms}ms${reported ? "+" : "-"}`);
		ctx.expect(
			`after burst ${m} (${kind === "d" ? "dirty" : "clean"}) reports ${kind === "d" ? "the finding" : "no finding"}`,
			kind === "d" ? reported : !reported,
			`${out.ms} ms`,
		);
	}
	console.log(`latency ${variant}: ${rows.join(" ")}`);
}
