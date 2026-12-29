import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	classifyLspGateResult,
	classifyOfficialDockerGateResult,
	clientRootsDetail,
	LSP_FIXTURES,
	runCreatedModuleWitness,
	lspGatePopulation,
	runLspGate,
	runStoredReplayWitness,
	runVenvInstallWitness,
} from "../../scripts/smoke-tools.mjs";
import yaml from "../../clients/deps/js-yaml.js";
import {
	ROWS_FILE,
	windowsRows,
} from "../../scripts/tool-smoke-windows-rows.mjs";
import * as widgetState from "../../clients/widget-state.js";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";
import { editDriverDouble } from "../support/edit-driver-double.js";

const { safeSpawnAsync } = vi.hoisted(() => ({ safeSpawnAsync: vi.fn() }));
vi.mock("../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/safe-spawn.js")>()),
	safeSpawnAsync,
}));

const seeded = { server: "probe", line: 1, message: "x" };
/** A primary answer that carries the seeded finding. */
const seededAnswer = {
	totalDiagnostics: 1,
	primaryDiagnosticsCount: 1,
	primaryServerId: "probe",
	diagnostics: [{ line: 0, message: "x" }],
};
const fixture = { lang: "lua", serverHint: "probe-primary", finding: seeded };

const gateFixture = {
	lang: "typescript",
	dir: "tests/fixtures/tool-smoke/typescript",
	file: "bad.ts",
	serverHint: "probe-primary",
	finding: seeded,
	tools: [],
	setup: undefined,
};

const originalHome = process.env.PI_LENS_HOME;
const tempHomes: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const home of tempHomes.splice(0))
		fs.rmSync(home, { recursive: true, force: true });
	if (originalHome === undefined) delete process.env.PI_LENS_HOME;
	else process.env.PI_LENS_HOME = originalHome;
});

function gateDeps(
	execute: () => Promise<unknown>,
	fixtureOverrides: Record<string, unknown> = {},
	hasDockerBuildx = true,
) {
	const selectedFixture = { ...gateFixture, ...fixtureOverrides };
	return {
		population: {
			eligible: [selectedFixture],
			gated: [selectedFixture],
			exempt: [],
		},
		ensureTool: vi.fn(async () => "/mock/tool"),
		getInstallAttempt: vi.fn(),
		initLSPConfig: vi.fn(async () => undefined),
		bootstrapFixtureWorkspace: vi.fn(async () => ({
			workspace: "/tmp/pi-lens-gate-test-workspace",
			absFile: "/tmp/pi-lens-gate-test-workspace/bad.ts",
			cleanup: vi.fn(),
		})),
		createLspDiagnosticsTool: () => ({ execute }),
		driveEdit: editDriverDouble(() => makeLspServiceDouble()),
		adoptProjectTrustFromContext: vi.fn(),
		hasDockerBuildx: vi.fn(() => hasDockerBuildx),
	};
}

async function runGateWithCensus(
	state: string,
	execute: () => Promise<unknown>,
	fixtureOverrides?: Record<string, unknown>,
	hasDockerBuildx = true,
) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-gate-census-"));
	tempHomes.push(home);
	process.env.PI_LENS_HOME = home;
	fs.writeFileSync(
		path.join(home, "lsp-handshake-census.json"),
		JSON.stringify({ typescript: { state } }),
	);
	const output: string[] = [];
	vi.spyOn(console, "log").mockImplementation((...args) =>
		output.push(args.join(" ")),
	);
	const deps = gateDeps(execute, fixtureOverrides, hasDockerBuildx);
	await runLspGate({
		langs: ["typescript"],
		install: false,
		verbose: false,
		deps,
	});
	return { output: output.join("\n"), deps };
}

