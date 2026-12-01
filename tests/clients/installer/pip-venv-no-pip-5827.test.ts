// flake-shape: real-process-spawn — the regression must run the real installer against executable fake python/pipx boundaries, like pip-pep668.test.ts.
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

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
function writeEnsurepiplessPython3(binDir: string): void {
	writeExecutable(
		path.join(binDir, "python3"),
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
	const program = `import(${JSON.stringify(path.resolve("clients/installer/index.js"))}).then(async m => {
  const installed = await m.installTool("ruff");
  const resolved = await m.getToolPath("ruff");
  const statuses = await m.getAllToolStatuses(["ruff"]);
  const summary = (await import(${JSON.stringify(path.resolve("clients/degradation-ledger.js"))})).getDegradationSummary();
  const { flushSessionStartLog } = await import(${JSON.stringify(path.resolve("clients/sessionstart-logger.js"))});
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
		expect(fs.existsSync(path.join(root, "pip-tools"))).toBe(false);
		const row = result.summary.find(
			(entry) => entry.kind === "pip-venv-unusable",
		);
		expect(row?.count).toBeGreaterThan(0);
		expect(row?.latestReasons?.[0]?.subject).toBe("ruff:venv");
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
			const venvBin = path.join(home, "pip-tools", "bin");
			fs.mkdirSync(venvBin, { recursive: true });
			// A venv from a previous run: an interpreter, no pip.
			writeExecutable(path.join(venvBin, "python"), "#!/bin/sh\nexit 1\n");
		});

		expect(result.installed).toBe(false);
		expect(result.reason).toContain("python3-venv");
		expect(fs.existsSync(path.join(root, "pip-tools"))).toBe(false);
	});

	it("rejects a venv whose pip script cannot run", async () => {
		const root = scratchDir();
		const bin = path.join(root, "bin");
		fs.mkdirSync(bin, { recursive: true });
		writeEnsurepiplessPython3(bin);
		writeFailingPipx(bin);

		const result = await runInstaller(root, bin, (home) => {
			const venvBin = path.join(home, "pip-tools", "bin");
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
		expect(fs.existsSync(path.join(root, "pip-tools"))).toBe(false);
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
});
