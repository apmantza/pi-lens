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
//   slow-answer-versioned        jedi (publishes-versioned): the same dirty
//                    B check against a versioned server; B must not read
//                    confirmed clean.
//   burst-finding-versioned      jedi: the same burst against a versioned
//                    server; A's finding must not be B's verdict.
//   silence-refused  marksman (silentOnClean, version-less): a clean write
//                    answered only after the next, dirty, write was sent, and
//                    the dirty write's own answer past its wait; the late
//                    clean answer may pair with the dirty send and confirm it
//                    clean.
// The servers come from PATH: set VERIFY_SERVER_PATH to the directories that
// hold them (with PI_LENS_DISABLE_TOOL_INSTALL=1 so nothing is downloaded).
import fs from "node:fs";
import path from "node:path";

export const variants = [
	"slow-answer",
	"slow-answer-versioned",
	"burst-finding",
	"burst-finding-versioned",
	"silence-refused",
];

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
	finding: /undefinedfn\d+/,
	ownFinding: /undefinedfn2\b/,
};

// marksman 2026-02-08 answers a 5000-section document about 2 s after a
// change, and 200 ms after a change to a small one.
const python = {
	file: "mod.py",
	light: (k) => `value_${k} = ${k}\n`,
	clean: (k) => `value_${k} = ${k}\n`,
	dirty: (k) => `${"\n".repeat(k)}value_${k} = (\n`,
	finding: /SyntaxError:/,
	// B starts on line 3; warm starts on line 1. Jedi includes the location
	// in its diagnostic row, even when its message does not quote the source.
	ownFinding: /^L3:\d+: [^\n]*SyntaxError: [^\n]*\(mod\.py, line 3\)/m,
};

const markdown = {
	file: "doc.md",
	body: (k, n) =>
		Array.from(
			{ length: n },
			(_, i) => `## H${i}\n\nSee [l](#h${(i * 7) % n}) text ${k}.\n`,
		).join("\n"),
	clean: (k, n) => `# T\n\n${markdown.body(k, n)}`,
	dirty: (k, n) => `# T\n\n${markdown.body(k, n)}\nSee [[nope-${k}]].\n`,
	finding: /nope-\d+/,
	ownFinding: /nope-2\b/,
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
	const startedAt = Date.now();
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
	return { out, status, startedAt, finishedAt: Date.now() };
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
	const configPath = path.join(ctx.ws, ".answer-binding-config.json");
	if (
		variant === "slow-answer-versioned" ||
		variant === "burst-finding-versioned"
	) {
		// jedi is the `fallbackFor: python` alternate and answers as the primary
		// only when the operator disables pyright; pin that for this drive only.
		fs.writeFileSync(
			configPath,
			JSON.stringify({ lsp: { disabledServers: ["python"] } }),
		);
		process.env.PI_LENS_CONFIG_PATH = configPath;
		ctx.write(python.file, python.dirty(0));
		return;
	}
	if (variant === "silence-refused") {
		// The probe tool refuses a document over 5000 lines unless the user
		// raises `lsp.queryMaxFileLines` (up to 40000) in the global config.
		fs.writeFileSync(
			configPath,
			JSON.stringify({ lsp: { queryMaxFileLines: 40000 } }),
		);
		process.env.PI_LENS_CONFIG_PATH = configPath;
		ctx.write(".marksman.toml", "");
		ctx.write(".git/HEAD", "ref: refs/heads/main\n");
		ctx.write(markdown.file, markdown.dirty(0, SECTIONS));
	} else ctx.write(typst.file, "= T\n\n#undefinedfn0()\n");
}

// A versioned server's publication names the bytes it covers, so a dirty
// check must never read confirmed clean. A version-less server's late clean
// answer pairs to the send ordinal current at arrival (the BacklogBurst
// residual), so B may read confirmed clean only when A read skipped (its
// clean answer was still owed at B's send); when A already read confirmed
// clean before B was sent, B's confirmed clean is a stale pre-send clean and
// fails. B's reported finding must be B's own.
function expectSlowAnswer(ctx, spec, a, b, versioned) {
	const reported = spec.ownFinding.test(b.out.text);
	const staleClean =
		b.status === "succeeded" && (versioned || a.status !== "skipped");
	ctx.expect(
		versioned
			? "B (dirty) does not read confirmed clean against a versioned server"
			: "B (dirty) does not read confirmed clean unless A read skipped",
		!staleClean,
		`A status ${a.status}, B finding ${reported}, lsp status ${b.status}, ${b.out.ms} ms`,
	);
	ctx.expect(
		"B (dirty) reported finding is B's own",
		b.status !== "reported" || reported,
		`B finding ${reported}, lsp status ${b.status}, ${b.out.ms} ms`,
	);
}

// I1 lists a standing finding even when it settles nothing, so the fixture
// finding must appear in A's or B's output text: "A timed out, B confirmed
// clean, no finding anywhere" loses the finding and fails. On a versioned
// server B's verdict must not be reported from A's finding; a retained finding
// beside B's own clean answer stays allowed.
function expectBurstFinding(ctx, spec, a, b, versioned) {
	const inA = spec.ownFinding.test(a.out.text);
	const inB = spec.ownFinding.test(b.out.text);
	ctx.expect(
		"A or B lists the fixture's finding",
		inA || inB,
		`A finding ${inA} (${a.status}), B finding ${inB} (${b.status})`,
	);
	ctx.expect(
		"B (clean) does not report A's finding as its verdict on a versioned server",
		!(versioned && b.status === "reported"),
		`B finding ${inB}, lsp status ${b.status}, ${b.out.ms} ms`,
	);
}

