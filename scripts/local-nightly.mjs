#!/usr/bin/env node
/**
 * Run the LSP nightly on this machine, in a container (#6498).
 *
 *   node scripts/local-nightly.mjs rust-borrow          one fixture
 *   node scripts/local-nightly.mjs rust go              every fixture of a server
 *   node scripts/local-nightly.mjs --all                every server
 *   node scripts/local-nightly.mjs --linters=ruff-lint,taplo only these
 *
 * It runs `scripts/smoke-tools.mjs`, the nightly's own harness, on the working
 * tree or on `--ref`. Both nightlies run the same rows and are the source of
 * truth; this one also repeats a row, slows it down and shows what the server
 * said. See
 * docs/local-nightly.md for the options, the exit codes and the costs.
 *
 * The container gets the source on stdin and two mounts: one named volume for
 * the installed servers and one results directory. It never sees the home
 * directory, the container socket or a credential.
 */
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "./lib/is-main-module.mjs";
import { reportNight } from "./lib/lsp-timing-store.mjs";
import {
	compare,
	EXIT,
	exitCodeOf,
	LAYERS,
	parseOptions,
	rateOf,
	tally,
	UsageError,
} from "./lib/local-nightly.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** Everything this tool creates has this name; it removes nothing else. */
const NAME = "pi-lens-local-nightly";
const IMAGE = `localhost/${NAME}`;
const RECIPE = [
	"local-nightly/Containerfile",
	"local-nightly/plan.mjs",
	"local-nightly/select.mjs",
	"local-nightly/run.sh",
	"local-nightly/server-text.mjs",
	"provision-lsp-servers.sh",
	"provision-linters.sh",
	"lib/test-runner-manifests/pom.xml",
	"lib/test-runner-manifests/CalcTest.java",
	"lib/test-runner-manifests/Calc.Tests.csproj",
	"lib/test-runner-manifests/CalcTest.cs",
];

const HELP = `Usage: node scripts/local-nightly.mjs <server or fixture>... | --all [options]
       node scripts/local-nightly.mjs --linters=<a,b|all> [options]
       node scripts/local-nightly.mjs --formatters=<a,b|all> [options]
       node scripts/local-nightly.mjs --autofix=<a,b|all> [options]
       node scripts/local-nightly.mjs --test-runners=<a,b|all> [options]

  --repeat=N        run every row N times and print its pass rate (1)
  --slow=N          give the container 1/N of its CPU time (1)
  --ref=<git ref>   test this commit (default: the working tree)
  --against=<ref>   run the same rows on a second commit and compare
  --refresh=<name>  install this server program again first, e.g. expert
  --linters=a,b     run the linter events only, no language server
  --formatters=a,b  run the format rows only, no language server
  --autofix=a,b     run the autofix rows only, no language server
  --test-runners=a,b  run the test-runner rows only, no language server
  --layers=a,b      of ${LAYERS.join(", ")} (all; lsp always runs)
  --cpus=N          CPUs the container sees and may use (4)
  --memory-gb=N     memory limit (16)
  --timeout-min=N   stop the image build, or one side, after this time (180)
  --out=<dir>       results (.local-nightly/<time>)

  --stop            remove a container a killed run left behind
  --clean           remove this tool's container, volume and images

Exit: 0 every row ran and none is red, 1 a red row, 3 a row did not run,
64 usage, 124 timeout, 130 interrupted.`;

const engine = ["podman", "docker"].find(
	(name) => spawnSync(name, ["--version"], { stdio: "ignore" }).status === 0,
);

class RunError extends Error {
	constructor(message, code = EXIT.notRun) {
		super(message);
		this.code = code;
	}
}

function run(command, args, options = {}) {
	const result = spawnSync(command, args, {
		cwd: repo,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		...options,
	});
	if (result.error) throw result.error;
	return result;
}

function output(command, args, options) {
	const result = run(command, args, options);
	if (result.status !== 0)
		throw new RunError(
			`${command} ${args.slice(0, 3).join(" ")} failed: ${String(result.stderr).trim()}`,
		);
	return result.stdout.trim();
}

/** The tree to test: a ref's, or the working tree with its unignored files. */
function treeOf(ref, scratch) {
	if (ref) return output("git", ["rev-parse", "--verify", `${ref}^{tree}`]);
	// A throwaway index, so the developer's own staging is not touched.
	const env = { ...process.env, GIT_INDEX_FILE: path.join(scratch, "index") };
	output("git", ["read-tree", "HEAD"], { env });
	output("git", ["add", "--all", "."], { env });
	return output("git", ["write-tree"], { env });
}

