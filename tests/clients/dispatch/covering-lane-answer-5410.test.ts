/**
 * #5410 (#6201 decision B): a covered CLI runner skips only when the primary
 * server's lane answered the file earlier in its group, in this dispatch.
 *
 * Rounds 1 to 4 of #6201 forecast instead: the gate read the server's
 * binaries, trust and spawn refusals and said "covered", and each verify
 * found the next refusal one layer up (V6-1 `dispatch.disabledRunners:
 * ["lsp"]`, V6-2 the lsp lane's own skips for an empty file and a file past
 * 5000 lines, V5-3 a server that exits after it starts). In each the CLI was
 * skipped, the lane said nothing, and the file's findings were lost: the
 * dispatcher voided the skip to "not fully checked", master ran the CLI.
 *
 * Driven through the real `dispatchForFile`, the production group
 * (`getPrimaryDispatchGroup`: `lsp` then the CLI, in one sequential group),
 * the real lsp, shellcheck and taplo runners, the real `.pi-lens.json`
 * loader and the real trust seam. Two process boundaries are doubled: the CLI
 * child (`safeSpawnAsync`, answering with the real binaries' recorded
 * output) and the language server behind the LSP service
 * (`installLspService`, whose `touchFile` answers as a server that answered,
 * never started, or crashed). A store copy of each server is planted, so the
 * forecasting gate of rounds 1 to 4 reads "covered" and these cells red on it.
 *
 * Recurrence pinned: a covering-lane gate that forecasts whether the primary
 * will answer, so a lane that then gives no answer (disabled, skipped,
 * refused, crashed) drops the CLI's findings (#6201 V6-1, V6-2, V5-3).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createDispatchContext,
	dispatchForFile,
	RunnerRegistry,
} from "../../../clients/dispatch/dispatcher.js";
import { FactStore } from "../../../clients/dispatch/fact-store.js";
import { registerDefaultRunners } from "../../../clients/dispatch/runners/index.js";
import { resetDispatchAvailabilityState } from "../../../clients/dispatch/runners/utils/runner-helpers.js";
import type {
	Diagnostic,
	DispatchResult,
} from "../../../clients/dispatch/types.js";
import type { FileKind } from "../../../clients/file-kinds.js";
import { getGlobalPiLensDir } from "../../../clients/file-utils.js";
import { getPrimaryDispatchGroup } from "../../../clients/language-policy.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../clients/project-trust.js";
import { makeLspServiceDouble } from "../../support/lsp-service-double.js";
import { installLspService } from "../../support/lsp-service-seam.js";
import * as lspConfig from "../../../clients/lsp/config.js";
import { setupTestEnvironment } from "../test-utils.js";

// The real binaries' output for the two fixture files (shellcheck 0.10 and
// taplo 0.10, recorded 2026-12-16): `echo $x` and `a = ` with no value.
const { safeSpawnAsync, lintCalls } = vi.hoisted(() => {
	const lintCalls: string[] = [];
	const safeSpawnAsync = vi.fn(async (cmd: string, args: string[] = []) => {
		const name = String(cmd).split(/[\\/]/).pop() ?? "";
		if (name.startsWith("shellcheck") && args[0] === "--format") {
			lintCalls.push("shellcheck");
			const file = String(args.at(-1));
			return {
				error: null,
				status: 1,
				stdout: JSON.stringify([
					{
						file,
						line: 2,
						endLine: 2,
						column: 6,
						endColumn: 8,
						level: "warning",
						code: 2154,
						message: "x is referenced but not assigned.",
						fix: null,
					},
				]),
				stderr: "",
			};
		}
		if (name.startsWith("pyright") && args[0] === "--outputjson") {
			lintCalls.push("pyright");
			return {
				error: null,
				status: 1,
				stdout: JSON.stringify({
					summary: { filesAnalyzed: 1 },
					generalDiagnostics: [
						{
							file: String(args.at(-1)),
							severity: "error",
							message: '"x" is not defined',
							rule: "reportUndefinedVariable",
							range: { start: { line: 0, character: 0 } },
						},
					],
				}),
				stderr: "",
			};
		}
		if (name.startsWith("taplo") && args[0] === "check") {
			lintCalls.push("taplo");
			const file = String(args.at(-1));
			return {
				error: null,
				status: 1,
				stdout: "",
				stderr: [
					"error: invalid TOML",
					`  ┌─ ${file}:1:5`,
					"  │  ",
					"1 │   a = ",
					"  │ ╭────^",
					"2 │ │ ",
					"  │ ╰^ expected value",
					"",
				].join("\n"),
			};
		}
		return { error: null, status: 0, stdout: "1.0.0\n", stderr: "" };
	});
	return { safeSpawnAsync, lintCalls };
});
vi.mock("../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../clients/safe-spawn.js")>()),
	safeSpawnAsync,
}));

/** The shell and toml servers live at `root()`; `undefined` is no server. */
const liveAt = (root: () => string | undefined) => async () => {
	const at = root();
	return at ? ["bash", "toml"].map((serverId) => ({ serverId, root: at })) : [];
};