// The dirty B may read confirmed clean only when A read skipped (the late
// clean answer was still owed at B's send and pairs with it); when A already
// read confirmed clean before B's send, B's confirmed clean is a stale
// pre-send clean. When A read confirmed clean, a preserved older answer leaves
// B timed out or reporting its own dirty finding. A timed-out B after A's
// confirmed clean is the unconfirmed stored answer case: it must leave the
// `lsp-empty-publish-unattributed` evidence record, so a silence fallback
// confirming dirty bytes fails instead of passing.
async function expectSilenceRefused(ctx, spec, a, b) {
	const reported = spec.ownFinding.test(b.out.text);
	ctx.expect(
		"B (dirty) does not read confirmed clean when A read clean before its send",
		!(b.status === "succeeded" && a.status !== "skipped"),
		`A status ${a.status}, B finding ${reported}, lsp status ${b.status}, ${b.out.ms} ms`,
	);
	ctx.expect(
		"B (dirty) reported finding is B's own",
		b.status !== "reported" || reported,
		`B finding ${reported}, lsp status ${b.status}, ${b.out.ms} ms`,
	);
	if (a.status === "succeeded") {
		ctx.expect(
			"preserved older answer leaves B timed out or reporting its own finding",
			b.status === "skipped" || b.status === "reported",
			`B finding ${reported}, lsp status ${b.status}, ${b.out.ms} ms`,
		);
		if (b.status === "skipped") {
			const health = await ctx.call(
				"pilens_health",
				{},
				"health: unconfirmed stored answer",
			);
			const degradations = health.json?.degradations ?? [];
			const recorded =
				Array.isArray(degradations) &&
				degradations.some(
					(row) => row?.kind === "lsp-empty-publish-unattributed",
				);
			ctx.expect(
				"unconfirmed stored answer records lsp-empty-publish-unattributed",
				recorded || /lsp-empty-publish-unattributed/.test(health.text ?? ""),
				`lsp status ${b.status}, ${health.ms} ms`,
			);
		}
	}
}

// Inspect only this drive's pinned home after graceful shutdown drained the
// logger. These servers do not emit publication versions or arrival pairings
// to the latency sink. A send version is not a publication version. Without
// that distinguishing evidence, this drive must not certify the variant.
export async function afterStop(ctx, variant) {
	const log = path.join(process.env.PI_LENS_HOME, "latency.log");
	const raw = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
	const rows = raw
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
	const b = ctx.answerBindingB;
	const silent = rows.filter(
		(row) =>
			row.phase === "lsp_silent_clean_confirm" &&
			row.filePath === path.join(ctx.ws, "doc.md") &&
			Date.parse(row.ts) >= b.startedAt &&
			Date.parse(row.ts) <= b.finishedAt,
	);
	ctx.record("drained answer-binding evidence", {
		latencyRows: rows.length,
		silent,
	});
	if (variant === "silence-refused" && b.status === "succeeded")
		ctx.expect(
			"B clean was not confirmed by the silence gate",
			silent.length === 0,
			`${silent.length} silence confirmations during B`,
		);
	ctx.inconclusive(
		variant.endsWith("-versioned")
			? "publication version unavailable: sends do not prove versioned publications"
			: "arrival pairing unavailable: verdict text and send phases do not prove which publication answered B",
	);
}

export async function run(ctx, variant) {
	if (variant === "slow-answer" || variant === "slow-answer-versioned") {
		const versioned = variant === "slow-answer-versioned";
		const spec = versioned ? python : typst;
		await warm(ctx, spec);
		// A: clean, compiled slower than its wait on tinymist, so its answer
		// is still due when B is sent.
		ctx.write(spec.file, spec.clean(1, HEAVY));
		const a = await check(ctx, spec, "A: heavy clean");
		// B: dirty and slow too, so its own answer comes after A's.
		ctx.write(spec.file, spec.dirty(2, HEAVY));
		const b = await check(ctx, spec, "B: heavy dirty");
		ctx.answerBindingB = b;
		expectSlowAnswer(ctx, spec, a, b, versioned);
		return;
	}
	if (variant === "burst-finding" || variant === "burst-finding-versioned") {
		const versioned = variant === "burst-finding-versioned";
		const spec = versioned ? python : typst;
		await warm(ctx, spec);
		ctx.write(spec.file, spec.light(1));
		await check(ctx, spec, "settle: light clean");
		// A dirty write and a clean write checked together: A's answer lands
		// inside B's wait, B's own answer after it.
		ctx.write(spec.file, spec.dirty(2, MEDIUM));
		const first = check(ctx, spec, "A: dirty");
		await ctx.sleep(30);
		ctx.write(spec.file, spec.clean(3, SMALL));
		const second = check(ctx, spec, "B: clean");
		const [a, b] = await Promise.all([first, second]);
		ctx.answerBindingB = b;
		expectBurstFinding(ctx, spec, a, b, versioned);
		return;
	}
	// silence-refused
	await warm(ctx, markdown);
	ctx.write(markdown.file, markdown.clean(1, SECTIONS));
	const a = await check(ctx, markdown, "A: large clean");
	ctx.write(markdown.file, markdown.dirty(2, SECTIONS));
	const b = await check(ctx, markdown, "B: large dirty");
	ctx.answerBindingB = b;
	await expectSilenceRefused(ctx, markdown, a, b);
}