const describe = (ref) =>
	ref
		? `${ref} (${output("git", ["rev-parse", "--short=12", `${ref}^{commit}`])})`
		: `working tree on ${output("git", ["rev-parse", "--short=12", "HEAD"])}`;

function ownImages() {
	return output(engine, [
		"images",
		"--filter",
		`reference=${IMAGE}`,
		"--format",
		"{{.Repository}}:{{.Tag}}",
	])
		.split("\n")
		.filter((image) => image.startsWith(`${IMAGE}:`));
}

/**
 * Run the engine until it ends, a signal arrives or the bound passes; `halt`
 * must then end it. Resolves to its exit code, or to what stopped it.
 */
async function supervise(args, stdio, seconds, halt) {
	let child;
	let stopped = null;
	const stop = (code) => {
		stopped ??= code;
		halt(child);
	};
	const onSignal = () => stop(EXIT.interrupted);
	const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
	// Before the spawn: a signal between the two would end this process and
	// leave the engine running.
	for (const signal of signals) process.on(signal, onSignal);
	const timer = setTimeout(() => stop(EXIT.timeout), seconds * 1000);
	try {
		// Its own process group: a Ctrl-C reaches this process alone.
		child = spawn(engine, args, { cwd: repo, detached: true, stdio });
		const code = await new Promise((resolve, reject) => {
			child.on("error", reject);
			child.on("close", resolve);
		});
		return stopped ?? code;
	} finally {
		clearTimeout(timer);
		for (const signal of signals) process.off(signal, onSignal);
	}
}

/** Build the image when its recipe changed; its tag is the recipe's digest. */
async function ensureImage(log, seconds) {
	const digest = crypto.createHash("sha256");
	for (const file of RECIPE)
		digest.update(fs.readFileSync(path.join(repo, "scripts", file)));
	const image = `${IMAGE}:${digest.digest("hex").slice(0, 12)}`;
	if (!ownImages().includes(image)) {
		console.log(`building ${image} (log: ${log})`);
		const fd = fs.openSync(log, "a");
		const code = await supervise(
			[
				"build",
				"--tag",
				image,
				"--file",
				"scripts/local-nightly/Containerfile",
				"scripts",
			],
			["ignore", fd, fd],
			seconds,
			(child) => process.kill(-child.pid, "SIGTERM"),
		);
		fs.closeSync(fd);
		if (code !== 0)
			throw new RunError(
				`the image did not build: ${log}`,
				[EXIT.timeout, EXIT.interrupted].includes(code) ? code : EXIT.notRun,
			);
		for (const old of ownImages()) if (old !== image) run(engine, ["rmi", old]);
	}
	return image;
}

/** An engine that hangs must not hold up the cleanup: past this, the call throws. */
const CONTAINER_CALL = { timeout: 30_000, killSignal: "SIGKILL" };

const containerState = (container = NAME) =>
	run(
		engine,
		["inspect", "--format", "{{.State.Status}}", container],
		CONTAINER_CALL,
	).stdout.trim();

/** By name only for `--stop` and `--clean`; a run removes its own id. */
function removeContainer(container = NAME) {
	run(engine, ["rm", "--force", "--time", "0", container], CONTAINER_CALL);
	return containerState(container) === "";
}

/** The id the engine wrote for the container this run created, or "". */
function idIn(cidfile) {
	try {
		return fs.readFileSync(cidfile, "utf8").trim();
	} catch {
		return "";
	}
}

