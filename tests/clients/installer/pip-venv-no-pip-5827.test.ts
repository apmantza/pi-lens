// flake-shape: real-process-spawn — the regression must run the real installer against executable fake python/pipx boundaries, like pip-pep668.test.ts.
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { moduleImportSpecifier } from "../../support/module-import-specifier.js";

const execFileAsync = promisify(execFile);
const scratchDirs: string[] = [];

function scratchDir(): string {
	// Outside the session root (#4530), like pip-pep668.test.ts: the child
	// runs in this checkout, and the fake interpreters are global tools here.
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-pip-venv-5827-"));
	scratchDirs.push(dir);
	return dir;
}

function writeExecutable(file: string, source: string): void {
	fs.writeFileSync(file, source, { mode: 0o750 });
}

/**
 * A python3 the way Debian/Ubuntu ships it without python3-venv:
 * `python3 -m venv` exits 0 but the venv it creates has NO pip, and
 * `python3 -m pip` fails with "No module named pip".
 */
function writeEnsurepiplessPython3(binDir: string, name = "python3"): void {
	writeExecutable(
		path.join(binDir, name),
		`#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "Python 3.14.4"
  exit 0
fi
if [ "$1" = "-m" ] && [ "$2" = "venv" ]; then
  /bin/mkdir -p "$3/bin"
  exit 0
fi
if [ "$1" = "-m" ] && [ "$2" = "pip" ]; then
  echo "No module named pip" >&2
  exit 1
fi
exit 1
`,
	);
}

/** The reported host's pipx: present, but fails like one without ensurepip. */
function writeFailingPipx(binDir: string): void {
	writeExecutable(
		path.join(binDir, "pipx"),
		`#!/bin/sh
echo "No module named ensurepip" >&2
exit 1
`,
	);
}

interface InstallerResult {
	installed: boolean;
	resolved: string | undefined;
	reason: string | undefined;
	statuses: Array<{
		id: string;
		installed: boolean;
		reason?: string;
	}>;
	summary: Array<{
		kind: string;
		count: number;
		latestReasons: Array<{ subject: string; reason: string }>;
	}>;
}

async function runInstaller(
	home: string,
	binDir: string,
	preseed?: (root: string) => void,
): Promise<InstallerResult & { log: string }> {
	if (preseed) preseed(home);
	const program = `import(${JSON.stringify(moduleImportSpecifier(path.resolve("clients/installer/index.js")))}).then(async m => {
  const installed = await m.installTool("ruff");
  const resolved = await m.getToolPath("ruff");
  const statuses = await m.getAllToolStatuses(["ruff"]);
  const summary = (await import(${JSON.stringify(moduleImportSpecifier(path.resolve("clients/degradation-ledger.js")))})).getDegradationSummary();
  const { flushSessionStartLog } = await import(${JSON.stringify(moduleImportSpecifier(path.resolve("clients/sessionstart-logger.js")))});
  await flushSessionStartLog();
  console.log(JSON.stringify({ installed, resolved, reason: m.getInstallFailureReason("ruff"), statuses, summary }));
}).catch(error => { console.error(error); process.exitCode = 1; });`;
	const { stdout } = await execFileAsync(process.execPath, ["-e", program], {
		cwd: process.cwd(),
		env: {
			...process.env,
			// PI_LENS_TEST_MODE=0 (with VITEST inherited) keeps logSessionStart
			// writing, so the install log is assertable in the child.
			PI_LENS_TEST_MODE: "0",
			PI_LENS_HOME: home,
			HOME: home,
			PATH: binDir,
			PI_LENS_DISABLE_TOOL_INSTALL: "0",
		},
	});
	const result: InstallerResult = JSON.parse(stdout.trim());
	let log = "";
	try {
		log = fs.readFileSync(path.join(home, "sessionstart.log"), "utf8");
	} catch {
		// no log written: the assertions that need it fail on their own
	}
	return { ...result, log };
}