describe("LSP diagnostics clean-gate classification (#2780/#2776)", () => {
	// Recurrence: the gate removed each workspace under its live server, and
	// sourcekit-lsp aborted at its next pull (INV 2026-12-23, #6475).
	it("shuts the servers down before it removes a fixture's workspace", async () => {
		const teardown: string[] = [];
		vi.spyOn(console, "log").mockImplementation(() => {});
		const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-gate-census-"));
		tempHomes.push(home);
		process.env.PI_LENS_HOME = home;
		fs.writeFileSync(
			path.join(home, "lsp-handshake-census.json"),
			JSON.stringify({ typescript: { state: "pass" } }),
		);
		await runLspGate({
			langs: ["typescript"],
			install: false,
			verbose: false,
			deps: {
				...gateDeps(async () => ({ details: {} })),
				bootstrapFixtureWorkspace: vi.fn(async () => ({
					workspace: "/tmp/pi-lens-gate-test-workspace",
					absFile: "/tmp/pi-lens-gate-test-workspace/bad.ts",
					cleanup: () => teardown.push("remove"),
				})),
				getLSPService: () =>
					makeLspServiceDouble({
						shutdown: async () => {
							teardown.push("shutdown");
						},
					}),
			},
		});
		expect(teardown).toEqual(["shutdown", "remove"]);
	});

	it("requires the official Docker BuildKit rule, or discloses unavailable buildx", () => {
		// #3939 recurrence: the official server's old fixture produced an empty
		// list, and allowEmptyBaseline turned that unsupported rule set into green.
		const finding = {
			details: {
				totalDiagnostics: 1,
				primaryDiagnosticsCount: 1,
				primaryServerId: "docker-official",
				diagnostics: [{ line: 1, code: "JSONArgsRecommended" }],
			},
		};
		const official = {
			finding: {
				server: "docker-official",
				line: 2,
				code: "JSONArgsRecommended",
			},
		};
		expect(
			classifyOfficialDockerGateResult(finding, official, true),
		).toMatchObject({
			state: "pass",
		});
		expect(
			classifyOfficialDockerGateResult(
				{ details: { totalDiagnostics: 0, diagnostics: [] } },
				official,
				true,
			),
		).toMatchObject({ state: "fail" });
		expect(
			classifyOfficialDockerGateResult(
				{ details: { totalDiagnostics: 0, diagnostics: [] } },
				official,
				false,
			),
		).toMatchObject({ state: "skip", detail: "buildx unavailable" });
		expect(
			classifyOfficialDockerGateResult(
				{ details: { unavailable: "official server unavailable" } },
				official,
				true,
			),
		).toMatchObject({ state: "skip", detail: "official server unavailable" });
	});

	it("reds diagnostics delivered only outside the primary bucket", () => {
		// #2776 recurrence: a custom primary pushed a finding whose source differed
		// from its server id, so the handler returned a diagnostic but rendered zero
		// primary findings. The nightly gate must catch that provenance drift.
		expect(
			classifyLspGateResult(
				{
					details: {
						totalDiagnostics: 1,
						primaryDiagnosticsCount: 0,
						auxiliaryDiagnosticsCount: 1,
					},
				},
				fixture,
			),
		).toMatchObject({ state: "fail", diags: 1 });
	});

	it("skips a server whose declared tool is unavailable", () => {
		// #3309 recurrence: installer availability can disagree with a real
		// language-toolchain server. The gate must use the handler's no_clients
		// decision, not an ensureTool preflight.
		expect(classifyLspGateResult(undefined, fixture, true)).toMatchObject({
			state: "skip",
		});
	});
});

describe("smoke-tools --lsp-gate census admission (#3309)", () => {
	it("keeps a non-pass handshake census row unavailable", async () => {
		// R2-M1 recurrence: a census row that did not pass was admitted to the
		// diagnostic handler, so an unavailable handshake could look gated.
		const execute = vi.fn(async () => ({
			details: seededAnswer,
		}));
		const { output } = await runGateWithCensus("skip", execute);

		expect(output).toContain("⚠  typescript");
		expect(output).toContain(
			"LSP clean-gate census: gated 0 / handshake-only 0 / unavailable 1",
		);
		expect(execute).not.toHaveBeenCalled();
	});

	it("keeps a handler-owned unavailable result out of the gated census", async () => {
		// R2-M1 companion cell: the handler can discover unavailability after the
		// handshake census passed; that result must retain the ⚠ row semantics.
		safeSpawnAsync.mockResolvedValue({ status: 0, stdout: "", stderr: "" });
		const execute = vi.fn(async () => {
			await safeSpawnAsync("probe-language-server", []);
			return { details: { unavailable: "probe server unavailable" } };
		});
		const { output } = await runGateWithCensus(
			"pass",
			execute,
			{ expectDiagnosticCode: "AnyDeclaredRule" },
			true,
		);

		expect(output).toContain("⚠  typescript");
		expect(output).toContain(
			"LSP clean-gate census: gated 0 / handshake-only 0 / unavailable 1",
		);
		expect(execute).toHaveBeenCalledOnce();
		expect(safeSpawnAsync).toHaveBeenCalledOnce();
	});

	it("routes a declared diagnostic code through the gated classifier", async () => {
		const execute = vi.fn(async () => ({
			details: {
				totalDiagnostics: 1,
				primaryDiagnosticsCount: 1,
				diagnostics: [{ code: "DifferentRule" }],
			},
		}));
		const { output } = await runGateWithCensus(
			"pass",
			execute,
			{
				serverId: "docker-official",
				finding: {
					server: "docker-official",
					line: 1,
					code: "AnyDeclaredRule",
				},
			},
			true,
		);

		// #3939 recurrence: removing the declared-code routing would let the
		// generic primary-finding classifier accept the wrong rule.
		expect(output).toContain("✗  typescript");
		expect(output).toContain(
			"official Docker server did not return the seeded finding (docker-official line 1: AnyDeclaredRule)",
		);
	});

	it("adopts the host trust result before driving diagnostics", async () => {
		const execute = vi.fn(async () => ({
			details: seededAnswer,
		}));
		const { deps } = await runGateWithCensus("pass", execute);

		expect(deps.adoptProjectTrustFromContext).toHaveBeenCalledOnce();
		const context = deps.adoptProjectTrustFromContext.mock.calls[0][0];
		expect(context).toEqual({ isProjectTrusted: expect.any(Function) });
		expect(context.isProjectTrusted()).toBe(true);
	});
});