/** Run one side to its end, its bound or an interrupt; the container is gone after. */
async function runSide(options, { image, source, out, refresh }) {
	const seconds = Math.ceil(options.timeoutMin * 60);
	const cidfile = `${source}.cid`;
	const args = [
		"run",
		"--rm",
		"--init",
		"--interactive",
		`--cidfile=${cidfile}`,
		`--name=${NAME}`,
		`--cpus=${options.cpus / options.slow}`,
		`--memory=${options.memoryGb}g`,
		"--pids-limit=8192",
		`--volume=${NAME}:/cache`,
		`--volume=${out}:/out:Z`,
		...(refresh ? [`--env=REFRESH_PROGRAM=${refresh}`] : []),
		image,
		String(seconds),
		String(options.cpus),
		String(options.repeat),
		options.layers.join(","),
		...options.names,
	];
	const stdin = fs.openSync(source, "r");
	// The container has the same bound; this one covers an engine that hangs.
	const code = await supervise(
		args,
		[stdin, "inherit", "inherit"],
		seconds + 60,
		(child) => {
			const id = idIn(cidfile);
			// No container yet: end the client that would create it.
			if (!id) return child.kill("SIGTERM");
			let removed = false;
			try {
				removed = removeContainer(id);
			} catch (error) {
				console.error(`could not remove the container: ${error.message}`);
			}
			// The client waits for a container that is still there; end it too.
			if (!removed) child.kill("SIGKILL");
		},
	);
	fs.closeSync(stdin);
	const id = idIn(cidfile);
	fs.rmSync(cidfile, { force: true });
	// 125 is the engine's own refusal; with no id of ours, the name was taken.
	if (code === 125 && !id && containerState())
		throw new RunError(
			`another run holds the container ${NAME}; wait for it, or --stop removes it`,
			EXIT.usage,
		);
	if (id && !removeContainer(id))
		throw new RunError(`the container ${NAME} is still there; run --stop`);
	// 137: `timeout` had to kill what ignored its first signal.
	return code === 137 ? EXIT.timeout : code;
}

const jsonLines = (file) =>
	fs.existsSync(file)
		? fs
				.readFileSync(file, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line))
		: [];

function readSide(out, repeat) {
	const planFile = path.join(out, "plan.json");
	let plan;
	try {
		plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
	} catch {
		return {
			plan: { layers: {}, servers: [] },
			rows: [],
			problems: [`the run ended before its plan was made; see ${out}`],
		};
	}
	const passes = [];
	for (let pass = 1; pass <= repeat; pass++) {
		const layers = {};
		for (const layer of Object.keys(plan.layers)) {
			const base = path.join(out, `pass${pass}.${layer}`);
			layers[layer] = {
				exit: fs.existsSync(`${base}.exit`)
					? Number(fs.readFileSync(`${base}.exit`, "utf8"))
					: null,
				tables: jsonLines(`${base}.rows.jsonl`),
			};
		}
		passes.push(layers);
	}
	const exits = passes.flatMap((layers, index) =>
		Object.values(layers).flatMap(({ tables }) =>
			tables
				.flatMap((table) => table.unexpectedExits ?? [])
				.map((line) => `pass ${index + 1}: ${line}`),
		),
	);
	return { plan, exits, ...tally(plan, passes) };
}

/** This run's timings against the stored GitHub nights; nothing is written. */
function printTimings(out, repeat) {
	const logs = Array.from({ length: repeat }, (_, i) =>
		path.join(out, `pass${i + 1}.lsp-budgets.log`),
	).filter((file) => fs.existsSync(file));
	if (logs.length === 0) return;
	console.log("");
	reportNight({
		text: logs.map((file) => fs.readFileSync(file, "utf8")).join("\n"),
		ownOnly: true,
	});
}

/** The last things a red fixture's servers said, from the pass that failed. */
function printServerText(out, rows, repeat) {
	const shown = new Set();
	for (const row of rows) {
		const id = `${row.layer} ${row.lang}`;
		if (row.failed === 0 || shown.has(id)) continue;
		shown.add(id);
		for (let pass = 1; pass <= repeat; pass++) {
			const file = path.join(out, `pass${pass}.${row.layer}.servers.jsonl`);
			const said = jsonLines(file).filter((entry) => entry.lang === row.lang);
			if (said.length === 0) continue;
			console.log(
				`\n  what the servers of ${id} said in pass ${pass} (${said.length} lines, at most the last 12 here; ${file})`,
			);
			for (const { command, kind, text } of said.slice(-12))
				console.log(
					`    ${command} ${kind}: ${text.replace(/[\s\p{Cc}]+/gu, " ").slice(0, 300)}`,
				);
		}
	}
}

function printSide(label, side, out, repeat) {
	const { rows, problems } = side;
	console.log(`\n=== ${label} ===`);
	for (const [state, count] of [
		["RED", "failed"],
		["NOT RUN", "notRun"],
		["LATE", "late"],
	]) {
		const list = rows.filter((row) => row[count] > 0);
		if (list.length === 0) continue;
		console.log(`\n${state}`);
		for (const row of list)
			console.log(`  ${row.key}: ${rateOf(row)}\n      ${row.detail}`);
	}
	if (repeat > 1) {
		console.log("\nPASS RATES");
		for (const row of rows) console.log(`  ${row.key}: ${rateOf(row)}`);
	}
	printServerText(out, rows, repeat);
	for (const line of side.exits ?? []) console.log(`\n${line}`);
	for (const problem of problems) console.log(`\nNOT RUN  ${problem}`);
	const count = (name) => rows.filter((row) => row[name] > 0).length;
	console.log(
		`\n${rows.length} rows: ${count("failed")} red, ${count("notRun")} not run, ${rows.filter((r) => r.passed === r.total).length} passed every time, ${count("known")} known-defect, ${count("none")} no-diagnostics, ${count("late")} late. Results: ${out}`,
	);
}

