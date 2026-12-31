// lane: windows-vitest — #6431: the registry read and the PATH merge run only on
// win32, and Linux can only simulate the resolver and path rules they use.
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	isRegistryRead,
	makeFakeChild,
	registryReadChild,
} from "../../support/fake-child.js";
import { setPlatform } from "../../support/platform-stub.js";
import { removeTempDirSync, setupTestEnvironment } from "../test-utils.js";

// #6431: launchLSP read the registry PATH with a synchronous start, which froze
// the host's event loop for the whole PowerShell process creation.
describe("Windows registry PATH read (#6431)", () => {
	const host = process.platform;
	const originalPath = process.env.PATH;
	const nodeDir = path.dirname(process.execPath);
	let dir: string;
	let registryDir: string;
	let systemDir: string;
	let server: string;

	beforeEach(() => {
		dir = setupTestEnvironment("pi-lens-registry-path-").tmpDir;
		server = path.join(dir, "server.exe");
		// Outside the launch root, as System32 is: the seam refuses a program
		// found inside a root that is not admitted for project code, and the
		// trust scope drops folders inside it.
		// A second leading slash: the same folder on the host, and fully
		// qualified (UNC) to the win32 rule the registry entries must pass.
		const host32 = setupTestEnvironment("pi-lens-system32-").tmpDir;
		systemDir = host === "win32" ? host32 : `/${host32}`;
		registryDir = [systemDir, "from-registry"].join("/");
		fs.mkdirSync(registryDir);
		fs.writeFileSync(server, "", { mode: 0o755 });
		fs.writeFileSync(path.join(systemDir, "powershell.exe"), "", {
			mode: 0o755,
		});
		process.env.PATH = systemDir;
		setPlatform("win32");
	});

	afterEach(() => {
		setPlatform(host);
		process.env.PATH = originalPath;
		vi.doUnmock("node:child_process");
		vi.doUnmock("node:fs");
		vi.resetModules();
		removeTempDirSync(dir);
		removeTempDirSync(systemDir);
	});

	async function load(answer = registryDir) {
		vi.resetModules();
		// Off Windows the win32 resolver joins with backslashes, so the planted
		// powershell.exe is answered at the filesystem boundary.
		vi.doMock("node:fs", async (importOriginal) => {
			const actual = await importOriginal<typeof import("node:fs")>();
			const statSync = (file: fs.PathLike, ...rest: []) =>
				actual.statSync(
					String(file).endsWith("\\powershell.exe")
						? path.join(systemDir, "powershell.exe")
						: file,
					...rest,
				);
			return { ...actual, default: { ...actual, statSync }, statSync };
		});
		const reads: ReturnType<typeof registryReadChild>[] = [];
		const spawn = vi.fn((_command: string, args?: string[]) => {
			if (!isRegistryRead(args)) {
				return Object.assign(makeFakeChild(4321), {
					exitCode: null,
					stdin: new EventEmitter(),
				});
			}
			const child = registryReadChild(answer);
			reads.push(child);
			return child;
		});
		const spawnSync = vi.fn((_command: string, _args?: string[]) => ({
			status: 0,
			stdout: "",
			stderr: "",
		}));
		vi.doMock("node:child_process", async (importOriginal) => ({
			...(await importOriginal<typeof import("node:child_process")>()),
			spawn,
			spawnSync,
		}));
		// The session repository is trusted: off Windows a backslashed path reads
		// as relative to the checkout, which the trust scope would drop.
		const { setProjectTrustState } =
			await import("../../../clients/project-trust.js");
		setProjectTrustState("trusted");
		const { launchLSP } = await import("../../../clients/lsp/launch.js");
		const launch = () =>
			launchLSP(server, [], { cwd: dir, startupFailureWindowMs: 1 });
		return { launch, spawn, spawnSync, reads };
	}

	it("starts one read through the async spawn for concurrent launches", async () => {
		const { launch, spawnSync, reads } = await load();

		await Promise.all([launch(), launch()]);

		expect(
			spawnSync.mock.calls.filter(([, args]) => isRegistryRead(args)),
		).toHaveLength(0);
		expect(reads).toHaveLength(1);
		// powershell must not wait on an open stdin.
		expect(reads[0].stdin.end).toHaveBeenCalledWith("");
	});

	// An aborted tool call must not leave "" memoized for the whole process.
	it("still starts the read when the first launch runs under an aborted signal", async () => {
		const { launch, reads } = await load();
		const { spawnAbortScope } = await import("../../../clients/safe-spawn.js");

		await spawnAbortScope.run(AbortSignal.abort(), launch);
		await launch();

		expect(reads).toHaveLength(1);
	});

	// Recurrence (#6168 review): a Windows parent spells the variable `Path`.
	// A launch that reads `.PATH` drops the inherited folders, and one that
	// spreads a second key leaves the runtime to pick a winner.
	it("keeps a Windows parent's folders under one variable", async () => {
		delete process.env.PATH;
		process.env.Path = systemDir;
		try {
			const { launch, spawn } = await load("");
			await launch();
			const call = spawn.mock.calls
				.filter(([command]) => command === server)
				.at(-1);
			const { env } = (
				call as unknown as [string, string[], { env: NodeJS.ProcessEnv }]
			)[2];
			const keys = Object.keys(env).filter((key) => /^path$/i.test(key));
			expect(keys).toEqual(["PATH"]);
			expect(env.PATH?.split(";")[0]).toBe(systemDir);
		} finally {
			if (host !== "win32") delete process.env.Path;
		}
	});

	/** The search path the server child gets for a registry answer. */
	async function childPath(answer: string): Promise<string[]> {
		const { launch, spawn } = await load(answer);
		// An admitted root keeps relative entries, so only the read drops them.
		const { withLspProjectCodePermission } =
			await import("../../../clients/lsp/launch.js");
		await withLspProjectCodePermission(true, launch);
		const call = spawn.mock.calls
			.filter(([command]) => command === server)
			.at(-1);
		const { env } = (
			call as unknown as [string, string[], { env: NodeJS.ProcessEnv }]
		)[2];
		// The simulated platform is win32, so the value is Windows-delimited.
		return String(env.Path ?? env.PATH).split(";");
	}

	// #6431 follow-on: the merged PATH was computed and then dropped. Registry
	// folders go after pi-lens's candidates, so an older global copy there never
	// shadows a managed tool.
	it("appends registry-only folders after the process PATH and candidates", async () => {
		const without = await childPath("");
		const quoted = [systemDir, "quoted"].join("/");
		const answer = [
			systemDir.toUpperCase(),
			`"${systemDir}"`,
			`${systemDir}\\`,
			registryDir,
			`"${registryDir}\\"`,
			"%SystemRoot%\\system32",
			`"${quoted}"`,
		].join(";");

		const entries = await childPath(answer);

		expect(without.slice(0, 2)).toEqual([systemDir, nodeDir]);
		expect(entries).toEqual([...without, registryDir, quoted]);
	});
});