// #3405: a save-triggered server (Expert) answers the cold call with 0 and a
// later call with the finding. The rung polls the same handler to a deadline;
// these cases script the handler's answers (the language server is the process
// boundary) and drive the real runLspGate.
describe("smoke-tools --lsp-gate readiness rung (#3405)", () => {
	const READINESS = { deadlineMs: 400, intervalMs: 2 };
	const finding = {
		details: seededAnswer,
	};
	// The two empty answers `lsp_diagnostics` tells apart: not computed yet, and
	// computed with nothing in it.
	const silent = {
		details: {
			totalDiagnostics: 0,
			primaryDiagnosticsCount: 0,
			unconfirmed: true,
			timedOut: true,
		},
	};
	const clean = {
		details: {
			totalDiagnostics: 0,
			primaryDiagnosticsCount: 0,
			unconfirmed: false,
		},
	};

	// Recurrence: #6094/#6475. A retry after a confirmed clean hides a false
	// clean, and an answer that says nothing about itself is not "incomplete".
	it.each([
		["a confirmed clean", clean, "confirmation=clean"],
		[
			"an answer with no confirmation",
			{ details: { totalDiagnostics: 0, primaryDiagnosticsCount: 0 } },
			"confirmation=unknown",
		],
	])(
		"does not poll after %s that a later call would contradict",
		async (_name, first, word) => {
			let call = 0;
			const execute = vi.fn(async () => (++call === 1 ? first : finding));
			const { output } = await runGateWithCensus("pass", execute, {
				lspGateReadiness: READINESS,
			});

			expect(execute).toHaveBeenCalledOnce();
			expect(output).toContain("✗  typescript");
			expect(output).toContain(`answer: ${word}`);
		},
	);

	it("stops polling at the first confirmed clean, and stays red", async () => {
		let call = 0;
		const execute = vi.fn(async () =>
			++call === 1 ? silent : call === 2 ? clean : finding,
		);
		const { output } = await runGateWithCensus("pass", execute, {
			lspGateReadiness: READINESS,
		});

		expect(execute).toHaveBeenCalledTimes(2);
		expect(output).toContain("✗  typescript");
		expect(output).toContain("answered without a finding on call 2");
	});

	it("polls past a confirmed clean for a row that states why", async () => {
		let call = 0;
		const execute = vi.fn(async () => (++call === 1 ? clean : finding));
		const { output } = await runGateWithCensus("pass", execute, {
			lspGateReadiness: {
				...READINESS,
				retriesConfirmedClean: "the cold answer is empty by design",
			},
		});

		expect(output).toContain("✓  typescript");
		expect(output).toContain(
			"first answer: confirmation=clean, retried because: the cold answer is empty by design",
		);
		expect(execute).toHaveBeenCalledTimes(2);
	});

	it("passes a server that answers 0 on the cold call and the finding on a later one", async () => {
		let call = 0;
		const execute = vi.fn(async () => (++call < 3 ? silent : finding));
		const { output } = await runGateWithCensus("pass", execute, {
			lspGateReadiness: READINESS,
		});

		expect(output).toContain("✓  typescript");
		expect(output).toContain("answered on call 3");
		expect(output).toContain("; first answer: confirmation=unconfirmed)");
		expect(execute).toHaveBeenCalledTimes(3);
	});

	it("reds a server that never publishes, naming that it stayed unanswered", async () => {
		const execute = vi.fn(async () => silent);
		const { output } = await runGateWithCensus("pass", execute, {
			lspGateReadiness: READINESS,
		});

		expect(output).toContain("✗  typescript");
		expect(output).toContain("still unanswered");
		expect(output).toContain("answer: confirmation=unconfirmed, timedOut=true");
		// The rung's own elapsed reading: it stopped because the deadline passed.
		const polled = /still unanswered on call \d+, (\d+) ms/.exec(output);
		expect(Number(polled?.[1])).toBeGreaterThanOrEqual(
			READINESS.deadlineMs - 10,
		);
		// a deadline, not one retry: the cold call plus several polls
		expect(execute.mock.calls.length).toBeGreaterThan(2);
	});

	it("does not poll a fixture that declares no readiness rung", async () => {
		const execute = vi.fn(async () => silent);
		const { output } = await runGateWithCensus("pass", execute);

		expect(output).toContain("✗  typescript");
		// the plain verdict, not a harness error from entering the rung without one
		expect(output).toContain("lsp_diagnostics returned 0 diagnostic(s)");
		expect(output).not.toContain("lsp_diagnostics error");
		expect(execute).toHaveBeenCalledOnce();
	});

	// #3405 review r1 F2: the rung's entry is "the cold call FAILED", not "did
	// not pass". An unavailable server answered nothing to wait for; polling it
	// would burn the whole deadline (150 s for Expert) and could turn a skip
	// into a pass. Neutering the entry to `!== "pass"` makes this red.
	it("does not poll a cold call that answered unavailable", async () => {
		const execute = vi.fn(async () => ({
			details: { unavailable: "probe server unavailable" },
		}));
		const { output } = await runGateWithCensus("pass", execute, {
			lspGateReadiness: READINESS,
		});

		expect(execute).toHaveBeenCalledOnce();
		expect(output).toContain("⚠  typescript");
		expect(output).not.toContain("unanswered");
		expect(output).not.toContain("after the cold call");
	});

	// #3405 review r1 F4: a cold call that ran and produced no finding is a
	// recorded red. A later poll that answers unavailable (the server crashed
	// while its project was booting) must not turn that red into a skip, which
	// exits 0 on a mixed population.
	it("keeps the cold hard failure when a later poll answers unavailable", async () => {
		let call = 0;
		const execute = vi.fn(async () =>
			++call === 1
				? silent
				: { details: { unavailable: "probe server unavailable" } },
		);
		const { output } = await runGateWithCensus("pass", execute, {
			lspGateReadiness: READINESS,
		});

		// pollUntil probes once before it reads the clock, so the first
		// unavailable answer is always delivered; how many follow is wall-clock
		// and is not asserted (review r2 F7).
		expect(execute.mock.calls.length).toBeGreaterThan(1);
		expect(output).toContain("✗  typescript");
		expect(output).not.toContain("⚠  typescript");
		expect(output).toContain("lsp_diagnostics returned 0 diagnostic(s)");
		expect(output).toContain("still unanswered");
	});

	it("does not poll once the cold call already passed", async () => {
		const execute = vi.fn(async () => finding);
		await runGateWithCensus("pass", execute, { lspGateReadiness: READINESS });

		expect(execute).toHaveBeenCalledOnce();
	});
});