async function runNightly(options) {
	const left = containerState();
	if (left)
		throw new RunError(
			`a run is in progress, or a killed one left its container (${left}); --stop removes it`,
			EXIT.usage,
		);
	const stamp = new Date().toISOString().slice(0, 19).replaceAll(":", "-");
	const root = path.resolve(
		options.out ?? path.join(repo, ".local-nightly", stamp),
	);
	fs.mkdirSync(root, { recursive: true });
	// One install serves both sides, so they compare the same version.
	const sides = [{ ref: options.ref, dir: "run", refresh: options.refresh }];
	if (options.against) sides.push({ ref: options.against, dir: "against" });
	// Both sides are read before either runs, so an edit made during a long run
	// changes neither.
	for (const side of sides) {
		side.label = describe(side.ref);
		side.out = path.join(root, side.dir);
		if (fs.existsSync(side.out))
			throw new RunError(`${side.out} already has results`, EXIT.usage);
		fs.mkdirSync(side.out);
		// The container's user is another uid on the host.
		fs.chmodSync(side.out, 0o777);
		side.source = path.join(root, `${side.dir}.tar`);
		const tree = treeOf(side.ref, root);
		output("git", ["archive", `--output=${side.source}`, tree]);
	}
	fs.rmSync(path.join(root, "index"), { force: true });
	const image = await ensureImage(
		path.join(root, "image.log"),
		options.timeoutMin * 60,
	);
	let exit = EXIT.ok;
	for (const side of sides) {
		console.log(`\nrunning ${side.label}`);
		const code = await runSide(options, { image, ...side });
		fs.rmSync(side.source);
		if (code === EXIT.usage) return EXIT.usage;
		Object.assign(side, readSide(side.out, options.repeat));
		if (code !== 0) side.problems.push(`the container exited ${code}`);
		printSide(side.label, side, side.out, options.repeat);
		printTimings(side.out, options.repeat);
		if (code === EXIT.timeout || code === EXIT.interrupted) return code;
		const verdict = exitCodeOf(side);
		if (exit === EXIT.ok || verdict === EXIT.red) exit = verdict;
	}
	if (sides.length === 2) {
		const differences = compare(sides[0], sides[1]);
		console.log(`\n=== ${sides[0].label} against ${sides[1].label} ===`);
		for (const row of differences)
			console.log(
				`  ${row.kind ? `${row.kind.toUpperCase()}  ` : ""}${row.key}\n      ${row.a}  against  ${row.b}`,
			);
		console.log(`${differences.length} rows differ`);
	}
	return exit;
}

function clean() {
	if (!removeContainer()) throw new RunError(`${NAME} could not be removed`);
	const refused = [
		["volume", "rm", NAME],
		...ownImages().map((image) => ["rmi", image]),
	].map((args) => run(engine, args).stderr.trim());
	const volumes = output(engine, ["volume", "ls", "--format", "{{.Name}}"]);
	// Never forced: a container somebody else started may use the image.
	if (volumes.split("\n").includes(NAME) || ownImages().length > 0)
		throw new RunError(refused.filter(Boolean).join("\n"));
	console.log("removed this tool's container, volume and images");
	return EXIT.ok;
}

async function main(argv) {
	const options = parseOptions(argv);
	if (options.command === "help") {
		console.log(HELP);
		return EXIT.ok;
	}
	if (!engine) throw new RunError("neither podman nor docker is installed");
	if (options.command === "clean") return clean();
	if (options.command === "stop") {
		if (!removeContainer()) throw new RunError(`${NAME} could not be removed`);
		return EXIT.ok;
	}
	return runNightly(options);
}

if (isMainModule(import.meta.url))
	main(process.argv.slice(2)).then(
		(code) => {
			process.exitCode = code;
		},
		(error) => {
			console.error(
				error instanceof UsageError || error instanceof RunError
					? error.message
					: error,
			);
			// A system error's code is a string, which `process.exitCode` refuses.
			const code = error instanceof RunError ? error.code : EXIT.notRun;
			process.exitCode = error instanceof UsageError ? EXIT.usage : code;
		},
	);
