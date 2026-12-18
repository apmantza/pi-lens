// #6230 slice 2: which send a version-less publication answers when an
// answer is slower than the next send. Each variant drives a real server with
// a document heavy enough that its answer to one write lands after the next
// write's send.
//   slow-answer      tinymist (version-less): a clean write whose compile
//                    outlasts its wait, then a slow dirty write; the late
//                    clean answer may pair with the dirty send and confirm it
//                    clean (the BacklogBurst residual).
//   burst-finding    tinymist (version-less): a dirty write and a clean write
//                    checked at once; the dirty finding arriving after the
//                    clean send may pair with it and settle the clean check as
//                    reported (the BacklogBurst residual).
//   silence-refused  marksman (silentOnClean, version-less): a clean write
//                    answered only after the next, dirty, write was sent, and
//                    the dirty write's own answer past its wait; the late
//                    clean answer may pair with the dirty send and confirm it
//                    clean.
// The servers come from PATH: set VERIFY_SERVER_PATH to the directories that
// hold them (with PI_LENS_DISABLE_TOOL_INSTALL=1 so nothing is downloaded).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const variants = ["slow-answer", "burst-finding", "silence-refused"];

// typst evaluates the loop before the rest of the document, so the loop
// length sets the compile time (tinymist 0.15.14: about 1.5 s per 10 million
// on the lane host).
const typst = {
	file: "doc.typ",
	light: (k) => `= T\n\nText ${k}.\n`,
	clean: (k, n) =>
		`= T\n\n#let s = 0\n#for i in range(${n}) { s = s + i }\n#s\n\nText ${k}.\n`,
	dirty: (k, n) =>
		`= T\n\n#let s = 0\n#for i in range(${n}) { s = s + i }\n#s\n\n#undefinedfn${k}()\n`,
	finding: /unknown variable|undefinedfn/,
};

// marksman 2026-02-08 answers a 5000-section document about 2 s after a
// change, and 200 ms after a change to a small one.
const markdown = {
	file: "doc.md",
	body: (k, n) =>
		Array.from(
			{ length: n },
			(_, i) => `## H${i}\n\nSee [l](#h${(i * 7) % n}) text ${k}.\n`,
		).join("\n"),
	clean: (k, n) => `# T\n\n${markdown.body(k, n)}`,
	dirty: (k, n) => `# T\n\n${markdown.body(k, n)}\nSee [[nope-${k}]].\n`,
	finding: /nope-|non-existent/,
};

const HEAVY = Number(process.env.VERIFY_TYPST_LOOP ?? 16000000);
const MEDIUM = Number(process.env.VERIFY_TYPST_LOOP_MEDIUM ?? 6000000);
const SMALL = Number(process.env.VERIFY_TYPST_LOOP_SMALL ?? 2500000);
const SECTIONS = Number(process.env.VERIFY_MARKDOWN_SECTIONS ?? 5000);

// The check is the LSP probe tool (`pilens_diagnostics source=lsp`, the
// retired lsp_diagnostics), which touches the file through the LSP service:
// the dispatcher has no typst runner, and its edit check skips LSP for a
// document this large. The tool states its verdict in prose: "confirmed
// clean", "check timed out" for an unconfirmed one, or the fixture's finding.
// Anything else (a refusal such as a file over queryMaxFileLines, a tool
// error) exercised no binding, so it fails the drive instead of passing as a
// report (#6290 review CR2).
async function check(ctx, spec, label) {
	const out = await ctx.call(
		"pilens_diagnostics",
		{ source: "lsp", path: spec.file },
		label,
	);
	const status =
		out.error || out.result?.isError
			? "failed"
			: /confirmed clean/.test(out.text)
				? "succeeded"
				: /timed out/.test(out.text)
					? "skipped"
					: spec.finding.test(out.text)
						? "reported"
						: "unrecognized";
	if (status === "failed" || status === "unrecognized")
		ctx.expect(
			`${label} is answered by the LSP check`,
			false,
			`${status}: ${out.error?.message ?? out.text.slice(0, 300)}`,
		);
	return { out, status };
}