// #4320/#4346: the witness's verdicts, through its real entry with a scripted
// language-server answer (the server is the process boundary; the nightly
// runs it against pyright). A witness that cannot red, or that passes when the
// missing import was never reported, would be a vacuous nightly row.
describe("smoke-tools created-module witness (#4320/#4346)", () => {
	const python = LSP_FIXTURES.find(
		(fixture) =>
			fixture.lang === "python" &&
			(fixture as { kit?: { createdModule?: unknown } }).kit?.createdModule,
	)!;

	// A short deadline keeps a red case fast; the phase's real one is 20 s.
	const POLL = { deadlineMs: 400, intervalMs: 2 };

	async function witness(
		reports: (call: number, name: string) => boolean,
		seen: (name: string, moduleExists: boolean) => void = () => undefined,
		// The phase's own poll settings when `{}` is passed.
		poll: { deadlineMs?: number; intervalMs?: number } = POLL,
		// A call whose answer is not a verdict at all (a timed-out check).
		inconclusive: (call: number) => boolean = () => false,
		// Every answer once the module exists, in place of the scripted verdict.
		afterCreate?: { isError?: boolean; text: string },
	) {
		const workspace = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-created-witness-"),
		);
		tempHomes.push(workspace);
		const calls: string[] = [];
		const execute = vi.fn(async (_id: string, params: { path: string }) => {
			const source = fs.readFileSync(params.path, "utf8");
			const name = /import (\w+)/.exec(source)?.[1] ?? "";
			calls.push(name);
			const moduleExists = fs.existsSync(
				path.join(path.dirname(params.path), `${name}.py`),
			);
			seen(name, moduleExists);
			if (moduleExists && afterCreate)
				return {
					isError: afterCreate.isError,
					content: [{ text: afterCreate.text }],
				};
			const call = calls.filter((entry) => entry === name).length;
			if (inconclusive(call))
				return {
					content: [
						{
							text: "Primary LSP: check timed out - NOT the same as 0 diagnostics; the file may still have errors",
						},
					],
				};
			const missing = reports(call, name);
			return {
				content: [
					{ text: missing ? `Import "${name}" could not be resolved` : "ok" },
				],
			};
		});
		const touchFile = vi.fn(async () => undefined);
		const rows = await runCreatedModuleWitness(python, {
			workspace,
			execute,
			edit: (file: string, content: string) =>
				editDriverDouble(() => makeLspServiceDouble({ touchFile }))(
					file,
					content,
					{ cwd: workspace },
				),
			...poll,
		});
		return { rows, touchFile, workspace };
	}

	it("passes both cases when the missing import clears on the first call after creation", async () => {
		const { rows, touchFile } = await witness((call) => call === 1);
		expect(rows.map((row) => row.state)).toEqual(["pass", "pass"]);
		// The pi write case syncs the module through the service; the outside
		// case never does.
		expect(touchFile).toHaveBeenCalledOnce();
	});

	// Review 5966 R4: an error result or an empty answer is no diagnostic
	// answer, so neither may read as the missing import having cleared. Both
	// passed on call 1 before the witness read the result's status.
	it.each([
		["an error result", { isError: true, text: "LSP service not available." }],
		["an empty answer", { text: "" }],
	])(
		"reds a case answered by %s after the module is created",
		async (_label, answer) => {
			const { rows } = await witness(
				(call) => call === 1,
				undefined,
				POLL,
				undefined,
				answer,
			);
			expect(rows.map((row) => row.state)).toEqual(["fail", "fail"]);
		},
	);

	// #6475: a language whose importer names a symbol needs the module built
	// from the same per-case name. Only the known-red gopls cell uses the
	// function form, so a break in it would read as that known defect.
	it("writes each case's module from its own name when the kit builds it", async () => {
		const workspace = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-created-witness-"),
		);
		tempHomes.push(workspace);
		const written = new Map<string, string>();
		const execute = vi.fn(async (_id: string, params: { path: string }) => {
			const source = fs.readFileSync(params.path, "utf8");
			const name = /import (\w+)/.exec(source)?.[1] ?? "";
			const module = path.join(path.dirname(params.path), `${name}.py`);
			if (!fs.existsSync(module))
				return {
					content: [{ text: `Import "${name}" could not be resolved` }],
				};
			written.set(name, fs.readFileSync(module, "utf8"));
			return { content: [{ text: "ok" }] };
		});
		const kit = (
			python as unknown as { kit: { createdModule: Record<string, unknown> } }
		).kit;
		await runCreatedModuleWitness(
			{
				...python,
				kit: {
					createdModule: {
						...kit.createdModule,
						moduleText: (name: string) => `VALUE = "${name}"\n`,
					},
				},
			} as never,
			{
				workspace,
				execute,
				edit: async (file: string, content: string) =>
					fs.writeFileSync(file, content),
				...POLL,
			},
		);
		expect([...written]).toEqual(
			[...written.keys()].map((name) => [name, `VALUE = "${name}"\n`]),
		);
		expect(written.size).toBe(2);
	});

	it("reds a case whose importer still reports the created module", async () => {
		const { rows } = await witness(() => true);
		expect(rows.map((row) => row.state)).toEqual(["fail", "fail"]);
		expect(rows[1].detail).toContain("still reports");
	});

	it("runs inside the clean gate and counts its red", async () => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-gate-census-"));
		const workspace = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-created-witness-gate-"),
		);
		tempHomes.push(home, workspace);
		process.env.PI_LENS_HOME = home;
		fs.writeFileSync(
			path.join(home, "lsp-handshake-census.json"),
			JSON.stringify({ python: { state: "pass" } }),
		);
		const output: string[] = [];
		vi.spyOn(console, "log").mockImplementation((...args) =>
			output.push(args.join(" ")),
		);
		// Every call reports one primary finding, the module included: the
		// clean gate passes and the witness's importer never clears.
		const execute = vi.fn(async (_id: string, params: { path: string }) => {
			const name = /import (\w+)/.exec(
				fs.readFileSync(params.path, "utf8"),
			)?.[1];
			return {
				details: seededAnswer,
				content: [{ text: `Import "${name}" could not be resolved` }],
			};
		});
		fs.writeFileSync(path.join(workspace, "bad.py"), "import os\n");
		const failures = await runLspGate({
			langs: ["python"],
			install: false,
			verbose: false,
			deps: {
				population: {
					// The scripted tool answers with `seededAnswer`'s finding.
					eligible: [{ ...python, finding: seeded }],
					gated: [{ ...python, finding: seeded }],
					exempt: [],
				},
				ensureTool: vi.fn(async () => "/mock/tool"),
				getInstallAttempt: vi.fn(),
				initLSPConfig: vi.fn(async () => undefined),
				bootstrapFixtureWorkspace: vi.fn(async () => ({
					workspace,
					absFile: path.join(workspace, "bad.py"),
					cleanup: vi.fn(),
				})),
				createLspDiagnosticsTool: () => ({ execute }),
				adoptProjectTrustFromContext: vi.fn(),
				driveEdit: editDriverDouble(() => makeLspServiceDouble()),
				getLSPService: () => makeLspServiceDouble(),
				createdModulePoll: { deadlineMs: 30, intervalMs: 2 },
				lookForOutOfBandChanges: vi.fn(async () => undefined),
				// git is the process boundary; a `.git` directory is what the
				// registry's boundary check reads.
				initRepo: (dir: string) => fs.mkdirSync(path.join(dir, ".git")),
				widgetState,
			},
		});

		expect(output.join("\n")).toContain("LSP created-module witness");
		expect(output.join("\n")).toContain("pyright createdModule");
		// Every row after `appears` stays red: the scripted server reports a
		// finding for every file and every import missing. 14 = the 7 grid
		// phases python runs (#5949: fixToClean, repeatWriteSilent,
		// createdModule over both creation cases, recreatedModule,
		// outsideDependency, secondProject, confirmedClean) + 3 born-after-start config rows
		// (`runBornAfterStartConfigWitness`: config file, root marker, root
		// marker with no ancestor marker, added by #4532's gap 14) + 1
		// lockfile-less venv install row (`runVenvInstallWitness`, #4532 gap 3)
		// + 3 stored-answer rows (`runStoredReplayWitness`, #6547).
		expect(output.join("\n")).toContain("born after start (config file)");
		expect(output.join("\n")).toContain("venv install (no lockfile)");
		expect(failures).toBe(14);
	});

	// Recurrence: the one-call witness red-flaked locally (2 of 5 pyright runs
	// on 2026-10-16: the outside case cleared on the second call, 2.4 s after
	// creation). A verdict that changes late must pass; a verdict
	// that never changes still reds (the next test).
	it("passes a case whose missing import clears only on a later poll", async () => {
		const { rows } = await witness((call) => call < 4);
		expect(rows.map((row) => row.state)).toEqual(["pass", "pass"]);
		// call 1 is the ready gate; creation follows; the post-creation polls are
		// calls 2 and 3 (still stale) and 4 (cleared): its third poll
		expect(rows[0].detail).toContain("cleared on call 3");
	});

	it("reds a case that is still stale at the deadline, naming how many calls it polled", async () => {
		const { rows } = await witness(() => true);
		for (const row of rows) {
			const polled = Number(
				/after (\d+) calls over/.exec(String(row.detail))?.[1],
			);
			// more than one call: the verdict is polled to the deadline, not read once
			expect(polled).toBeGreaterThan(1);
		}
	});

	// Recurrence: a server that has not yet answered for the importer (cold
	// index) read as "not reported", so the witness red-flaked with a
	// precondition failure on pre-fix trees (2 of 3 pyright runs). The module
	// must not exist until the server has reported the missing import.
	it("creates the module only after the server reports the importer's missing import", async () => {
		const moduleExistedAt: boolean[] = [];
		const { rows } = await witness(
			(call) => call === 3,
			(_name, moduleExists) => moduleExistedAt.push(moduleExists),
		);
		// calls 1 and 2 are not-yet-ready answers and call 3 reports the missing
		// import: the module is absent for all three, and exists for call 4, the
		// first poll after creation
		expect(moduleExistedAt.slice(0, 4)).toEqual([false, false, false, true]);
		expect(rows.map((row) => row.state)).toEqual(["pass", "pass"]);
	});

	// Recurrence: review r1 of #4533 (F1). A timed-out check prints no finding,
	// so "the finding is absent" read as clean and one slow answer in 33 polls
	// turned a regressed product green.
	it("does not read a timed-out check as a cleared import", async () => {
		const { rows } = await witness(
			() => true,
			undefined,
			POLL,
			(call) => call === 3,
		);
		expect(rows.map((row) => row.state)).toEqual(["fail", "fail"]);
		expect(rows[0].detail).toContain("answers inconclusively");
	});

	// Recurrence: review r1 of #4533 (F2). Every other case overrides the poll
	// settings, so a default deadline of 0 or an interval of a minute reverted
	// the nightly to the one-call witness with nothing red. Call 2 is stale, so
	// the second post-creation call must be reached under the defaults.
	it("polls under its default settings until the import clears", async () => {
		const { rows } = await witness((call) => call < 3, undefined, {});
		expect(rows.map((row) => row.state)).toEqual(["pass", "pass"]);
		expect(rows[0].detail).toContain("cleared on call 2");
	});

	it("never creates the module when the server never reports the missing import", async () => {
		const names = new Set<string>();
		const { rows, touchFile, workspace } = await witness(
			() => false,
			(name) => names.add(name),
		);
		expect(rows.map((row) => row.state)).toEqual(["fail", "fail"]);
		expect(touchFile).not.toHaveBeenCalled();
		expect(names.size).toBe(2);
		for (const name of names)
			expect(fs.existsSync(path.join(workspace, `${name}.py`))).toBe(false);
	});

	it("reds a case whose missing import was never reported first", async () => {
		const { rows } = await witness(() => false);
		expect(rows.map((row) => row.detail)).toEqual([
			expect.stringContaining("precondition"),
			expect.stringContaining("precondition"),
		]);
	});
});

