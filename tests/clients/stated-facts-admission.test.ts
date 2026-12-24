/**
 * Six starts state `runsProjectCode: false`, so they run in a project pi has
 * not trusted.
 *
 * Recurrence it prevents: one of those statements is dropped, the spawn seam
 * refuses the start, and a scan or a tool lookup stops in every untrusted
 * project with no test failing.
 *
 * Only the process boundary is faked: the callers, the spawn seam and the
 * trust answer are real.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registryReadChild } from "../support/fake-child.js";
import { setPlatform } from "../support/platform-stub.js";
import { setupTestEnvironment } from "./test-utils.js";

const host = process.platform;
let env: ReturnType<typeof setupTestEnvironment>;
let root: string;

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-stated-facts-", { rootMarker: false });
	root = path.join(env.tmpDir, "app");
	fs.mkdirSync(path.join(root, ".git"), { recursive: true });
	vi.stubEnv("PI_LENS_DISABLE_TOOL_INSTALL", "1");
});

afterEach(() => {
	setPlatform(host);
	vi.doUnmock("node:child_process");
	vi.doUnmock("node:fs");
	vi.resetModules();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	env.cleanup();
});

/** Fresh modules in an untrusted project, with every child answered. */
async function untrusted(): Promise<() => string[]> {
	const spawn = vi.fn((_command: string, _args?: string[]) =>
		registryReadChild("9.9.9"),
	);
	vi.doMock("node:child_process", async (importOriginal) => ({
		...(await importOriginal<typeof import("node:child_process")>()),
		spawn,
		spawnSync: vi.fn(() => ({ status: 0, stdout: "", stderr: "" })),
	}));
	const { setProjectTrustState } =
		await import("../../clients/project-trust.js");
	setProjectTrustState("untrusted");
	return () =>
		spawn.mock.calls.map(([command, args]) =>
			[command, ...(args ?? [])].join(" "),
		);
}

const STARTS: ReadonlyArray<
	readonly [string, RegExp, () => Promise<() => string[]>]
> = [
	[
		"the gitleaks scan",
		/gitleaks detect /,
		async () => {
			vi.resetModules();
			const started = await untrusted();
			const { GitleaksClient } =
				await import("../../clients/gitleaks-client.js");
			const client = new GitleaksClient();
			vi.spyOn(client, "ensureAvailable").mockResolvedValue(true);
			await client.scan(root, { requireSignal: false });
			return started;
		},
	],
	[
		"the opengrep scan",
		/opengrep scan /,
		async () => {
			vi.resetModules();
			const started = await untrusted();
			const { OpengrepClient } =
				await import("../../clients/opengrep-client.js");
			const client = new OpengrepClient();
			vi.spyOn(client, "ensureAvailable").mockResolvedValue(true);
			await client.scan(root);
			return started;
		},
	],
	[
		"the global bin folder query",
		/npm config get prefix$/,
		async () => {
			vi.resetModules();
			const started = await untrusted();
			const { allAvailableGlobalBinDirs } =
				await import("../../clients/package-manager.js");
			await allAvailableGlobalBinDirs(undefined, root);
			return started;
		},
	],
	[
		"the Python user base query",
		/ -m site --user-base$/,
		async () => {
			vi.resetModules();
			// No tool on PATH, so the lookup goes on to Python's user folder.
			vi.stubEnv("PATH", path.join(env.tmpDir, "empty"));
			const started = await untrusted();
			const { getToolPath } = await import("../../clients/installer/index.js");
			await getToolPath("sqlfluff");
			return started;
		},
	],
	[
		"the check of an installed binary",
		/installed-tool --version$/,
		async () => {
			vi.resetModules();
			const started = await untrusted();
			const { verifyToolBinary } =
				await import("../../clients/installer/index.js");
			const binary = path.join(env.tmpDir, "installed-tool");
			fs.writeFileSync(binary, "", { mode: 0o755 });
			await verifyToolBinary(binary);
			return started;
		},
	],
	[
		"the Windows search path read",
		/powershell\.exe .*GetEnvironmentVariable/,
		async () => {
			// Outside the project, as System32 is. The second leading slash is
			// fully qualified to the win32 rule and the same folder on the host.
			const own = setupTestEnvironment("pi-lens-system32-").tmpDir;
			const system = "/" + own;
			const shell = path.join(system, "powershell.exe");
			const server = path.join(env.tmpDir, "server.exe");
			for (const file of [shell, server])
				fs.writeFileSync(file, "", { mode: 0o755 });
			vi.stubEnv("PATH", system);
			// A session in HOME owns no files. Off Windows the win32 form of a
			// path reads as relative, which would put it inside this checkout.
			vi.spyOn(process, "cwd").mockReturnValue(os.homedir());
			// launch.ts reads the platform when it loads.
			setPlatform("win32");
			vi.resetModules();
			// Off Windows the win32 resolver joins with backslashes.
			vi.doMock("node:fs", async (importOriginal) => {
				const actual = await importOriginal<typeof import("node:fs")>();
				const statSync = (file: fs.PathLike, ...rest: []) =>
					actual.statSync(
						String(file).endsWith("\\powershell.exe") ? shell : file,
						...rest,
					);
				return { ...actual, default: { ...actual, statSync }, statSync };
			});
			const started = await untrusted();
			const { launchLSP } = await import("../../clients/lsp/launch.js");
			// The server itself may be refused; the read comes before it.
			await launchLSP(server, [], {
				cwd: env.tmpDir,
				startupFailureWindowMs: 1,
			}).catch(() => {});
			return started;
		},
	],
];

// Windows would answer these names itself, ahead of the faked boundary.
describe.skipIf(host === "win32")("in a project pi has not trusted", () => {
	it.each(STARTS)("%s still starts", async (_name, argv, run) => {
		const started = await run();
		expect(started()).toEqual(
			expect.arrayContaining([expect.stringMatching(argv)]),
		);
	});
});