/** The language server behind the LSP service: what its touch answered. */
const touchFile = vi.fn();

const SHELL_BODY = "#!/bin/bash\necho $x\n";
const TOML_BODY = "a = \n";

function plantExecutable(file: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "#!/bin/sh\nexit 0\n");
	fs.chmodSync(file, 0o755);
}

describe("a covered CLI runner skips only on its lane's answer (#5410, #6201 B)", () => {
	let env: ReturnType<typeof setupTestEnvironment>;
	const savedPath = process.env.PATH;
	let serverRoot: string | undefined;
	const planted: string[] = [];

	beforeEach(() => {
		env = setupTestEnvironment("pi-lens-cover-answer-5410-");
		const pathDir = path.join(env.tmpDir, "pathbin");
		// shellcheck is on PATH, as the bash server needs it to embed the lint;
		// neither server is, so master's PATH gate read both as absent.
		// Windows resolves a bare name only with an executable suffix (#6670).
		plantExecutable(
			path.join(
				pathDir,
				process.platform === "win32" ? "shellcheck.cmd" : "shellcheck",
			),
		);
		process.env.PATH = pathDir;
		// pi-lens's store holds both servers (and the taplo the CLI resolves).
		const store = getGlobalPiLensDir();
		for (const file of [
			path.join(store, "bin", "taplo"),
			path.join(store, "tools", "node_modules", ".bin", "bash-language-server"),
		]) {
			plantExecutable(file);
			planted.push(file);
		}
		lintCalls.length = 0;
		touchFile.mockReset();
		installLspService(
			makeLspServiceDouble({
				supportsLSP: () => true,
				touchFile,
				getCapabilitySnapshots: liveAt(() => serverRoot) as never,
			}) as never,
		);
		serverRoot = env.tmpDir;
		resetDispatchAvailabilityState();
		setProjectTrustState("trusted");
	});

	afterEach(() => {
		process.env.PATH = savedPath;
		for (const file of planted.splice(0)) fs.rmSync(file, { force: true });
		resetProjectTrust();
		env.cleanup();
	});

	async function dispatch(
		kind: Extract<FileKind, "shell" | "toml">,
		body: string,
		piLensJson?: Record<string, unknown>,
		fileDir = "",
	): Promise<DispatchResult> {
		const root = env.tmpDir;
		if (piLensJson)
			fs.writeFileSync(
				path.join(root, ".pi-lens.json"),
				JSON.stringify(piLensJson),
			);
		const file = path.join(
			root,
			fileDir,
			kind === "shell" ? "a.sh" : "bad.toml",
		);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, body);
		const pi = { getFlag: (flag: string) => flag === "no-delta" };
		const ctx = createDispatchContext(
			file,
			root,
			pi,
			new FactStore(),
			undefined,
			undefined,
			root,
		);
		const group = getPrimaryDispatchGroup(kind, true);
		if (!group) throw new Error(`no primary group for ${kind}`);
		const registry = new RunnerRegistry();
		registerDefaultRunners(registry);
		return dispatchForFile(ctx, [group], registry, undefined, {
			dedupeCoverageNotice: false,
		});
	}

	const cli = { shell: "shellcheck", toml: "taplo" } as const;
	const rules = (r: DispatchResult) =>
		r.diagnostics.map((d: Diagnostic) => `${d.runnerId}:${d.tool}`);

	it("skips the CLI when the primary answered the file (no duplicate findings)", async () => {
		touchFile.mockResolvedValue({
			diags: [
				{
					range: {
						start: { line: 1, character: 5 },
						end: { line: 1, character: 7 },
					},
					severity: 2,
					message: "x is referenced but not assigned.",
					source: "shellcheck",
					code: "SC2154",
					serverId: "bash",
				},
			],
			confirmation: "confirmed",
		});
		const result = await dispatch("shell", SHELL_BODY);
		expect(lintCalls).toEqual([]);
		expect(rules(result)).toEqual(["lsp:lsp"]);
		expect(result.inconclusiveSources?.runnerIds ?? []).not.toContain(
			"shellcheck",
		);
	});

	// #6815: the answer counts only under the configuration the command reads.
	it.each([
		["shell", ".shellcheckrc", "disable=SC2086\n"],
		["toml", ".taplo.toml", "exclude = []\n"],
	] as const)(
		"runs the %s CLI when its config sits below the server's root, or no server is live",
		async (kind, name, text) => {
			touchFile.mockResolvedValue({ diags: [], confirmation: "confirmed" });
			serverRoot = path.dirname(env.tmpDir);
			fs.writeFileSync(path.join(env.tmpDir, name), text);
			await dispatch(kind, kind === "shell" ? SHELL_BODY : TOML_BODY);
			expect(lintCalls).toEqual([cli[kind]]);
			lintCalls.length = 0;
			serverRoot = undefined;
			await dispatch(kind, kind === "shell" ? SHELL_BODY : TOML_BODY);
			expect(lintCalls).toEqual([cli[kind]]);
		},
	);

	// shellcheck searches from the script's folder, the server from its root.
	it("runs shellcheck when a config beside the script is below the root", async () => {
		touchFile.mockResolvedValue({ diags: [], confirmation: "confirmed" });
		fs.mkdirSync(path.join(env.tmpDir, "sub"));
		fs.writeFileSync(path.join(env.tmpDir, "sub", ".shellcheckrc"), "");
		await dispatch("shell", SHELL_BODY, undefined, "sub");
		expect(lintCalls).toEqual(["shellcheck"]);
	});

	// V6-1: the operator turned the lsp runner off; its group records a config
	// skip and no result, so nothing answered.
	it.each(["shell", "toml"] as const)(
		"runs the %s CLI when dispatch.disabledRunners turns the lsp lane off (V6-1)",
		async (kind) => {
			const result = await dispatch(
				kind,
				kind === "shell" ? SHELL_BODY : TOML_BODY,
				{ dispatch: { disabledRunners: ["lsp"] } },
			);
			expect(lintCalls).toEqual([cli[kind]]);
			expect(rules(result)).toEqual([`${cli[kind]}:${cli[kind]}`]);
			expect(result.inconclusiveSources?.runnerIds ?? []).not.toContain(
				cli[kind],
			);
			expect(touchFile).not.toHaveBeenCalled();
		},
	);

	// V6-2: the lsp runner skips a file past its sync bound (5000 lines) before
	// it asks any server.
	it.each(["shell", "toml"] as const)(
		"runs the %s CLI on a file past the lsp lane's 5000-line bound (V6-2)",
		async (kind) => {
			const body =
				(kind === "shell" ? SHELL_BODY : TOML_BODY) + "# c\n".repeat(5100);
			const result = await dispatch(kind, body);
			expect(touchFile).not.toHaveBeenCalled();
			expect(lintCalls).toEqual([cli[kind]]);
			expect(rules(result)).toEqual([`${cli[kind]}:${cli[kind]}`]);
			expect(result.inconclusiveSources?.runnerIds ?? []).not.toContain(
				cli[kind],
			);
		},
	);

	// V6-2: an empty file is skipped by the lsp lane the same way.
	it("runs shellcheck on an empty file the lsp lane skips (V6-2)", async () => {
		const result = await dispatch("shell", "");
		expect(touchFile).not.toHaveBeenCalled();
		expect(lintCalls).toEqual(["shellcheck"]);
		expect(result.inconclusiveSources?.runnerIds ?? []).not.toContain(
			"shellcheck",
		);
	});

	// V7-1: the lsp lane skipped `no-files-matched` (a verdict skip: it had
	// nothing to read), while the config still names the primary that covers
	// the file. A skip is never an answer, whatever its reason, so the CLI
	// runs. The r7 head counted the skip as an answer and skipped the CLI on a
	// file nothing read (the #4483 witness, 19 cells red with shellcheck on
	// PATH).
	it.each(["shell", "toml"] as const)(
		"runs the %s CLI when the lsp lane skips the file as no-files-matched (V7-1)",
		async (kind) => {
			installLspService(
				makeLspServiceDouble({ supportsLSP: () => false, touchFile }) as never,
			);
			const result = await dispatch(
				kind,
				kind === "shell" ? SHELL_BODY : TOML_BODY,
			);
			expect(touchFile).not.toHaveBeenCalled();
			expect(
				result.latencyReport?.runners.find((l) => l.runnerId === "lsp")
					?.skipReason,
			).toBe("no-files-matched");
			expect(lintCalls).toEqual([cli[kind]]);
			expect(rules(result)).toEqual([`${cli[kind]}:${cli[kind]}`]);
		},
	);

	// V5-3 and every refusal before it: the server never answered this touch.
	it.each([
		["shell", "never started (no client within the budget)"],
		["toml", "never started (no client within the budget)"],
		["shell", "exited after it started"],
		["toml", "exited after it started"],
	] as const)(
		"runs the %s CLI when the server %s (V5-3)",
		async (kind, how) => {
			if (how.startsWith("exited"))
				touchFile.mockRejectedValue(
					new Error("LSP server exited with code 1 before it answered"),
				);
			else touchFile.mockResolvedValue(undefined);
			const result = await dispatch(
				kind,
				kind === "shell" ? SHELL_BODY : TOML_BODY,
			);
			expect(touchFile).toHaveBeenCalledTimes(1);
			expect(lintCalls).toEqual([cli[kind]]);
			expect(rules(result)).toContain(`${cli[kind]}:${cli[kind]}`);
			expect(result.inconclusiveSources?.runnerIds ?? []).not.toContain(
				cli[kind],
			);
		},
	);

	// An answer about other bytes, or one whose primary did not confirm, is
	// not the primary's verdict on this file (#5008, #6105).
	it("runs taplo when the touch carries no confirmation that the primary answered", async () => {
		touchFile.mockResolvedValue({ diags: [] });
		const result = await dispatch("toml", TOML_BODY);
		expect(lintCalls).toEqual(["taplo"]);
		expect(rules(result)).toEqual(["taplo:taplo"]);
	});
});

