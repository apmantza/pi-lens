// flake-shape: real-process-spawn — the subjects are a launcher and a bash script; only real processes show which container the launcher removes and what the script records.
/**
 * What the local nightly leaves behind (#6498): a launcher removes only the
 * container it started, and the volume records a fixture as installed only when
 * its first run passed. The container engine is a stub; no container starts.
 */
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const NAME = "pi-lens-local-nightly";

// lane: ubuntu-24.04 Unit tests; the stubs are POSIX shell and the run is Linux only.
describe.skipIf(process.platform !== "linux")("local nightly processes", () => {
	let root = "";
	let stubs = "";
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pi-lens-nightly-"));
		stubs = join(root, "stubs");
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	function executable(file: string, body: string) {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	}
	const read = (file: string) =>
		existsSync(join(root, file)) ? readFileSync(join(root, file), "utf8") : "";

	/** Launch against an engine whose `run` does what `onRun` says. */
	function launch(onRun: string, { rm = ":", nodeArgs = [] as string[] } = {}) {
		executable(
			join(stubs, "podman"),
			`case $1 in
--version) exit 0 ;;
images | build) exit 0 ;;
inspect) for last; do :; done; [ -f "${root}/c.$last" ] && echo running; exit 0 ;;
rm) ${rm}; for last; do :; done; echo "$last" >>"${root}/removed"; rm -f "${root}/c.$last"; exit 0 ;;
run)
  for a; do case $a in --cidfile=*) cidfile=\${a#--cidfile=} ;; esac; done
  ${onRun} ;;
esac`,
		);
		const result = spawnSync(
			process.execPath,
			[
				...nodeArgs,
				join(ROOT, "scripts/local-nightly.mjs"),
				"go",
				"--ref=HEAD",
				`--out=${join(root, "out")}`,
			],
			{
				encoding: "utf8",
				timeout: 15_000,
				killSignal: "SIGKILL",
				env: {
					PATH: [stubs, process.env.PATH].join(delimiter),
					HOME: root,
				},
			},
		);
		return {
			status: result.status,
			signal: result.signal,
			stderr: result.stderr,
			removed: read("removed").split("\n").filter(Boolean),
		};
	}

	// Recurrence: #6501 review F3. Two overlapping runs destroyed each other:
	// the one that lost the name removed the winner's container by that name.
	it("refuses, and removes nothing, when another run holds the name", () => {
		const result = launch(`: >"${root}/c.${NAME}"
  echo "name already in use" >&2
  exit 125`);
		expect(result.removed).toEqual([]);
		expect(result.status, result.stderr).toBe(64);
		expect(result.stderr).toContain("another run holds the container");
	});

	it("removes the container it started, by its id", () => {
		const result = launch(`echo 0123abc >"$cidfile"
  : >"${root}/c.0123abc"
  : >"${root}/c.${NAME}"
  exit 0`);
		expect(result.removed, result.stderr).toEqual(["0123abc"]);
	});

	// Recurrence: #6501 review. An engine that hung on `rm` blocked the cleanup
	// for good, so neither the bound nor a Ctrl-C ended the run.
	it("ends when the engine hangs while the container is removed", () => {
		// The real bound is 30 s; a call without one still hangs here.
		const quick = `import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const real = cp.spawnSync;
cp.spawnSync = (file, args, options) =>
	real(file, args, options?.timeout ? { ...options, timeout: 500 } : options);
syncBuiltinESMExports();`;
		const result = launch(
			`echo 0123abc >"$cidfile"
  : >"${root}/c.0123abc"
  kill -TERM $PPID
  exec sleep 60`,
			{
				rm: "exec sleep 60",
				nodeArgs: [
					"--import",
					`data:text/javascript,${encodeURIComponent(quick)}`,
				],
			},
		);
		expect(result.signal, result.stderr).toBeNull();
		// 3 is "did not run"; 1 would read as a red row.
		expect(result.status, result.stderr).toBe(3);
		expect(result.stderr).toContain("could not remove the container");
	});

	// Recurrence: #6501 review. A CPU set that does not start at 0 made taskset
	// fail, and no layer ran.
	it("pins to CPUs the container is allowed to use", () => {
		const last = /^Cpus_allowed_list:.*?(\d+)$/m.exec(
			readFileSync("/proc/self/status", "utf8"),
		)?.[1] as string;
		executable(join(stubs, "taskset"), `echo "$2" >"${root}/cpus"`);
		const result = spawnSync(
			"/usr/bin/taskset",
			[
				"--cpu-list",
				last,
				"bash",
				join(ROOT, "scripts/local-nightly/run.sh"),
				"5",
				"1",
				"1",
				"lsp",
			],
			{
				encoding: "utf8",
				env: { PATH: [stubs, "/usr/bin", "/bin"].join(delimiter) },
			},
		);
		expect(result.status, result.stderr).toBe(0);
		expect(read("cpus").trim()).toBe(last);
	});

	// Recurrence: #6501 review. A failed append threw inside the child's
	// `emit`, so the client under test lost that data.
	it("passes a child's output on when the recorder cannot write", () => {
		const script = join(root, "emit.mjs");
		mkdirSync(root, { recursive: true });
		writeFileSync(
			script,
			`import { spawn } from "node:child_process";
let seen = "";
const child = spawn("sh", ["-c", "echo one >&2; echo two >&2"]);
child.stderr.on("data", (chunk) => (seen += chunk));
child.on("close", () => process.stdout.write(seen));`,
		);
		const result = spawnSync(
			process.execPath,
			["--import", join(ROOT, "scripts/local-nightly/server-text.mjs"), script],
			{
				cwd: ROOT,
				encoding: "utf8",
				env: { PATH: "/usr/bin:/bin", PI_LENS_SERVER_TEXT: root },
			},
		);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toBe("one\ntwo\n");
	});

	/** `run.sh` with its absolute paths moved under this test's own directory. */
	function nightlyScript() {
		const script = join(root, "run.sh");
		writeFileSync(
			script,
			readFileSync(join(ROOT, "scripts/local-nightly/run.sh"), "utf8").replace(
				/(?<![\w.}])\/(opt|work|out|cache)\b/g,
				`${root}/$1`,
			),
			{ mode: 0o755 },
		);
		const here = join(root, "opt/local-nightly");
		executable(join(here, "provision-lsp-servers.sh"), "exit 0");
		mkdirSync(join(root, "out"), { recursive: true });
		// `tar -x -C <src>`: the archive is stdin; only the lock file is needed.
		executable(
			join(stubs, "tar"),
			'cat >/dev/null; echo {} >"$3/package-lock.json"',
		);
		executable(join(stubs, "npm"), "[ $1 != ci ] || mkdir node_modules");
		return script;
	}
	const runNightlyScript = (script: string, refresh = "") =>
		spawnSync("bash", [script, "--inner", "1", "lsp"], {
			encoding: "utf8",
			cwd: root,
			input: "",
			env: {
				PATH: [stubs, "/usr/bin", "/bin"].join(delimiter),
				HOME: join(root, "h"),
				PI_LENS_HOME: join(root, "lens"),
				REFRESH_PROGRAM: refresh,
			},
		});

	// Recurrence: #6501 review, unproven note. A fixture whose first install
	// failed was marked installed, so no later run gave it an unscored first use.
	it("marks a fixture installed only when every row of its first run passed", () => {
		const script = nightlyScript();
		const fixtures = ["passes", "known", "half", "skipped", "silent", "nodiag"];
		const row = (lang: string, state: string) => ({ lang, state });
		const rows = [
			row("passes", "pass"),
			row("known", "known-defect"),
			row("half", "pass"),
			row("half", "fail"),
			row("skipped", "skip"),
			// cmake's server reports no diagnostics: installed, never "passed".
			row("nodiag", "no-diagnostics"),
		];
		executable(
			join(stubs, "node"),
			`case $1 in
*plan.mjs) echo '${JSON.stringify({ layers: { lsp: fixtures }, servers: [] })}' ;;
scripts/smoke-tools.mjs) echo '${JSON.stringify({ rows })}' >>"$PI_LENS_SMOKE_ROWS"; exit 1 ;;
esac`,
		);
		const result = runNightlyScript(script);
		expect(result.status, result.stdout + result.stderr).toBe(0);
		expect(readdirSync(join(root, "cache/installed")).sort()).toEqual([
			"known",
			"nodiag",
			"passes",
		]);
	});

	// Recurrence: #6634. The volume kept Expert 0.2.6 while GitHub ran 0.2.7,
	// and only `--clean` could change it, for 21 GB of other servers.
	it("installs a refreshed program again, and refuses a pinned one", () => {
		const script = nightlyScript();
		const bin = join(root, "lens/bin");
		const installed = join(root, "cache/installed");
		mkdirSync(installed, { recursive: true });
		for (const lang of ["expert", "go"])
			writeFileSync(join(installed, lang), "");
		executable(join(bin, "expert"), "echo old");
		executable(join(bin, "gopls"), "echo old");
		symlinkSync(join(bin, "gopls"), join(bin, "pinned"));
		executable(
			join(stubs, "node"),
			`case $1 in
*plan.mjs) echo '${JSON.stringify({ layers: { lsp: ["expert"] }, servers: [], programs: { expert: ["expert"], pinned: ["expert"] } })}' ;;
scripts/smoke-tools.mjs) [ -e "${bin}/expert" ] || echo missing >>"${root}/first-use" ;;
esac`,
		);
		const refused = runNightlyScript(script, "pinned");
		expect(refused.status).toBe(70);
		expect(refused.stdout + refused.stderr).toContain(
			"pinned is not a program that pi-lens downloaded",
		);
		expect(readdirSync(bin).sort()).toEqual(["expert", "gopls", "pinned"]);

		rmSync(join(root, "work"), { recursive: true });
		const result = runNightlyScript(script, "expert");
		expect(result.status, result.stdout + result.stderr).toBe(0);
		expect(read("first-use")).toBe("missing\n");
		expect(readdirSync(bin).sort()).toEqual(["gopls", "pinned"]);
		expect(readdirSync(installed)).toEqual(["go"]);
	});

	// Recurrence: #6634 review F2. The refresh removed every planned fixture's
	// marker, and a plan without go left go's marker stale after gopls changed.
	it.each([
		["expert", ["expert", "go"], ["go", "go-other", "rust-borrow"]],
		["gopls", ["go", "expert"], ["expert", "rust-borrow"]],
	] as const)(
		"refreshes only the markers of fixtures that use %s",
		(program, planned, left) => {
			const script = nightlyScript();
			const bin = join(root, "lens/bin");
			const installed = join(root, "cache/installed");
			mkdirSync(installed, { recursive: true });
			for (const lang of ["expert", "go", "go-other", "rust-borrow"])
				writeFileSync(join(installed, lang), "");
			executable(join(bin, "expert"), "echo old");
			executable(join(bin, "gopls"), "echo old");
			executable(
				join(stubs, "node"),
				`case $1 in
*plan.mjs) echo '${JSON.stringify({
					layers: { lsp: planned },
					servers: [],
					programs: {
						expert: ["expert"],
						gopls: ["go", "go-other"],
						"rust-analyzer": ["rust", "rust-borrow"],
					},
				})}' ;;
esac`,
			);
			const result = runNightlyScript(script, program);
			expect(result.status, result.stdout + result.stderr).toBe(0);
			expect(readdirSync(installed).sort()).toEqual([...left].sort());
		},
	);

	// Recurrence: #6634 round 4 G1. The recipe writes a regular launcher, so
	// --refresh deleted it and the Java rows could not run.
	it("refuses to refresh a launcher that the install recipe owns", () => {
		const script = nightlyScript();
		const bin = join(root, "lens/bin");
		const jdk = join(root, "jdk25");
		mkdirSync(join(root, "cache/installed"), { recursive: true });
		executable(join(jdk, "bin/java"), "echo java");
		mkdirSync(bin, { recursive: true });
		const recipe = spawnSync(
			"bash",
			[
				join(ROOT, "scripts/provision-lsp-servers.sh"),
				"--step",
				"publish_java",
			],
			{
				encoding: "utf8",
				env: {
					PATH: [stubs, "/usr/bin", "/bin"].join(delimiter),
					PI_LENS_HOME: join(root, "lens"),
					JDTLS_JAVA_HOME: jdk,
				},
			},
		);
		expect(recipe.status, recipe.stderr).toBe(0);
		executable(
			join(stubs, "node"),
			`case $1 in
*plan.mjs) echo '${JSON.stringify({ layers: { lsp: ["java"] }, servers: [], programs: { jdtls: ["java"] } })}' ;;
esac`,
		);
		const result = runNightlyScript(script, "jdtls");
		expect(result.status, result.stdout + result.stderr).toBe(70);
		expect(result.stdout + result.stderr).toContain(
			"is not a program that pi-lens downloaded into the volume",
		);
		expect(existsSync(join(bin, "jdtls"))).toBe(true);
	});

	// Recurrence: #6634 round 4 G2. A stop between deleting the program and its
	// markers left warm markers for a missing program.
	it("clears refresh markers before the program and stops if a marker cannot go", () => {
		const script = nightlyScript();
		const bin = join(root, "lens/bin");
		const installed = join(root, "cache/installed");
		mkdirSync(installed, { recursive: true });
		writeFileSync(join(installed, "expert"), "");
		executable(join(bin, "expert"), "echo old");
		executable(
			join(stubs, "rm"),
			'for a; do [ "$a" = expert ] && exit 1; done\nexec /bin/rm "$@"',
		);
		executable(
			join(stubs, "node"),
			`case $1 in
*plan.mjs) echo '${JSON.stringify({ layers: { lsp: ["expert"] }, servers: [], programs: { expert: ["expert"] } })}' ;;
esac`,
		);
		const result = runNightlyScript(script, "expert");
		expect(result.status, result.stdout + result.stderr).toBe(70);
		expect(result.stdout + result.stderr).toContain("refresh markers");
		expect(existsSync(join(bin, "expert"))).toBe(true);
		expect(existsSync(join(installed, "expert"))).toBe(true);
	});

	// Recurrence: #6634 round 4 G3. --refresh=expert with no planned Expert
	// fixture deleted the program and nothing installed it again.
	it("refuses a refresh that no planned fixture uses, before removing anything", () => {
		const script = nightlyScript();
		const bin = join(root, "lens/bin");
		const installed = join(root, "cache/installed");
		mkdirSync(installed, { recursive: true });
		writeFileSync(join(installed, "expert"), "");
		executable(join(bin, "expert"), "echo old");
		executable(
			join(stubs, "node"),
			`case $1 in
*plan.mjs) echo '${JSON.stringify({
				layers: { lsp: ["go"] },
				servers: [],
				programs: { expert: ["expert"], gopls: ["go"] },
			})}' ;;
esac`,
		);
		const result = runNightlyScript(script, "expert");
		expect(result.status, result.stdout + result.stderr).toBe(70);
		expect(result.stdout + result.stderr).toContain(
			"not used by any fixture in the plan",
		);
		expect(existsSync(join(bin, "expert"))).toBe(true);
		expect(existsSync(join(installed, "expert"))).toBe(true);
	});

	// Recurrence: #6634 review F2. REFRESH_PROGRAM came from the env straight
	// into a path, so a traversal removed a file outside $PI_LENS_HOME/bin.
	it("refuses a refresh program that is not a plain file name", () => {
		const script = nightlyScript();
		const bin = join(root, "lens/bin");
		executable(join(root, "evil"), "echo outside");
		executable(join(bin, "expert"), "echo old");
		executable(
			join(stubs, "node"),
			`case $1 in
*plan.mjs) echo '${JSON.stringify({ layers: { lsp: ["expert"] }, servers: [], programs: { expert: ["expert"] } })}' ;;
esac`,
		);
		const result = runNightlyScript(script, "../../evil");
		expect(result.status).toBe(70);
		expect(result.stdout + result.stderr).toContain("refresh program");
		expect(existsSync(join(root, "evil"))).toBe(true);
	});
});