// #4532 gap 3: the lockfile-less venv install phase's verdicts, through its real
// entry. The scripted server answers from what is actually on disk, so a pass
// requires the package to be IN site-packages — not a flag the witness set.
describe("smoke-tools venv install witness (#4532 gap 3)", () => {
	const python = LSP_FIXTURES.find(
		(fixture) =>
			(fixture as { venvInstall?: unknown }).venvInstall !== undefined,
	);

	// A short deadline keeps a red case fast; the phase's real one is 20 s.
	const POLL = { deadlineMs: 400, intervalMs: 2 };

	async function witness(
		reportsMissing: (call: number, installed: boolean) => boolean,
		poll: { deadlineMs?: number; intervalMs?: number } = POLL,
		errorAfterInstall = false,
	) {
		const workspace = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-venv-witness-"),
		);
		tempHomes.push(workspace);
		const calls: Array<{ installed: boolean }> = [];
		const execute = vi.fn(async (_id: string, params: { path: string }) => {
			const source = fs.readFileSync(params.path, "utf8");
			const name = /import (\w+)/.exec(source)?.[1] ?? "";
			const installed = fs.existsSync(
				path.join(
					path.dirname(params.path),
					".venv",
					"lib",
					"python3.12",
					"site-packages",
					name,
				),
			);
			calls.push({ installed });
			if (errorAfterInstall && installed) {
				// What the handler answers when its server is not there: an error
				// result whose text reports no diagnostic at all.
				return {
					content: [{ text: "LSP service not available." }],
					isError: true,
				};
			}
			const missing = reportsMissing(calls.length, installed);
			return {
				content: [
					{ text: missing ? `Import "${name}" could not be resolved` : "ok" },
				],
			};
		});
		const rows = await runVenvInstallWitness(python, {
			workspace,
			execute,
			...poll,
		});
		return { rows, calls, workspace };
	}

	it("passes when the installed package clears the importer", async () => {
		const { rows, calls } = await witness((_call, installed) => !installed);
		expect(rows.map((row) => row.state)).toEqual(["pass"]);
		expect(rows[0].detail).toContain("cleared on call");
		// The pass rides the package really being inside site-packages.
		expect(calls.at(-1)?.installed).toBe(true);
	});

	it("reds when the importer still reports the package after the install", async () => {
		const { rows, calls } = await witness(() => true);
		expect(rows.map((row) => row.state)).toEqual(["fail"]);
		expect(rows[0].detail).toContain("still reports");
		// The install DID happen: the red is the product's, not the fixture's.
		expect(calls.at(-1)?.installed).toBe(true);
	});

	it("does not install when the importer never reported the package", async () => {
		const { rows, calls } = await witness(() => false);
		expect(rows.map((row) => row.state)).toEqual(["fail"]);
		expect(rows[0].detail).toContain("precondition");
		expect(calls.every((call) => !call.installed)).toBe(true);
	});

	it("reds when the answer after the install is an error result", async () => {
		// Recurrence (review 5009): the phase read only the answer's text, so an
		// `isError` result such as "LSP service not available." matched neither
		// the inconclusive marker nor the missing-import check and the poll
		// accepted it as cleared on its first call — a green row with no
		// diagnostic answer behind it.
		const { rows, calls } = await witness(() => true, POLL, true);
		expect(rows.map((row) => row.state)).toEqual(["fail"]);
		expect(rows[0].detail).toContain("still reports");
		// The install DID happen, and every answer after it was an error.
		expect(calls.at(-1)?.installed).toBe(true);
	});

	it("reports a red row when the fixture carries no venvInstall", async () => {
		// Recurrence (review 5009): the phase dereferenced `fx.venvInstall` before
		// its try, so a fixture without the flag rejected out of the helper
		// instead of becoming a smoke row the gate can count.
		const workspace = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-venv-witness-"),
		);
		tempHomes.push(workspace);
		const rows = await runVenvInstallWitness(undefined, {
			workspace,
			execute: vi.fn(),
			...POLL,
		});
		expect(rows.map((row) => row.state)).toEqual(["fail"]);
		expect(rows[0].detail).toContain("witness error");
	});
});

