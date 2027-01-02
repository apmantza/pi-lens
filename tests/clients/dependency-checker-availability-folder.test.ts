// flake-shape: in-process-mock — the installer is the tool-download boundary; the "installs on" cells need a download that succeeds without a network, and ensureTool is where that happens (#5410)
/**
 * An availability answer for one folder never decides for another (Refs
 * #5410). Recurrence: since #6849 madge runs from an installed binary or not
 * at all, and the three callers asked `ensureAvailable()` without a folder, so
 * a madge installed only in the session folder answered "yes" for a scan of
 * its parent, which then found none and reported "not analyzed".
 *
 * Knip and vulture are the same shape on the same seam and share the fakes.
 *
 * Its own file: no existing one drives session start, the turn-end lane and
 * the mode=full fetch over one two-folder layout. Only the process boundary
 * (spawn) and the download (`ensureTool`) are faked.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withResidentBootstrap } from "../support/bootstrap-access.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import {
	cleanupTestEnvironmentsDrained,
	pinFixtureHome,
	setupTestEnvironment,
} from "./test-utils.js";

const install = vi.hoisted(() => ({ dir: "", done: new Set<string>() }));
/** How a bare `madge` on PATH answers: not there, unless a case says so. */
const hung = vi.hoisted(() => new Set<string>());
const pathMadge = vi.hoisted(() => ({ timesOut: false }));
const spawned = vi.hoisted(() => [] as Array<{ cmd: string; args: string[] }>);

async function answerSpawn(cmd: string, args: string[] = []) {
	spawned.push({ cmd, args });
	if (hung.has(cmd)) {
		return {
			status: null,
			stdout: "",
			stderr: "",
			failure: "timeout",
			error: new Error("timed out"),
			spawnFailure: { kind: "timeout" },
		};
	}
	if ((cmd === "madge" || cmd === "knip") && pathMadge.timesOut) {
		return {
			status: null,
			stdout: "",
			stderr: "",
			failure: "timeout",
			error: new Error("timed out"),
			spawnFailure: { kind: "timeout" },
		};
	}
	// A bare name, and every other tool, is not on this host.
	if (
		!path.isAbsolute(cmd) ||
		!/^(madge|knip|vulture)/.test(path.basename(cmd)) ||
		!fs.existsSync(cmd)
	) {
		return {
			status: null,
			stdout: "",
			stderr: "",
			error: Object.assign(new Error("not found"), { code: "ENOENT" }),
			spawnFailure: { kind: "tool-not-found" },
		};
	}
	return {
		status: 0,
		error: undefined,
		stdout: args[0] === "--version" ? "8.0.0" : '[["a.ts","b.ts"]]',
		stderr: "",
	};
}

vi.mock("../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/safe-spawn.js")>()),
	safeSpawnAsync: vi.fn((cmd: string, args?: string[]) =>
		answerSpawn(cmd, args),
	),
	probeToolAsync: vi.fn((cmd: string, args?: string[]) =>
		answerSpawn(cmd, args),
	),
}));

vi.mock("../../clients/installer/index.js", async (importOriginal) => {
	const nodeFs = await import("node:fs");
	const nodePath = await import("node:path");
	return {
		...(await importOriginal<
			typeof import("../../clients/installer/index.js")
		>()),
		ensureTool: vi.fn(
			async (toolId: string, options?: { allowInstall?: boolean }) => {
				if (toolId !== "madge") return undefined;
				const bin = nodePath.join(install.dir, "madge");
				// The real one applies the kill switch itself.
				const allowed =
					options?.allowInstall !== false &&
					process.env.PI_LENS_DISABLE_TOOL_INSTALL !== "1";
				if (allowed) {
					nodeFs.mkdirSync(install.dir, { recursive: true });
					nodeFs.writeFileSync(bin, "", { mode: 0o755 });
					install.done.add(bin);
				}
				return install.done.has(bin) ? bin : undefined;
			},
		),
	};
});

