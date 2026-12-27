/**
 * #6051: `effective_config` reported `selected` for a server whose binary was
 * absent, while `lsp_diagnostics` (#6057) named the missing binary. Recurrence
 * guarded: the view read only the selection gates, so an agent that asked
 * "why does my F# check have no verdict" got a green light from the one tool
 * built to answer it. The view now overlays the launch record #6057 keeps
 * (`getLspLaunchNotFound`), so the two surfaces read one fact.
 *
 * Every case drives the PRODUCTION launchers (`FSharpServer.spawn`,
 * `LeanServer.spawn`) with the binary genuinely absent (no installer, a PATH
 * of one empty directory), then asks the real `effectiveConfig` and the real
 * pi tool. No record is seeded by hand.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	effectiveConfig,
	type EffectiveConfigView,
	type EffectiveFileView,
	type EffectiveServerDecision,
	isEffectiveFileViewError,
} from "../../clients/effective-config.js";
import { resetLSPConfigStateForTests } from "../../clients/lsp/config.js";
import {
	dotnetToolCandidates,
	resetDirectLspCommandAvailability,
} from "../../clients/lsp/server-launch.js";
import { FSharpServer, LeanServer } from "../../clients/lsp/server.js";
import { homeRelativePath } from "../../clients/path-utils.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import { createEffectiveConfigTool } from "../../tools/effective-config.js";
import { useConfigPath } from "../support/global-config.js";
import { removeTempDirSync } from "./test-utils.js";

// The launcher caches `PI_LENS_BIN_DIR` from `PI_LENS_HOME` at module load and
// appends it to every LSP child's PATH when it exists. Pin it to an empty
// per-file home before the graph loads, so a binary a sibling file left in the
// worker's managed bin dir cannot answer these absent-binary cases.
const effcfgHome = await vi.hoisted(async () => {
	const nodeFs = await import("node:fs");
	const nodeOs = await import("node:os");
	const nodePath = await import("node:path");
	const home = nodeFs.mkdtempSync(
		nodePath.join(nodeOs.tmpdir(), "pi-lens-effcfg6051-home-"),
	);
	const { getTmpRootRegistry, registerTmpRoot } =
		await import("../support/tmp-root-registry.js");
	registerTmpRoot(getTmpRootRegistry(), home, "registered");
	const previous = process.env.PI_LENS_HOME;
	process.env.PI_LENS_HOME = nodePath.join(home, ".pi-lens");
	return { home, previous };
});

const setConfigPath = useConfigPath();

const tempRoots: string[] = [];
const savedPath = process.env.PATH;
let savedKillSwitch: string | undefined;

beforeAll(() => {
	// The cases state an absent binary: no `dotnet tool install` may run on a
	// host that has a .NET SDK (the #6057 CI red).
	savedKillSwitch = process.env.PI_LENS_DISABLE_LSP_INSTALL;
	process.env.PI_LENS_DISABLE_LSP_INSTALL = "1";
});

afterAll(() => {
	if (savedKillSwitch === undefined)
		delete process.env.PI_LENS_DISABLE_LSP_INSTALL;
	else process.env.PI_LENS_DISABLE_LSP_INSTALL = savedKillSwitch;
	removeTempDirSync(effcfgHome.home);
	if (effcfgHome.previous === undefined) delete process.env.PI_LENS_HOME;
	else process.env.PI_LENS_HOME = effcfgHome.previous;
});

afterEach(() => {
	process.env.PATH = savedPath;
	resetProjectTrust();
	resetDirectLspCommandAvailability();
	while (tempRoots.length > 0) {
		const root = tempRoots.pop();
		if (root) removeTempDirSync(root);
	}
});

interface Fixture {
	readonly home: string;
	readonly project: string;
	readonly fsFile: string;
}

function fixture(config?: unknown): Fixture {
	const home = fs.realpathSync.native(
		fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-effcfg-6051-")),
	);
	tempRoots.push(home);
	const project = path.join(home, "proj");
	fs.mkdirSync(project, { recursive: true });
	fs.writeFileSync(path.join(project, "App.fsproj"), "<Project />\n");
	const fsFile = path.join(project, "Program.fs");
	fs.writeFileSync(fsFile, "let x = 1\n");
	fs.writeFileSync(path.join(project, "Main.lean"), "def x := 1\n");
	if (config !== undefined)
		fs.writeFileSync(
			path.join(project, ".pi-lens.json"),
			JSON.stringify(config),
		);
	// No server binary can be on PATH: the one directory is empty.
	const bin = path.join(home, "empty-bin");
	fs.mkdirSync(bin);
	process.env.PATH = bin;
	setConfigPath(path.join(home, ".pi-lens", "config.json"));
	resetLSPConfigStateForTests();
	return { home, project, fsFile };
}

async function viewOf(
	fx: Fixture,
	file: string,
): Promise<{ view: EffectiveConfigView; file: EffectiveFileView }> {
	const view = await effectiveConfig({
		cwd: fx.project,
		file,
		homeDir: os.homedir(),
		redact: true,
	});
	const resolved = view.file;
	if (resolved === undefined || isEffectiveFileViewError(resolved))
		throw new Error("the query was rejected: fix the fixture");
	return { view, file: resolved };
}

/** The one place a real launch is attempted: the binary is absent, so it fails. */
async function launchAbsent(
	which: typeof FSharpServer | typeof LeanServer,
	root: string,
): Promise<void> {
	expect(await which.spawn(root)).toBeUndefined();
}

function server(file: EffectiveFileView, id: string): EffectiveServerDecision {
	const entry = file.servers.find((candidate) => candidate.id === id);
	if (entry === undefined) throw new Error(`no server ${id} in the view`);
	return entry;
}

