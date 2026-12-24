import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import readline from "node:readline";
const root = process.cwd(),
	idx = Number(process.env.IDX),
	n = Number(process.env.N),
	tmp = process.env.RUNNER_TEMP,
	only = process.env.ONLY;
const W = JSON.parse(
	fs.readFileSync("scripts/test-shard-weights.json", "utf8"),
).files;
let files = fs
	.readdirSync("tests", { recursive: true })
	.map((f) => "tests/" + f)
	.filter(
		(f) =>
			/\.test\.tsx?$/.test(f) &&
			!f.startsWith("tests/fixtures/") &&
			!f.includes("node_modules"),
	);
files = only
	? only.split(",")
	: files.filter((f) => W[f] === undefined || W[f] >= 1);
const loads = Array(n).fill(0),
	mine = [];
for (const f of files.sort(
	(a, b) => (W[b] ?? 8) - (W[a] ?? 8) || (a < b ? -1 : 1),
)) {
	const k = loads.indexOf(Math.min(...loads));
	loads[k] += (W[f] ?? 8) + 5;
	if (k === idx) mine.push(f);
}
console.log("files", mine.length, "planned", loads[idx]);
const rel = (p) => {
	const r = path.relative(root, p).split(path.sep).join("/");
	return r.startsWith("..") || r === "" ? null : r;
};
async function parse(log) {
	const proc = new Map(),
		pend = new Map(),
		R = { M: new Set(), O: new Set() },
		S = { M: new Set(), O: new Set() },
		L = { M: new Set(), O: new Set() },
		X = new Set();
	let main = null,
		git = false;
	const own = (t) => proc.get(t) ?? t;
	for await (const line of readline.createInterface({
		input: fs.createReadStream(log),
	})) {
		const m = /^(\d+) +(.*)$/.exec(line);
		if (!m) continue;
		const tid = m[1],
			s = m[2];
		if (main === null && /^execve\("[^"]*node"/.test(s) && /vitest/.test(s))
			main = own(tid);
		if (/^(<\.\.\. )?(clone3?|v?fork)/.test(s)) {
			const th = s.startsWith("<...")
				? pend.get(tid)
				: s.includes("CLONE_THREAD");
			if (s.includes("<unfinished")) pend.set(tid, th);
			else {
				const r = /= (\d+)$/.exec(s);
				if (r) proc.set(r[1], th ? own(tid) : r[1]);
			}
			continue;
		}
		const w = own(tid) === main ? "M" : "O";
		if (s.startsWith("getdents64(")) {
			const d = /<([^>]+)>/.exec(s);
			const r = d && (d[1] === root ? "." : rel(d[1]));
			if (r) L[w].add(r);
			continue;
		}
		const ok = /= \d+<([^>]+)>$/.exec(s);
		if (ok) {
			const r = rel(ok[1]);
			if (r) {
				(s.includes("O_DIRECTORY") ? S : R)[w].add(r);
				if (r.startsWith(".git/") && w === "O") git = true;
			}
			continue;
		}
		const a = /^[a-z0-9_]+\((?:AT_FDCWD<([^>]*)>, )?"([^"]*)"/.exec(s);
		if (!a) continue;
		const r = rel(path.resolve(a[1] ?? root, a[2]));
		if (r) {
			S[w].add(r);
			if (s.startsWith("execve(")) X.add(r);
		}
	}
	const keep = (set) =>
		[...set]
			.filter(
				(p) =>
					!p.startsWith("node_modules/") &&
					!p.startsWith(".probe-home/") &&
					!p.startsWith(".vitest-cache") &&
					!p.startsWith(".git/"),
			)
			.sort();
	return {
		git,
		read: { M: keep(R.M), O: keep(R.O) },
		stat: { O: keep(S.O) },
		list: { M: keep(L.M), O: keep(L.O) },
		exec: keep(X),
	};
}
const out = {};
for (const f of mine) {
	const log = path.join(tmp, "st.log"),
		t = path.join(tmp, "time.txt"),
		j = path.join(tmp, "v.json");
	fs.rmSync(log, { force: true });
	fs.rmSync(j, { force: true });
	const t0 = Date.now();
	const r = spawnSync(
		"strace",
		[
			"-f",
			"--seccomp-bpf",
			"-y",
			"-qq",
			"-s",
			"4096",
			"-e",
			"signal=none",
			"-e",
			"trace=%file,getdents64,clone,clone3,vfork,fork",
			"-o",
			log,
			"/usr/bin/time",
			"-o",
			t,
			"-f",
			"%U %S %e",
			process.execPath,
			"node_modules/vitest/vitest.mjs",
			"run",
			f,
			"--configLoader",
			"runner",
			"--reporter=json",
			"--outputFile=" + j,
		],
		{
			stdio: ["ignore", "ignore", "pipe"],
			timeout: 600000,
			env: {
				...process.env,
				PI_LENS_TMP_HYGIENE_RUN_ID: "trace-" + idx + "-" + t0,
			},
			maxBuffer: 1 << 28,
		},
	);
	const [u, sy, e] = (
		fs.existsSync(t)
			? fs.readFileSync(t, "utf8").trim().split("\n").pop()
			: "0 0 0"
	)
		.split(" ")
		.map(Number);
	let test = null;
	try {
		const v = JSON.parse(fs.readFileSync(j, "utf8"));
		test = v.testResults.reduce(
			(s, x) => s + (x.endTime - x.startTime) / 1000,
			0,
		);
	} catch {}
	const size = fs.existsSync(log) ? fs.statSync(log).size : 0;
	out[f] = {
		status: r.status,
		user: u,
		sys: sy,
		wall: e,
		test,
		size,
		...(await parse(log)),
	};
	console.log(
		f,
		"status",
		r.status,
		"cpu",
		(u + sy).toFixed(1),
		"wall",
		e,
		"test",
		test?.toFixed(1),
		"reads",
		out[f].read.O.length + "/" + out[f].read.M.length,
		"git",
		out[f].git,
		"MB",
		(size / 1e6).toFixed(0),
	);
	if (r.status !== 0) console.log(String(r.stderr).slice(-600));
	fs.writeFileSync(path.join(tmp, "trace.json"), JSON.stringify(out));
}
