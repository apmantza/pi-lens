// flake-shape: real-process-spawn — premise probe runs python and the real Pyrefly binary to measure Windows NTFS tunnelling; no in-process double exists
// flake-shape: raw-timer-wait — the premise probe must wait 0, 5 and 20 real seconds for NTFS tunnelling, which no fake clock produces
// Throwaway Windows premise probe for #6660. Not part of the fix; removed
// before the PR commit.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { initLSPConfig } from "../../../clients/lsp/config.js";
import { getLSPService } from "../../../clients/lsp/index.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../clients/project-trust.js";
import {
	cleanupTestEnvironmentsDrained,
	setupTestEnvironment,
} from "../test-utils.js";

const workspace = setupTestEnvironment("pi-lens-6660-probe-").tmpDir;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function diagnose(
	paths: string[],
	cwd: string,
): Promise<{ text: string; details: Record<string, unknown> }> {
	const { createLspDiagnosticsTool } =
		await import("../../../tools/lsp-diagnostics.js");
	const result = (await createLspDiagnosticsTool().execute(
		"probe-6660",
		{
			paths,
			serverScope: "primary",
			waitMs: 4000,
			concurrency: 1,
			severity: "all",
		},
		undefined,
		null,
		{ cwd },
	)) as {
		content: Array<{ text?: string }>;
		details?: Record<string, unknown>;
	};
	return {
		text: String(result.content[0]?.text),
		details: result.details ?? {},
	};
}

function pythonCommand(): { cmd: string; prefix: string[] } {
	for (const [cmd, prefix] of [
		["python", []],
		["py", ["-3"]],
		["python3", []],
	] as const) {
		const r = spawnSync(cmd, [...prefix, "-c", "print(1)"], {
			encoding: "utf8",
		});
		if (r.status === 0) return { cmd, prefix: [...prefix] };
	}
	throw new Error("no python found");
}