describe("#6051 effective_config names a server whose launch found no binary", () => {
	it("reports a language server with every candidate absent as tool-not-found, with the paths tried", async () => {
		const fx = fixture();
		const before = server((await viewOf(fx, fx.fsFile)).file, "fsharp");
		// Nothing has been launched, so nothing is known to be absent.
		expect(before).toMatchObject({ selected: true, reason: "selected" });
		expect(before).not.toHaveProperty("tried");

		await launchAbsent(FSharpServer, fx.project);

		const after = server((await viewOf(fx, fx.fsFile)).file, "fsharp");
		expect(after.selected).toBe(false);
		expect(after.reason).toBe("tool-not-found");
		// The paths the launcher tried (the record `lsp_diagnostics` names),
		// redacted like every path in this view.
		expect(after.tried).toEqual(
			dotnetToolCandidates("fsautocomplete").map((tried) =>
				homeRelativePath(tried, os.homedir()),
			),
		);
		// Redaction by construction: no tried path carries the home directory.
		expect(
			after.tried?.filter((tried) => tried.includes(os.homedir())),
		).toEqual([]);
		expect(after.tried).toContain("~/.dotnet/tools/fsautocomplete");
	}, 30_000);

	it("reports an interactive server's command the same way, and only for its own file", async () => {
		const fx = fixture();
		await launchAbsent(LeanServer, fx.project);

		const lean = server(
			(await viewOf(fx, path.join(fx.project, "Main.lean"))).file,
			"lean",
		);
		expect(lean).toMatchObject({
			selected: false,
			reason: "tool-not-found",
			tried: ["lake"],
		});

		// A file the server does not match keeps the gate's own answer.
		const fsView = (await viewOf(fx, fx.fsFile)).file;
		expect(server(fsView, "lean").reason).toBe("extension-mismatch");
		expect(server(fsView, "fsharp")).toMatchObject({
			selected: true,
			reason: "selected",
		});
	}, 30_000);

	it("stays selected again once the record is cleared at the session re-arm", async () => {
		const fx = fixture();
		await launchAbsent(FSharpServer, fx.project);
		expect(server((await viewOf(fx, fx.fsFile)).file, "fsharp").reason).toBe(
			"tool-not-found",
		);

		resetDirectLspCommandAvailability();

		expect(server((await viewOf(fx, fx.fsFile)).file, "fsharp")).toMatchObject({
			selected: true,
			reason: "selected",
		});
	}, 30_000);

	// Recurrence guarded: a denial is the fact the asker can act on, so a stale
	// launch record must not replace it with the missing-binary reason.
	it("keeps disabled-by-config for a denied server that has a launch record", async () => {
		const fx = fixture({ lsp: { disabledServers: ["fsharp"] } });
		await launchAbsent(FSharpServer, fx.project);

		const denied = server((await viewOf(fx, fx.fsFile)).file, "fsharp");

		expect(denied.reason).toBe("disabled-by-config");
		expect(denied.selected).toBe(false);
		expect(denied).not.toHaveProperty("tried");
	}, 30_000);

	// Recurrence guarded (#6066 review F4): the launch record is keyed by server
	// id and written only by the catalog launcher. A trusted project whose
	// `serverOverrides.fsharp.command` replaces that launcher runs the override,
	// which never touches the record, so a catalog launch that failed elsewhere
	// (another root, or before the override was configured) must not turn the
	// override's row into tool-not-found with the catalog's paths.
	it("does not apply the catalog's launch record to a command-overridden server", async () => {
		const fx = fixture({
			lsp: { serverOverrides: { fsharp: { command: ["my-fsac", "--stdio"] } } },
		});
		setProjectTrustState("trusted");
		// The catalog launcher failed (another root with no override).
		await launchAbsent(FSharpServer, fx.project);

		const overridden = server((await viewOf(fx, fx.fsFile)).file, "fsharp");

		expect(overridden).toMatchObject({ selected: true, reason: "selected" });
		expect(overridden).not.toHaveProperty("tried");
	}, 30_000);

	// The override's presence is not the identity: an untrusted project's
	// repo-tier `command` is refused (#5147), so the catalog launcher is what
	// runs and its record is the right answer. Only the gate's entry being the
	// catalog object says which launcher the record belongs to.
	it("keeps the catalog's record when the project's command override is refused", async () => {
		const fx = fixture({
			lsp: { serverOverrides: { fsharp: { command: ["my-fsac", "--stdio"] } } },
		});
		setProjectTrustState("untrusted");
		await launchAbsent(FSharpServer, fx.project);

		const refused = server((await viewOf(fx, fx.fsFile)).file, "fsharp");

		expect(refused).toMatchObject({
			selected: false,
			reason: "tool-not-found",
		});
		expect(refused.tried?.length).toBeGreaterThan(0);
	}, 30_000);

	it("counts the server in the tool summary and renders the paths", async () => {
		const fx = fixture();
		await launchAbsent(FSharpServer, fx.project);

		const tool = createEffectiveConfigTool(() => fx.project);
		const result = (await tool.execute(
			"probe-6051",
			{ path: fx.fsFile },
			undefined,
			null,
			{ cwd: fx.project },
		)) as {
			content: Array<{ text: string }>;
			details: { summary: string };
		};

		expect(result.details.summary).toContain("1 tool-not-found");
		const rendered = JSON.parse(
			result.content[0]?.text.split("\n\n").slice(1).join("\n\n") ?? "{}",
		) as { file: { servers: EffectiveServerDecision[] } };
		const entry = rendered.file.servers.find((s) => s.id === "fsharp");
		expect(entry?.reason).toBe("tool-not-found");
		expect(entry?.tried?.length).toBeGreaterThan(0);
	}, 30_000);
});
