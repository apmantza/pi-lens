// #6230: the warm edit-check latency of a version-less push server. Each step
// writes the file and runs `pilens_analyze` on it, as a host's post-write hook
// does, and records the elapsed time and whether the finding is reported. The
// sequence holds the shapes the publish-version reading turns on: a
// clean-to-clean edit (typescript-language-server and marksman publish nothing
// for it, so a send stays owed) followed by later edits that do publish.
// No general lapse (#6230 L2): an unanswered clean step reads skipped unless
// an answer or a confirmation path (typescript's tsserver sync confirm,
// marksman's silence fallback) settles it.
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
		dirty: (n) => `# Title\n\nSee [[missing-${n}]].\n`,
		clean: (n) => `# Title\n\nText ${n}.\n`,
		finding: /missing-|non-existent|not exist/i,
		// marksman loads a workspace folder only at a repository root.
		extra: { ".marksman.toml": "", ".git/HEAD": "ref: refs/heads/main\n" },
	},
};

// d: dirty, c: clean. "c c" is the clean-to-clean edit.
const SEQUENCE = ["d", "c", "c", "d", "c", "c", "d", "c"];

// The LSP runner's status in the structured result `pilens_analyze` prints
// (the fenced JSON block): "succeeded" when the server confirmed the bytes,
// "failed" with a blocking finding, "skipped" when the wait expired with no
// answer (#570). Absent: the result held no block to read.
function lspStatus(text) {
	const block = /```json\n([\s\S]*?)\n```/.exec(text);
	if (!block) return "absent";
	try {
		return JSON.parse(block[1]).lsp?.status ?? "absent";
	} catch {
		return "absent";
	}
}

// One step's two checks: the finding matches the bytes, and a clean step reads
// answered or an unconfirmed wait. Under no general lapse (#6230 L2) a clean
// step with no answer and no confirmation path reads "skipped"; it must still
// report no finding, and any other status is a failure.
function expectStep(ctx, spec, label, kind, out) {
	const reported = spec.finding.test(out.text);
	ctx.expect(
		`${label} reports ${kind === "d" ? "the finding" : "no finding"}`,
		kind === "d" ? reported : !reported,
		`${out.ms} ms`,
	);
	if (kind === "c") {
		const status = lspStatus(out.text);
		ctx.expect(
			`${label} is answered or an unconfirmed clean check`,
			status === "succeeded" || status === "skipped",
			`lsp status ${status}`,
		);
	}
	return reported;
}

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
		const reported = expectStep(
			ctx,
			spec,
			`step ${n} (${kind === "d" ? "dirty" : "clean"})`,
			kind,
			out,
		);
		rows.push(`${n}${kind}:${out.ms}ms${reported ? "+" : "-"}`);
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
	const burstReported = expectStep(
		ctx,
		spec,
		"burst: the later (clean) check",
		"c",
		last,
	);
	rows.push(`burst:${last.ms}ms${burstReported ? "+" : "-"}`);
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
		const reported = expectStep(
			ctx,
			spec,
			`after burst ${m} (${kind === "d" ? "dirty" : "clean"})`,
			kind,
			out,
		);
		rows.push(`${m}${kind}:${out.ms}ms${reported ? "+" : "-"}`);
	}
	console.log(`latency ${variant}: ${rows.join(" ")}`);
}