// #5974: the Windows smoke printed every client root as
// `..\..\..\runneradmin\...`, relative to the 8.3 spelling of a workspace
// whose roots are its real path. A symlinked workspace is the same shape here.
describe("clientRootsDetail", () => {
	it("prints roots relative to the workspace's real path, not its spelling", () => {
		const base = fs.realpathSync.native(
			fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-roots-5974-")),
		);
		tempHomes.push(base);
		const real = path.join(base, "real");
		fs.mkdirSync(path.join(real, "sub"), { recursive: true });
		const link = path.join(base, "link");
		fs.symlinkSync(real, link, "junction");

		expect(
			clientRootsDetail(link, [
				{ root: real },
				{ root: path.join(real, "sub") },
			]),
		).toEqual([".", "sub"]);
	});
});

describe("LSP gate asked-for rows (#6475)", () => {
	const answered = async () => ({ details: { unavailable: "not run" } });

	async function gate(langs: string[], deps: Record<string, unknown>) {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-gate-ask-"));
		tempHomes.push(home);
		process.env.PI_LENS_HOME = home;
		fs.writeFileSync(
			path.join(home, "lsp-handshake-census.json"),
			JSON.stringify({ typescript: { state: "pass" } }),
		);
		const output: string[] = [];
		vi.spyOn(console, "log").mockImplementation((...args) =>
			output.push(args.join(" ")),
		);
		const code = await runLspGate({
			langs,
			install: false,
			verbose: false,
			deps: deps as never,
		});
		return { code, output: output.join("\n") };
	}

	// Recurrence: PR #6478 F1, the weekly Windows list names fixtures the gate
	// does not run, and each one read as a row that was never produced.
	it("takes the Windows row list without failing a fixture it does not run", async () => {
		const workflow = yaml.load(
			fs.readFileSync(".github/workflows/tool-smoke-windows.yml", "utf8"),
		) as {
			jobs: Record<
				string,
				{ steps: Array<{ id?: string; run?: string; env?: { ROWS?: string } }> }
			>;
		};
		const steps = workflow.jobs["windows-smoke"]!.steps;
		const step = (id: string) => steps.find((s) => s.id === id)!;
		expect(step("lsp_gate").env?.ROWS).toBe("${{ steps.rows.outputs.lsp }}");
		expect(step("rows").run).toContain("scripts/tool-smoke-windows-rows.mjs");
		const list = windowsRows(JSON.parse(fs.readFileSync(ROWS_FILE, "utf8")))
			.selected.lsp!;
		const gated = new Set(lspGatePopulation().gated.map((f) => f.lang));
		const notRun = list.filter((lang) => !gated.has(lang));
		expect(notRun.length).toBeGreaterThan(0);
		const { population: _, ...deps } = gateDeps(answered);
		const { output } = await gate(list, deps);
		expect(output).not.toContain("produced no row");
		for (const lang of notRun)
			expect(output).toContain(
				`- ${lang}: a fixture the LSP gate does not run`,
			);
	});

	// Recurrence: a renamed row dropped out of the list unseen (#5944).
	it("fails a name that is no fixture, and a list that matches none", async () => {
		const deps = gateDeps(answered);
		const some = await gate(["typescript", "nosuch"], deps);
		expect(some.output).toMatch(/✗ +nosuch .*produced no row/);
		expect(some.code).toBeGreaterThan(0);
		expect((await gate(["nosuch"], deps)).code).toBe(1);
	});

	// Recurrence: #6475, a row that passed and owed a phase grid lost its cells
	// with nothing red.
	it("fails a declared phase the grid returned no row for", async () => {
		const deps = {
			...gateDeps(async () => ({ details: seededAnswer }) as never, {
				phases: { fixToClean: "run" },
			}),
			runGridPhases: async () => [],
			widgetState: { getFileDiagnostics: () => [] },
		};
		const { code, output } = await gate(["typescript"], deps);
		expect(output).toMatch(/✓ +typescript /);
		expect(output).toMatch(
			/✗ +typescript +probe-primary fixToClean .*produced no row/,
		);
		expect(code).toBe(1);
	});
});

// #6547: the nightly row must red on the defect it is named after. The real
// route's own cases are in tests/tools/lsp-diagnostics-closed-change-4535.
describe("stored-answer witness (#6547)", () => {
	it.each([
		["passes a product that asks again", false, "pass"],
		["reds a product that replays the clean answer", true, "fail"],
	])("%s", async (_name, replays, state) => {
		const typescript = LSP_FIXTURES.find((f) => f.lang === "typescript");
		const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6547-"));
		tempHomes.push(workspace);
		const rows = await runStoredReplayWitness(typescript as never, {
			workspace,
			execute: async (...[, params]: never[]) => {
				const user = (params as { paths: string[] }).paths[0] as string;
				const module = user.replace("_user.ts", ".ts");
				const whole =
					fs.existsSync(module) &&
					fs.readFileSync(module, "utf8").includes("VALUE");
				return {
					content: [
						{
							text:
								whole || replays
									? "Outcomes: clean=1, findings=0"
									: "Outcomes: clean=0, findings=1\nhas no exported member 'VALUE'",
						},
					],
				};
			},
			deadlineMs: 200,
			intervalMs: 5,
		});
		expect(rows.map((row) => row.state)).toEqual([state, state, state]);
	});
});