describe("premise #6660 on Windows", () => {
	it("a: delete and recreate keeps NTFS birth time and ino?", async () => {
		const dir = path.join(workspace, "birth-probe");
		fs.mkdirSync(dir, { recursive: true });
		const lines: string[] = [];
		for (const delayMs of [0, 5000, 20000]) {
			const file = path.join(dir, `tunnel-${delayMs}.txt`);
			fs.writeFileSync(file, "before\n");
			const before = fs.statSync(file);
			fs.unlinkSync(file);
			if (delayMs > 0) await sleep(delayMs);
			fs.writeFileSync(file, "after\n");
			const after = fs.statSync(file);
			lines.push(
				`PROBE_A delay=${delayMs} before.birth=${before.birthtimeMs} before.ino=${before.ino} after.birth=${after.birthtimeMs} after.ino=${after.ino} sameBirth=${before.birthtimeMs === after.birthtimeMs} sameIno=${before.ino === after.ino}`,
			);
		}
		console.log(`PROBE_A_PLATFORM=${process.platform}\n${lines.join("\n")}`);
		expect(lines).toHaveLength(3);
	}, 120_000);

	it("b: real Pyrefly keeps the missing import after delete and recreate", async () => {
		if (process.platform !== "win32") {
			console.log("PROBE_B_SKIP non-win32");
			expect(process.platform).not.toBe("win32");
			return;
		}
		const binDir = path.join(workspace, "bin");
		fs.mkdirSync(binDir, { recursive: true });
		const pyreflyExe = path.join(binDir, "pyrefly.exe");
		const py = pythonCommand();
		const install = spawnSync(
			py.cmd,
			[
				...py.prefix,
				"-c",
				[
					"import json,urllib.request,zipfile,io,sys",
					"d=json.load(urllib.request.urlopen('https://pypi.org/pypi/pyrefly/1.3.2/json'))",
					"u=next(x for x in d['urls'] if 'win_amd64' in x['filename'])",
					"b=urllib.request.urlopen(u['url']).read()",
					"z=zipfile.ZipFile(io.BytesIO(b))",
					"n=next(n for n in z.namelist() if n.endswith('/pyrefly.exe'))",
					`open(${JSON.stringify(pyreflyExe)},'wb').write(z.read(n))`,
					"print('installed', n)",
				].join("; "),
			],
			{ encoding: "utf8", timeout: 120_000 },
		);
		console.log(
			`PROBE_B_INSTALL status=${install.status} out=${install.stdout?.trim()} err=${install.stderr?.trim()}`,
		);
		expect(fs.existsSync(pyreflyExe)).toBe(true);
		const pythonExe = spawnSync(
			py.cmd,
			[...py.prefix, "-c", "import sys;print(sys.executable)"],
			{ encoding: "utf8" },
		).stdout.trim();

		const proj = path.join(workspace, "pyproj");
		const src = path.join(proj, "lib", "fixturepkg");
		const tools = path.join(proj, "tools");
		fs.mkdirSync(src, { recursive: true });
		fs.mkdirSync(tools, { recursive: true });
		fs.mkdirSync(path.join(proj, ".pi-lens"), { recursive: true });
		const wire = path.join(workspace, "pyrefly-wire.log");
		fs.writeFileSync(wire, "");
		const wrapper = path.join(proj, "tee-lsp.mjs");
		fs.writeFileSync(
			wrapper,
			[
				'import { spawn } from "node:child_process";',
				'import fs from "node:fs";',
				`const LOG = ${JSON.stringify(wire)};`,
				"const [exe, ...args] = process.argv.slice(2);",
				'const child = spawn(exe, args, { stdio: ["pipe", "pipe", "pipe"] });',
				'process.stdin.on("data", (d) => { fs.appendFileSync(LOG, "C>" + d.toString()); child.stdin.write(d); });',
				'process.stdin.on("end", () => child.stdin.end());',
				'child.stdout.on("data", (d) => { fs.appendFileSync(LOG, "S>" + d.toString()); process.stdout.write(d); });',
				'child.stderr.on("data", (d) => { fs.appendFileSync(LOG, "E>" + d.toString()); process.stderr.write(d); });',
				'child.on("exit", (c) => process.exit(c ?? 0));',
				"",
			].join("\n"),
		);
		fs.writeFileSync(
			path.join(proj, "pyproject.toml"),
			[
				"[project]",
				'name="x"',
				'version="0.0.0"',
				"[tool.pyrefly]",
				'search-path=["lib"]',
				`python-interpreter-path=${JSON.stringify(pythonExe)}`,
				"",
			].join("\n"),
		);
		fs.writeFileSync(path.join(src, "__init__.py"), "");
		const module = path.join(src, "new_module.py");
		const importer = path.join(tools, "probe.py");
		const bad = path.join(tools, "bad.py");
		fs.writeFileSync(
			module,
			"def describe_source() -> str:\n    return 'one'\n",
		);
		fs.writeFileSync(
			importer,
			"from fixturepkg.new_module import describe_source\n\nvalue: str = describe_source()\n",
		);
		fs.writeFileSync(bad, "from fixturepkg.never_exists import nothing\n");
		fs.writeFileSync(
			path.join(proj, ".pi-lens", "lsp.json"),
			JSON.stringify({
				servers: {
					pyrefly: {
						name: "Pyrefly",
						extensions: [".py", ".pyi"],
						command: process.execPath,
						args: [wrapper, pyreflyExe, "lsp"],
						rootMarkers: ["pyproject.toml"],
					},
				},
				disabledServers: ["python", "python-jedi"],
			}),
		);
		setProjectTrustState("trusted");
		await sleep(1000);
		await initLSPConfig(proj);
		const service = getLSPService();
		try {
			const initial = await diagnose([module, importer, bad], proj);
			const warm = await diagnose([module, importer, bad], proj);
			const moduleBefore = fs.statSync(module);
			console.log(
				`PROBE_B_INITIAL hasMissing=${initial.text.includes("Cannot find module")} warmMissing=${warm.text.includes("fixturepkg.new_module")} badMissing=${warm.text.includes("never_exists")} birth=${moduleBefore.birthtimeMs} ino=${moduleBefore.ino}`,
			);
			fs.unlinkSync(module);
			const gone = await diagnose([importer, bad], proj);
			console.log(
				`PROBE_B_DELETED hasMissing=${gone.text.includes("fixturepkg.new_module") || gone.text.includes("new_module")} text=${gone.text.slice(0, 500)}`,
			);
			await sleep(500);
			fs.writeFileSync(
				module,
				"def describe_source() -> str:\n    return 'two'\n",
			);
			const moduleAfter = fs.statSync(module);
			const recreated = await diagnose([importer, bad], proj);
			await sleep(1500);
			const later = await diagnose([importer, bad], proj);
			const opened = await diagnose([module, importer, bad], proj);
			console.log(
				[
					`PROBE_B_RECREATED sameBirth=${moduleBefore.birthtimeMs === moduleAfter.birthtimeMs} beforeBirth=${moduleBefore.birthtimeMs} afterBirth=${moduleAfter.birthtimeMs} beforeIno=${moduleBefore.ino} afterIno=${moduleAfter.ino}`,
					`PROBE_B_RECREATED_IMMEDIATE containsNewModule=${recreated.text.includes("new_module") || recreated.text.includes("fixturepkg.new_module")} text=${recreated.text.slice(0, 500)}`,
					`PROBE_B_RECREATED_LATER containsNewModule=${later.text.includes("new_module") || later.text.includes("fixturepkg.new_module")} text=${later.text.slice(0, 500)}`,
					`PROBE_B_REOPENED containsNewModule=${opened.text.includes("new_module") || opened.text.includes("fixturepkg.new_module")} text=${opened.text.slice(0, 500)}`,
				].join("\n"),
			);
			const wireText = fs.readFileSync(wire, "utf8");
			const events = wireText
				.split("workspace/didChangeWatchedFiles")
				.slice(1)
				.map((part) => part.slice(0, 300))
				.filter((part) => part.includes('"changes"'));
			console.log(`PROBE_B_WIRE ${events.join(" | ")}`);
		} finally {
			await service.shutdown();
			resetProjectTrust();
		}
	}, 240_000);
});

afterAll(async () => {
	await cleanupTestEnvironmentsDrained("pi-lens-6660-probe-");
});