// The warm check opens the dirty fixture: it must report the fixture's
// finding, or the server never answered and nothing after it means anything.
async function warm(ctx, spec) {
	const result = await check(ctx, spec, "warm: open dirty");
	ctx.expect(
		"warm check reports the fixture's finding",
		result.status === "reported",
		`lsp status ${result.status}, ${result.out.ms} ms`,
	);
}

export async function setup(ctx, variant) {
	const dirs = process.env.VERIFY_SERVER_PATH;
	if (!dirs)
		throw new Error(
			"set VERIFY_SERVER_PATH to the directories holding the language servers",
		);
	process.env.PATH = `${dirs}${path.delimiter}${process.env.PATH}`;
	if (variant === "silence-refused") {
		// The probe tool refuses a document over 5000 lines unless the user
		// raises `lsp.queryMaxFileLines` (up to 40000) in ~/.pi-lens/config.json,
		// under the drive's pinned HOME (env.sh).
		const globalDir = path.join(os.homedir(), ".pi-lens");
		fs.mkdirSync(globalDir, { recursive: true });
		fs.writeFileSync(
			path.join(globalDir, "config.json"),
			JSON.stringify({ lsp: { queryMaxFileLines: 40000 } }),
		);
		ctx.write(".marksman.toml", "");
		ctx.write(".git/HEAD", "ref: refs/heads/main\n");
		ctx.write(markdown.file, markdown.dirty(0, SECTIONS));
	} else ctx.write(typst.file, "= T\n\n#undefinedfn0()\n");
}

// Under the #6230 arrival-ordinal rule a version-less answer pairs to the send
// ordinal current when it arrives, so a late answer from the previous write
// may settle this check: a clean answer reads "confirmed clean" for dirty
// bytes and a dirty finding reads as the clean check's answer (the
// `BacklogBurst` residual). Assert only the arrival-allowed verdict; `check`
// already fails tool errors and unrecognized text.
function expectArrivalVerdict(ctx, spec, label, result) {
	const reported = spec.finding.test(result.out.text);
	const allowed =
		result.status === "succeeded" ||
		result.status === "skipped" ||
		result.status === "reported";
	ctx.expect(
		`${label} reads an arrival-pairing verdict`,
		allowed,
		`finding ${reported}, lsp status ${result.status}, ${result.out.ms} ms`,
	);
}

export async function run(ctx, variant) {
	if (variant === "slow-answer") {
		await warm(ctx, typst);
		// A: clean, compiled slower than its wait, so its answer is still due
		// when B is sent.
		ctx.write(typst.file, typst.clean(1, HEAVY));
		await check(ctx, typst, "A: heavy clean");
		// B: dirty and slow too, so its own answer comes after A's.
		ctx.write(typst.file, typst.dirty(2, HEAVY));
		expectArrivalVerdict(
			ctx,
			typst,
			"B (dirty)",
			await check(ctx, typst, "B: heavy dirty"),
		);
		return;
	}
	if (variant === "burst-finding") {
		await warm(ctx, typst);
		ctx.write(typst.file, typst.light(1));
		await check(ctx, typst, "settle: light clean");
		// A dirty write and a clean write checked together: A's answer lands
		// inside B's wait, B's own answer after it.
		ctx.write(typst.file, typst.dirty(2, MEDIUM));
		const first = check(ctx, typst, "A: dirty");
		await ctx.sleep(30);
		ctx.write(typst.file, typst.clean(3, SMALL));
		const second = check(ctx, typst, "B: clean");
		const [, b] = await Promise.all([first, second]);
		// A's dirty finding arriving after B's send pairs with B under the
		// arrival rule, so B may read it as reported; B's own clean answer or
		// a timed-out wait are the other arrival-allowed verdicts.
		expectArrivalVerdict(ctx, typst, "B (clean)", b);
		return;
	}
	// silence-refused
	await warm(ctx, markdown);
	ctx.write(markdown.file, markdown.clean(1, SECTIONS));
	await check(ctx, markdown, "A: large clean");
	ctx.write(markdown.file, markdown.dirty(2, SECTIONS));
	expectArrivalVerdict(
		ctx,
		markdown,
		"B (dirty)",
		await check(ctx, markdown, "B: large dirty"),
	);
}