import { CacheManager } from "../../clients/cache-manager.js";
import { DependencyChecker } from "../../clients/dependency-checker.js";
import { PythonDeadCodeClient } from "../../clients/dead-code-client.js";
import { KnipClient } from "../../clients/knip-client.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import { fetchFreshProjectDiagnostics } from "../../clients/project-diagnostics/fresh-fetch.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { handleSessionStart } from "../../clients/runtime-session.js";
import { checkTurnEndCircularImports } from "../../clients/turn-end/lanes/madge.js";

let parent: string;
let session: string;

beforeEach(async () => {
	pinFixtureHome("madge-availability-folder");
	await installLspServiceDouble();
	setProjectTrustState("trusted");
	spawned.length = 0;
	pathMadge.timesOut = false;
	hung.clear();
	const env = setupTestEnvironment("pi-lens-madge-folder-", {
		rootMarker: false,
	});
	parent = path.join(env.tmpDir, "project");
	session = path.join(parent, "tools-dir");
	install.dir = path.join(env.tmpDir, "managed");
	install.done.clear();
	const bin = path.join(session, "node_modules", ".bin");
	fs.mkdirSync(bin, { recursive: true });
	fs.mkdirSync(path.join(parent, ".git"));
	fs.writeFileSync(path.join(parent, "package.json"), '{"name":"p"}');
	fs.writeFileSync(path.join(parent, "a.ts"), 'import "./b";\n');
	fs.writeFileSync(path.join(parent, "b.ts"), 'import "./a";\n');
	for (const name of ["madge", "madge.cmd"]) {
		fs.writeFileSync(path.join(bin, name), "", { mode: 0o755 });
	}
	vi.stubEnv("PILENS_DATA_DIR", path.join(env.tmpDir, "data"));
	vi.stubEnv("PI_LENS_STARTUP_MODE", "full");
	vi.spyOn(process, "cwd").mockReturnValue(session);
});

afterEach(async () => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	resetProjectTrust();
	await cleanupTestEnvironmentsDrained("pi-lens-madge-folder-");
});

/** The madge scans that ran, by what they were pointed at. */
const scans = () =>
	spawned
		.filter((call) => call.args.includes("--circular"))
		.map((call) => call.args.at(-1));

async function sessionStart(depChecker: DependencyChecker): Promise<string[]> {
	const lines: string[] = [];
	const unavailable = {
		isAvailable: () => false,
		ensureAvailable: async () => false,
	};
	let reported = (): void => {};
	const report = new Promise<void>((resolve) => {
		reported = resolve;
	});
	await handleSessionStart(
		withResidentBootstrap({
			ctxCwd: session,
			getFlag: () => false,
			notify: () => {},
			dbg: (line: string) => {
				lines.push(line);
				if (/^session_start madge: /.test(line)) reported();
			},
			log: () => {},
			runtime: new RuntimeCoordinator(),
			cacheManager: new CacheManager(false),
			todoScanner: { scanDirectory: () => ({ items: [] }) },
			astGrepClient: { ...unavailable, scanExports: async () => new Map() },
			biomeClient: unavailable,
			ruffClient: unavailable,
			knipClient: {
				...unavailable,
				analyze: async () => ({ success: false, summary: "off" }),
			},
			jscpdClient: unavailable,
			depChecker,
			testRunnerClient: { detectRunner: () => null },
			goClient: { isGoAvailableAsync: async () => false },
			rustClient: { isAvailableAsync: async () => false },
			govulncheckClient: unavailable,
			gitleaksClient: unavailable,
			opengrepClient: unavailable,
			trivyClient: unavailable,
			deadCodeClients: [],
			ensureTool: async () => null,
			cleanStaleTsBuildInfo: () => [],
			resetDispatchBaselines: () => {},
			resetLSPService: () => {},
		}) as never,
	);
	await report;
	return lines.filter((line) => line.startsWith("session_start madge: "));
}