// #6815: the reported edit paid for Pyright twice (3.8 s server, 2.3 s command,
// the same 17 errors). The command is skipped only for the Pyright server's own
// conclusive answer: the `python` row also launches basedpyright and ty, and
// jedi stands in for it.
describe("the pyright command skips only on the Pyright server's answer (#6815)", () => {
	let env: ReturnType<typeof setupTestEnvironment>;
	const planted: string[] = [];
	const answer = {
		diags: [
			{
				range: {
					start: { line: 0, character: 0 },
					end: { line: 0, character: 1 },
				},
				severity: 1,
				message: '"x" is not defined',
				source: "Pyright",
				code: "reportUndefinedVariable",
				serverId: "python",
			},
		],
		confirmation: "confirmed",
	};

	beforeEach(() => {
		env = setupTestEnvironment("pi-lens-cover-pyright-6815-");
		const file = path.join(
			getGlobalPiLensDir(),
			"tools",
			"node_modules",
			".bin",
			"pyright",
		);
		plantExecutable(file);
		planted.push(file);
		lintCalls.length = 0;
		touchFile.mockReset();
		resetDispatchAvailabilityState();
		setProjectTrustState("trusted");
	});

	afterEach(() => {
		for (const file of planted.splice(0)) fs.rmSync(file, { force: true });
		resetProjectTrust();
		vi.restoreAllMocks();
		env.cleanup();
	});

	/** A `custom` row claims the command through its own `covers`. */
	async function dispatchPython(
		launchVariant: string | undefined,
		rootDir = "",
		custom = false,
		fileDir = "",
	): Promise<DispatchResult> {
		if (custom)
			vi.spyOn(lspConfig, "getServersForFileWithConfig").mockReturnValue([
				{ id: "python", custom: true, covers: ["pyright"] } as never,
			]);
		installLspService(
			makeLspServiceDouble({
				supportsLSP: () => true,
				touchFile,
				getCapabilitySnapshots: (async () => [
					{
						serverId: "python",
						root: path.join(env.tmpDir, rootDir),
						launchVariant,
					},
				]) as never,
			}) as never,
		);
		const file = path.join(env.tmpDir, fileDir, "a.py");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "x\n");
		const ctx = createDispatchContext(
			file,
			env.tmpDir,
			{ getFlag: (flag: string) => flag === "no-delta" },
			new FactStore(),
			undefined,
			undefined,
			env.tmpDir,
		);
		const group = getPrimaryDispatchGroup("python", true);
		if (!group) throw new Error("no primary group for python");
		const registry = new RunnerRegistry();
		registerDefaultRunners(registry);
		return dispatchForFile(ctx, [group], registry, undefined, {
			dedupeCoverageNotice: false,
		});
	}

	const pyrightRow = (r: DispatchResult) =>
		r.latencyReport?.runners.find((l) => l.runnerId === "pyright");

	it("does not run the command when the Pyright server answered", async () => {
		touchFile.mockResolvedValue(answer);
		const result = await dispatchPython("pyright");
		expect(lintCalls).toEqual([]);
		expect(pyrightRow(result)?.skipReason).toBe("covered-by-primary");
		expect(result.inconclusiveSources?.runnerIds ?? []).not.toContain(
			"pyright",
		);
	});

	it("does not run the command when the Pyright server answered clean", async () => {
		touchFile.mockResolvedValue({ diags: [], confirmation: "confirmed" });
		await dispatchPython("pyright");
		expect(lintCalls).toEqual([]);
	});

	// F1: a server rooted below the config answered without it.
	const strict = '{"typeCheckingMode":"strict"}';
	const tableOff = '[tool.pyright]\ntypeCheckingMode="off"\n';
	it.each([
		["root at the config", { "pyrightconfig.json": strict }, "", false],
		["root below the config", { "pyrightconfig.json": strict }, "sub", true],
		["a server above with no config", {}, "..", true],
		["a [tool.pyright] table", { "pyproject.toml": tableOff }, "sub", true],
		[
			"a json config above a nearer table",
			{ "pyrightconfig.json": strict, "sub/pyproject.toml": tableOff },
			"sub",
			true,
		],
	] as [string, Record<string, string>, string, boolean][])(
		"with %s runs the command: %#",
		async (_why, files, rootDir, runs) => {
			for (const [name, text] of Object.entries(files)) {
				fs.mkdirSync(path.join(env.tmpDir, path.dirname(name)), {
					recursive: true,
				});
				fs.writeFileSync(path.join(env.tmpDir, name), text);
			}
			touchFile.mockResolvedValue(answer);
			await dispatchPython(
				"pyright",
				rootDir,
				false,
				rootDir === "sub" ? "sub" : "",
			);
			expect(lintCalls).toEqual(runs ? ["pyright"] : []);
		},
	);

	// The command started below the config reads the config above it.
	it("does not run the command from a nested project under a root config", async () => {
		fs.mkdirSync(path.join(env.tmpDir, "sub"));
		fs.writeFileSync(path.join(env.tmpDir, "sub", "requirements.txt"), "");
		fs.writeFileSync(path.join(env.tmpDir, "pyrightconfig.json"), "{}");
		touchFile.mockResolvedValue(answer);
		await dispatchPython("pyright", "", false, "sub");
		expect(lintCalls).toEqual([]);
	});

	// #6815 F6: a `covers` row is a claim about any launch, not one variant.
	it("does not run the command for a declared covers row of any launch", async () => {
		touchFile.mockResolvedValue(answer);
		await dispatchPython(undefined, "", true);
		expect(lintCalls).toEqual([]);
	});

	it.each([
		["the server is basedpyright, ty or a user override", answer, undefined],
		["the server is a user override", answer, "override"],
		["the touch never confirmed", { diags: [] }, "pyright"],
		["the server never started", undefined, "pyright"],
		[
			"jedi stands in for an unavailable Pyright",
			{
				diags: [],
				inconclusive: true,
				inconclusiveReason: "primary-unavailable",
				inconclusiveServerIds: ["python"],
				unconfirmedServerIds: ["python"],
			},
			undefined,
		],
	])("runs the command when %s", async (_why, touched, variant) => {
		touchFile.mockResolvedValue(touched);
		await dispatchPython(variant);
		expect(lintCalls).toEqual(["pyright"]);
	});
});