afterEach(() => {
	for (const dir of scratchDirs.splice(0))
		fs.rmSync(dir, { recursive: true, force: true });
});

describe("pip venv rung on a host whose python3 has no pip (#5827)", () => {
	it("reports and removes a venv created without pip", async () => {
		const root = scratchDir();
		const bin = path.join(root, "bin");
		fs.mkdirSync(bin, { recursive: true });
		writeEnsurepiplessPython3(bin);
		writeFailingPipx(bin);

		const result = await runInstaller(root, bin);

		expect(result.installed).toBe(false);
		expect(result.resolved).toBeUndefined();
		// The actionable reason the issue asks for, in the aggregate failure.
		expect(result.reason).toContain("the venv has no pip");
		expect(result.reason).toContain("python3-venv");
		// The pip-less venv is removed so the next run does not reuse it.
		expect(fs.existsSync(path.join(root, "pip-envs", "ruff"))).toBe(false);
		const row = result.summary.find(
			(entry) => entry.kind === "pip-venv-unusable",
		);
		expect(row?.count).toBeGreaterThan(0);
		expect(row?.latestReasons?.[0]?.subject).toBe("ruff:venv:broken");
		expect(row?.latestReasons?.[0]?.reason).toContain("python3-venv");
		// /lens-tools' source of truth carries the reason for the listing.
		const status = result.statuses.find((entry) => entry.id === "ruff");
		expect(status?.installed).toBe(false);
		expect(status?.reason).toContain("python3-venv");
		// The install log says why, not only that it failed.
		expect(result.log).toContain("python3-venv");
	});

	it("does not reuse a pre-existing pip-less venv", async () => {
		const root = scratchDir();
		const bin = path.join(root, "bin");
		fs.mkdirSync(bin, { recursive: true });
		writeEnsurepiplessPython3(bin);
		writeFailingPipx(bin);

		const result = await runInstaller(root, bin, (home) => {
			const venvBin = path.join(home, "pip-envs", "ruff", "bin");
			fs.mkdirSync(venvBin, { recursive: true });
			// A venv from a previous run: an interpreter, no pip.
			writeExecutable(path.join(venvBin, "python"), "#!/bin/sh\nexit 1\n");
		});

		expect(result.installed).toBe(false);
		expect(result.reason).toContain("python3-venv");
		expect(fs.existsSync(path.join(root, "pip-envs", "ruff"))).toBe(false);
	});

	it("rejects a venv whose pip script cannot run", async () => {
		const root = scratchDir();
		const bin = path.join(root, "bin");
		fs.mkdirSync(bin, { recursive: true });
		writeEnsurepiplessPython3(bin);
		writeFailingPipx(bin);

		const result = await runInstaller(root, bin, (home) => {
			const venvBin = path.join(home, "pip-envs", "ruff", "bin");
			fs.mkdirSync(venvBin, { recursive: true });
			// The pip script exists but the pip module is gone: the file check
			// passes and only the --version probe can see it.
			writeExecutable(
				path.join(venvBin, "pip"),
				'#!/bin/sh\necho "No module named pip" >&2\nexit 1\n',
			);
		});

		expect(result.installed).toBe(false);
		expect(result.reason).toContain("No module named pip");
		expect(result.reason).toContain("python3-venv");
		expect(fs.existsSync(path.join(root, "pip-envs", "ruff"))).toBe(false);
		const row = result.summary.find(
			(entry) => entry.kind === "pip-venv-unusable",
		);
		expect(row?.latestReasons?.[0]?.reason).toContain("No module named pip");
	});

	it("carries the venv creation error when the venv module is missing", async () => {
		const root = scratchDir();
		const bin = path.join(root, "bin");
		fs.mkdirSync(bin, { recursive: true });
		// The Debian variant where even `python3 -m venv` fails.
		writeExecutable(
			path.join(bin, "python3"),
			`#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "Python 3.14.4"
  exit 0
fi
echo "No module named venv" >&2
exit 1
`,
		);
		writeFailingPipx(bin);

		const result = await runInstaller(root, bin);

		expect(result.installed).toBe(false);
		expect(result.reason).toContain("No module named venv");
		expect(result.reason).toContain("python3-venv");
		const row = result.summary.find(
			(entry) => entry.kind === "pip-venv-unusable",
		);
		expect(row?.latestReasons?.[0]?.reason).toContain("No module named venv");
	});

	// Recurrence (#5827 review r1 F2): the real Debian ensurepip stderr is long
	// and multi-line. The hint used to be the tail of a string bounded to 200
	// chars, so the bound cut "python3-venv" out of the ledger, the log and
	// /lens-tools while the short-stderr tests above stayed green.
	it("keeps the python3-venv hint ahead of the bound on the real Debian ensurepip stderr", async () => {
		const root = scratchDir();
		const bin = path.join(root, "bin");
		fs.mkdirSync(bin, { recursive: true });
		writeExecutable(
			path.join(bin, "python3"),
			`#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "Python 3.14.4"
  exit 0
fi
echo 'The virtual environment was not created successfully because ensurepip is not' >&2
echo 'available.  On Debian/Ubuntu systems, you need to install the python3-venv' >&2
echo 'package using the following command.' >&2
echo >&2
echo '    apt install python3.14-venv' >&2
echo >&2
echo 'You may need to use sudo with that command.  After installing the python3-venv' >&2
echo 'package, recreate your virtual environment.' >&2
echo >&2
echo 'Failed to import ensurepip: No module named ensurepip' >&2
exit 1
`,
		);
		writeFailingPipx(bin);

		const result = await runInstaller(root, bin);

		expect(result.installed).toBe(false);
		const status = result.statuses.find((entry) => entry.id === "ruff");
		// What /lens-tools renders is a 200-char slice of the reason.
		expect(status?.reason?.slice(0, 200)).toContain("python3-venv");
		// The venv error leads the aggregate, ahead of the candidate errors
		// (recurrence: [...candidateErrors, ...venvErrors] reorders the hint
		// out of every bounded view).
		expect(status?.reason?.indexOf("python3-venv")).toBeLessThan(
			status?.reason?.indexOf("pip3 install --user") ?? -1,
		);
		// The venv rung's own reason stays bounded at 200 chars (recurrence: the
		// cap widened, and a Debian stderr floods the install log).
		const logged = /auto-install pip ruff: (pip venv unusable[^\n]*)/.exec(
			result.log,
		);
		expect(logged?.[1]).toContain("python3-venv");
		expect(logged?.[1]?.length).toBeLessThanOrEqual(200);
	});

	// Recurrence (#5827 review r1 F1): any non-zero verdict of the pip probe,
	// a timeout, spawn error or signal included, removed the venv (then one
	// shared by every pip tool), and blamed python3-venv on a healthy host.
	async function expectProbeKeepsVenv(pipScript: string): Promise<void> {
		const root = scratchDir();
		const bin = path.join(root, "bin");
		fs.mkdirSync(bin, { recursive: true });
		writeEnsurepiplessPython3(bin);
		writeFailingPipx(bin);

		const result = await runInstaller(root, bin, (home) => {
			const venvBin = path.join(home, "pip-envs", "ruff", "bin");
			fs.mkdirSync(venvBin, { recursive: true });
			writeExecutable(path.join(venvBin, "sqlfluff"), "#!/bin/sh\nexit 0\n");
			writeExecutable(path.join(venvBin, "pip"), pipScript);
		});

		expect(result.installed).toBe(false);
		// What the venv already held survives a probe that never answered.
		expect(
			fs.existsSync(path.join(root, "pip-envs", "ruff", "bin", "sqlfluff")),
		).toBe(true);
		// A probe that never answered says nothing about python3-venv.
		expect(result.reason).not.toContain("python3-venv");
		expect(result.reason).toContain("did not complete");
		const row = result.summary.find(
			(entry) => entry.kind === "pip-venv-unusable",
		);
		expect(row?.latestReasons?.[0]?.reason).toContain("did not complete");
		expect(row?.latestReasons?.[0]?.reason).not.toContain("python3-venv");
	}

	// The probe never answers: killed by a signal, no exit status. (The
	// production 120 s timeout lands in the same SpawnResult.failure branch; a
	// real timeout would make this test two minutes long.)
	it("keeps the shared venv when the pip probe is killed instead of exiting", async () => {
		await expectProbeKeepsVenv("#!/bin/sh\nkill -9 $$\n");
	});

	// A spawn failure (a shebang interpreter that does not exist) is no exit
	// status either: it must read as unanswered, not as a clean non-zero exit.
	it("keeps the shared venv when the pip probe cannot be spawned", async () => {
		await expectProbeKeepsVenv("#!/nonexistent/interpreter\n");
	});

	// Recurrence (#5827 review r1 F1, the create-failure removal): a
	// `python -m venv` that is killed leaves a half-built venv that is not
	// evidence about ensurepip either, and must not be removed.
	it("keeps the shared venv when venv creation is killed instead of exiting", async () => {
		const root = scratchDir();
		const bin = path.join(root, "bin");
		fs.mkdirSync(bin, { recursive: true });
		writeExecutable(
			path.join(bin, "python3"),
			`#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "Python 3.14.4"
  exit 0
fi
kill -9 $$
`,
		);
		writeFailingPipx(bin);

		const result = await runInstaller(root, bin, (home) => {
			const venvBin = path.join(home, "pip-envs", "ruff", "bin");
			fs.mkdirSync(venvBin, { recursive: true });
			writeExecutable(path.join(venvBin, "sqlfluff"), "#!/bin/sh\nexit 0\n");
		});

		expect(result.installed).toBe(false);
		expect(
			fs.existsSync(path.join(root, "pip-envs", "ruff", "bin", "sqlfluff")),
		).toBe(true);
		expect(result.reason).not.toContain("python3-venv");
	});

	// Recurrence (#5865 r5, CodeRabbit C1+C2): an incomplete check followed by
	// a broken one on the next interpreter armed the once-key per tool, so the
	// broken verdict (the one that removes the venv and names python3-venv)
	// left no ledger row, and the aggregate led with the incomplete reason,
	// which pushed the hint past /lens-tools' 200-char cut.
	it("records both verdicts and leads with the broken reason when an incomplete check precedes a broken one", async () => {
		const root = scratchDir();
		const bin = path.join(root, "bin");
		fs.mkdirSync(bin, { recursive: true });
		// First interpreter: its `-m venv` is killed (incomplete, venv kept).
		writeExecutable(
			path.join(bin, "python3"),
			`#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "Python 3.14.4"
  exit 0
fi
kill -9 $$
`,
		);
		// Second interpreter: Debian without python3-venv (broken, venv removed).
		writeEnsurepiplessPython3(bin, "python");
		writeFailingPipx(bin);

		const result = await runInstaller(root, bin);

		expect(result.installed).toBe(false);
		expect(fs.existsSync(path.join(root, "pip-envs", "ruff"))).toBe(false);
		const row = result.summary.find(
			(entry) => entry.kind === "pip-venv-unusable",
		);
		expect(row?.count).toBe(2);
		expect(row?.latestReasons?.map((reason) => reason.subject).sort()).toEqual([
			"ruff:venv:broken",
			"ruff:venv:incomplete",
		]);
		const status = result.statuses.find((entry) => entry.id === "ruff");
		expect(status?.reason?.slice(0, 200)).toContain("python3-venv");
		expect(status?.reason?.indexOf("python3-venv")).toBeLessThan(
			status?.reason?.indexOf("did not complete") ?? -1,
		);
	});
});