async function turnEnd(
	depChecker: DependencyChecker,
	cwd = parent,
): Promise<void> {
	await checkTurnEndCircularImports(
		{
			cwd,
			dbg: () => {},
			storedLateOnly: false,
			signal: undefined,
			admission: { refusal: async () => null },
			cacheManager: { getFilesForMadge: () => ["a.ts"] },
		} as never,
		depChecker,
		undefined,
		() => true,
	);
}

async function modeFull(depChecker: DependencyChecker) {
	const off = { ensureAvailable: async () => false };
	const result = await fetchFreshProjectDiagnostics(
		new CacheManager(false),
		parent,
		{
			knipClient: {
				analyze: async () => ({ success: false, summary: "off" }),
			},
			jscpdClient: off,
			depChecker,
			gitleaksClient: off,
			govulncheckClient: off,
			opengrepClient: off,
			trivyClient: off,
			deadCodeClients: [],
		} as never,
	);
	return {
		analyzed: (result.authoritativeCoverage ?? []).some(
			(entry) => entry.runnerId === "madge",
		),
		cold: result.coldReasons?.madge,
	};
}

describe.each([
	["installs on", "0"],
	["installs off", "1"],
])("madge installed only in the session folder, %s", (_name, disabled) => {
	const installs = disabled === "0";

	beforeEach(() => {
		vi.stubEnv("PI_LENS_DISABLE_TOOL_INSTALL", disabled);
	});

	it("session start scans the parent with a madge it has, or says none", async () => {
		const lines = await sessionStart(new DependencyChecker());

		expect(scans()).toEqual(installs ? [parent] : []);
		expect(lines.join("\n")).toContain(
			installs ? "1 circular dependency chain(s)" : "not available",
		);
	});

	it("the turn-end lane scans with a madge it has, or not at all", async () => {
		const checker = new DependencyChecker();

		await turnEnd(checker);

		expect(scans()).toEqual(installs ? [path.join(parent, "a.ts")] : []);
		expect(checker.isInCircular(path.join(parent, "a.ts"))).toBe(installs);
	});

	it("mode=full analyses the parent, or says madge is unavailable", async () => {
		const result = await modeFull(new DependencyChecker());

		expect(result).toEqual(
			installs
				? { analyzed: true, cold: undefined }
				: { analyzed: false, cold: "madge binary unavailable" },
		);
	});
});

// The cells above ask once. A session folder's "yes" must not be remembered
// for the parent either.
it("does not answer for the parent with the session folder's yes", async () => {
	vi.stubEnv("PI_LENS_DISABLE_TOOL_INSTALL", "1");
	const checker = new DependencyChecker();

	expect(await checker.ensureAvailable(session)).toBe(true);
	expect(await checker.ensureAvailable(parent)).toBe(false);
	expect(checker.getAvailabilityVerdict(parent).outcome).toBe("missing");
	expect(checker.getAvailabilityVerdict(session).outcome).toBe("success");
});

// The other direction: the scan folder has madge and the host's folder has none.
it("the turn-end lane asks for the folder it scans, not the host's", async () => {
	vi.stubEnv("PI_LENS_DISABLE_TOOL_INSTALL", "1");
	vi.spyOn(process, "cwd").mockReturnValue(parent);
	for (const name of ["a.ts", "b.ts"]) {
		fs.copyFileSync(path.join(parent, name), path.join(session, name));
	}

	await turnEnd(new DependencyChecker(), session);

	expect(scans()).toEqual([path.join(session, "a.ts")]);
});

it("mode=full words its reason from the scan folder's probe", async () => {
	vi.stubEnv("PI_LENS_DISABLE_TOOL_INSTALL", "1");
	pathMadge.timesOut = true;

	const result = await modeFull(new DependencyChecker());

	expect(result.cold).toContain("retry cooldown");
});

// Sibling: knip asked for the host's folder, then spawned a bare `knip`.
it("knip does not answer for the parent with the session folder's yes", async () => {
	vi.stubEnv("PI_LENS_DISABLE_TOOL_INSTALL", "1");
	vi.spyOn(process, "cwd").mockReturnValue(session);
	const bin = path.join(session, "node_modules", ".bin", "knip");
	fs.mkdirSync(path.dirname(bin), { recursive: true });
	fs.writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 });

	const result = await new KnipClient().analyze(parent);

	expect(result.summary).toContain("npm install -D knip");
	// `--version` is the resolver's PATH probe; anything else is an analysis.
	const runs = spawned.filter(
		(call) =>
			path.basename(call.cmd) === "knip" && !call.args.includes("--version"),
	);
	expect(runs).toEqual([]);
});

it("knip words its reason from the scanned folder's probe", async () => {
	vi.stubEnv("PI_LENS_DISABLE_TOOL_INSTALL", "1");
	vi.spyOn(process, "cwd").mockReturnValue(session);
	pathMadge.timesOut = true;

	const result = await new KnipClient().analyze(parent);

	expect(result.failureKind).toBe("unavailable-transient");
});

// Recurrence: one folder's vulture answer was used for another.
describe("vulture is asked per scanned root", () => {
	/** A Python project under the layout, with its own venv vulture or not. */
	function pyRoot(name: string, withVulture: boolean) {
		const root = path.join(parent, name);
		fs.mkdirSync(root, { recursive: true });
		fs.writeFileSync(path.join(root, "pyproject.toml"), "[project]\n");
		fs.writeFileSync(path.join(root, "a.py"), "x = 1\n");
		const bin =
			process.platform === "win32"
				? path.join(root, ".venv", "Scripts", "vulture.exe")
				: path.join(root, ".venv", "bin", "vulture");
		if (withVulture) {
			fs.mkdirSync(path.dirname(bin), { recursive: true });
			fs.writeFileSync(bin, "", { mode: 0o755 });
		}
		return { root, bin };
	}
	const ran = (bin: string) => spawned.filter((call) => call.cmd === bin);

	it("does not answer one root with another's venv copy", async () => {
		const a = pyRoot("a", true);
		const b = pyRoot("b", false);
		const client = new PythonDeadCodeClient();

		await client.analyze(a.root);
		spawned.length = 0;
		const result = await client.analyze(b.root);

		expect(result.summary).toContain("vulture not installed");
		expect(ran(a.bin)).toEqual([]);
	});

	it("finds a root's own copy after a root that has none", async () => {
		const a = pyRoot("a", true);
		const b = pyRoot("b", false);
		const client = new PythonDeadCodeClient();

		await client.analyze(b.root);
		const result = await client.analyze(a.root);

		expect(result.analyzed).toBe(true);
		expect(ran(a.bin)).toHaveLength(2);
	});

	it("does not pause one root for another's timed-out probe", async () => {
		const a = pyRoot("a", true);
		const b = pyRoot("b", true);
		hung.add(a.bin);
		const client = new PythonDeadCodeClient();

		await client.analyze(a.root);
		const result = await client.analyze(b.root);

		expect(result.analyzed).toBe(true);
		expect(ran(b.bin)).toHaveLength(2);
	});

	it("shares one probe between two scans of a root, not between roots", async () => {
		const a = pyRoot("a", true);
		const b = pyRoot("b", true);
		const client = new PythonDeadCodeClient();

		await Promise.all([a, a, b].map((project) => client.analyze(project.root)));

		const probes = (bin: string) =>
			ran(bin).filter((call) => call.args.includes("--version"));
		expect(probes(a.bin)).toHaveLength(1);
		expect(probes(b.bin)).toHaveLength(1);
	});

	it("forgets the oldest of more than 32 roots and probes it again", async () => {
		const first = pyRoot("first", true);
		const client = new PythonDeadCodeClient();
		await client.ensureAvailable(first.root);

		for (let i = 0; i < 32; i++) {
			await client.ensureAvailable(pyRoot("r" + i, false).root);
		}
		await client.ensureAvailable(first.root);

		expect(ran(first.bin)).toHaveLength(2);
	});
});
