/** #5469: only the external spawn boundary is substituted; trust/store/roots are real. */
// flake-shape: service-double — a language-server client is a spawned process; the case swaps a dead client for a live one while a trust read is held, which no real server does on demand
import fs from "node:fs";
import path from "node:path";
import * as sdk from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import { filterGroupsForAdoptedRoot } from "../../../clients/dispatch/adopted-root-runners.js";
import {
	flushLatencyLog,
	getLatencyLogPath,
} from "../../../clients/latency-logger.js";
import { _setServersForFileForTests } from "../../../clients/lsp/config.js";
import { LSPService } from "../../../clients/lsp/index.js";
import { CppServer, RustServer } from "../../../clients/lsp/server.js";
import {
	registerSessionRoot,
	resetSessionRootsForTests,
} from "../../../clients/lsp/session-roots.js";
import {
	type ProjectTrustState,
	resetProjectTrust,
	setHostProjectTrustLoader,
	setProjectTrustState,
} from "../../../clients/project-trust.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import {
	beginTurnContext,
	runWithTurnContext,
} from "../../../clients/turn-context.js";
import { createLspDiagnosticsTool } from "../../../tools/lsp-diagnostics.js";
import { readNdjsonRows } from "../../support/ndjson-rows.js";

let base: string, A: string, B: string, agent: string;
const services: LSPService[] = [];
beforeEach(() => {
	fs.mkdirSync(path.join(process.cwd(), ".probe-home"), { recursive: true });
	base = fs.mkdtempSync(path.join(process.cwd(), ".probe-home", "trust-5469-"));
	A = path.join(base, "A");
	B = path.join(base, "B");
	agent = path.join(base, "agent");
	for (const dir of [A, B, agent]) fs.mkdirSync(dir, { recursive: true });
	for (const dir of [A, B]) {
		fs.mkdirSync(path.join(dir, ".git"));
		fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
	}
	fs.writeFileSync(path.join(B, "main.rs"), "fn main() {}\n");
	vi.stubEnv("PI_CODING_AGENT_DIR", agent);
	// The session runs in A: B must not count as files of the process's own folder.
	vi.spyOn(process, "cwd").mockReturnValue(A);
	resetSessionRootsForTests();
	registerSessionRoot(A);
	resetDegradationLedger();
});
afterEach(async () => {
	for (const service of services.splice(0)) await service.shutdown();
	_setServersForFileForTests(undefined);
	setHostProjectTrustLoader(undefined);
	resetProjectTrust();
	resetSessionRootsForTests();
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fs.rmSync(base, { recursive: true, force: true });
});
function resources() {
	fs.mkdirSync(path.join(B, ".pi"));
	fs.writeFileSync(path.join(B, ".pi", "settings.json"), "{}");
}
function saved(root: string, decision: boolean) {
	fs.writeFileSync(
		path.join(agent, "trust.json"),
		JSON.stringify({ [root]: decision }),
	);
}
function setup(projectCode = true) {
	const original = projectCode ? RustServer : CppServer;
	const spawn = vi.fn(async () => undefined);
	_setServersForFileForTests(() => [
		{ ...original, trustAllowed: true, root: async () => B, spawn },
	]);
	const service = new LSPService(undefined, A);
	services.push(service);
	return {
		service,
		spawn,
		touch: () => service.getClientForFile(path.join(B, "main.rs")),
	};
}
/** A host SDK load that is held until released and says when each call starts. */
function heldLoader(heldCalls: number) {
	let release!: () => void;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	const starts: (() => void)[] = [];
	const [first, second] = [0, 1].map(
		(call) =>
			new Promise<void>((resolve) => {
				starts[call] = resolve;
			}),
	);
	let calls = 0;
	const load = async () => {
		const call = calls++;
		starts[call]?.();
		if (call < heldCalls) await held;
		return sdk;
	};
	return { load, release, first, second };
}
const cases: {
	name: string;
	resources: boolean;
	entry?: string;
	saved?: boolean;
	policy?: string;
	missing?: boolean;
	expected: boolean;
}[] = [
	{
		name: "saved B true",
		resources: true,
		entry: "B",
		saved: true,
		expected: true,
	},
	{
		name: "saved ancestor true",
		resources: true,
		entry: "parent",
		saved: true,
		expected: true,
	},
	{
		name: "saved false",
		resources: false,
		entry: "B",
		saved: false,
		expected: false,
	},
	{ name: "no resources", resources: false, expected: true },
	{
		name: "resources always",
		resources: true,
		policy: "always",
		expected: true,
	},
	{
		name: "resources never",
		resources: true,
		policy: "never",
		expected: false,
	},
	{ name: "resources ask", resources: true, policy: "ask", expected: false },
	{ name: "missing export", resources: false, missing: true, expected: false },
];
describe("adopted root start decision (#5469)", () => {
	for (const host of ["pi", "MCP"])
		for (const trust of [
			"trusted",
			"untrusted",
			"unknown",
		] as ProjectTrustState[])
			for (const c of cases)
				for (const projectCode of [true, false]) {
					it(`${host} ${trust} ${c.name} ${projectCode ? "project-code" : "inert"}`, async () => {
						// Recurrence: #5469 let a trusted A authorize Rust on saved-false B.
						setProjectTrustState(trust);
						if (c.resources) resources();
						if (c.entry) saved(c.entry === "B" ? B : base, c.saved === true);
						fs.writeFileSync(
							path.join(agent, "settings.json"),
							JSON.stringify({ defaultProjectTrust: c.policy ?? "ask" }),
						);
						// No-resource cells isolate the host classifier answer: this checkout is below
						// a real user skills directory, which the hermetic test HOME cannot own.
						const hostSdk = c.resources
							? sdk
							: { ...sdk, hasTrustRequiringProjectResources: () => false };
						const load = vi.fn(async () =>
							c.missing
								? { ...hostSdk, ProjectTrustStore: undefined }
								: hostSdk,
						);
						setHostProjectTrustLoader(host === "pi" ? load : undefined);
						const { touch, spawn } = setup(projectCode);
						await touch();
						expect(spawn).toHaveBeenCalledTimes(
							!projectCode || (host === "pi" ? c.expected : trust === "trusted")
								? 1
								: 0,
						);
						// #4299: B's own tool copies stay out, also when pi trusts B.
						for (const [, options] of spawn.mock.calls as unknown as [
							string,
							{ projectCodeAllowed: boolean },
						][])
							expect(options.projectCodeAllowed).toBe(false);
						if (!projectCode || host === "MCP")
							expect(load).not.toHaveBeenCalled();
						if (host === "pi" && projectCode && !c.expected)
							expect(
								getDegradationSummary().some(
									(row) => row.kind === "lsp-registry-decision",
								),
							).toBe(true);
						if (c.entry)
							expect(
								fs.readFileSync(path.join(agent, "trust.json"), "utf8"),
							).toBe(JSON.stringify({ [c.entry === "B" ? B : base]: c.saved }));
					});
				}
	it("refuses saved-false adopted Rust under trusted A", async () => {
		// Recurrence: #5469's session trust authorized a different workspace.
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		resources();
		saved(B, false);
		setProjectTrustState("trusted");
		setHostProjectTrustLoader(async () => sdk);
		const { touch, spawn } = setup();
		await touch();
		await touch();
		await flushLatencyLog();
		expect(spawn).not.toHaveBeenCalled();
		const { rows, skipped } = readNdjsonRows(getLatencyLogPath());
		expect(skipped).toBe(0);
		expect(
			rows.filter(
				(row) =>
					row.phase === "degradation_ledger" &&
					(row.metadata as { kind?: unknown })?.kind ===
						"lsp-registry-decision" &&
					String(row.filePath).includes(B),
			),
		).toHaveLength(1);
	});

	it("refuses missing settings export even with a saved trusted decision", async () => {
		// Recurrence: unsupported pi SDK shapes must fail closed before spawning.
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		saved(B, true);
		setProjectTrustState("trusted");
		setHostProjectTrustLoader(async () => ({
			...sdk,
			SettingsManager: undefined,
		}));
		const { touch, spawn } = setup();
		await touch();
		expect(spawn).not.toHaveBeenCalled();
		await flushLatencyLog();
		const { rows, skipped } = readNdjsonRows(getLatencyLogPath());
		expect(skipped).toBe(0);
		expect(
			rows.some(
				(row) =>
					row.phase === "degradation_ledger" &&
					row.filePath === `adopted-trust:${B}` &&
					(row.metadata as { kind?: unknown })?.kind ===
						"lsp-registry-decision",
			),
		).toBe(true);
	});

	it("reads a root once per turn and observes a new decision next turn", async () => {
		// Recurrence: repeated sync/dispatch starts must not reread pi's locking store.
		resources();
		saved(B, false);
		setProjectTrustState("trusted");
		setHostProjectTrustLoader(async () => sdk);
		const read = vi.spyOn(sdk.ProjectTrustStore.prototype, "get");
		const { touch, spawn } = setup();
		await runWithTurnContext("5469", async () => {
			beginTurnContext("5469");
			await touch();
			await touch();
			expect(read).toHaveBeenCalledTimes(1);
			expect(spawn).not.toHaveBeenCalled();
			saved(B, true);
			beginTurnContext("5469");
			await touch();
			expect(read).toHaveBeenCalledTimes(2);
			expect(spawn).toHaveBeenCalledTimes(1);
		});
	});
	it("asks again before a cold start when the last answer was yes", async () => {
		// Recurrence (#6550): the turn kept a "trusted" answer, so a server that
		// was gone started once more after the user saved a no.
		resources();
		saved(B, true);
		setProjectTrustState("trusted");
		setHostProjectTrustLoader(async () => sdk);
		const { service, touch, spawn } = setup();
		const { broken } = (
			service as unknown as { state: { broken: Map<string, unknown> } }
		).state;
		await runWithTurnContext("6550-cold", async () => {
			beginTurnContext("6550-cold");
			await touch();
			const started = spawn.mock.calls.length;
			expect(started).toBeGreaterThan(0);
			saved(B, false);
			// The empty spawn above cooled the server down; a real one would not.
			broken.clear();
			await touch();
			expect(spawn).toHaveBeenCalledTimes(started);
		});
	});
	it("retries a joined start on the fresh answer, not on the refusal it saw lifted", async () => {
		// Recurrence (#6550): the fresh yes left the turn's kept no in place, and
		// the retry read that no again.
		resources();
		saved(B, true);
		setProjectTrustState("trusted");
		const held = heldLoader(1);
		setHostProjectTrustLoader(held.load);
		const { touch, spawn } = setup();
		await runWithTurnContext("6550-joined", async () => {
			beginTurnContext("6550-joined");
			const first = touch();
			await held.first;
			const joined = touch();
			await held.second;
			await new Promise((resolve) => setImmediate(resolve));
			// Only the held start reads the no; every later read sees the yes.
			vi.spyOn(sdk.ProjectTrustStore.prototype, "get").mockReturnValueOnce(
				false,
			);
			held.release();
			await Promise.all([first, joined]);
			expect(spawn).toHaveBeenCalledTimes(1);
		});
	});
	it("leaves a replacement client registered when the trust read outlives the old one", async () => {
		// Recurrence (#6550): the resumed call retired by key and orphaned the
		// live replacement.
		resources();
		saved(B, true);
		setProjectTrustState("trusted");
		const held = heldLoader(1);
		setHostProjectTrustLoader(held.load);
		const { service, touch, spawn } = setup();
		const client = (alive: boolean) => ({
			root: B,
			isAlive: () => alive,
			shutdown: vi.fn(async () => {}),
			wasShutdownIntentional: () => true,
			getExitedAt: () => undefined,
		});
		const { clients } = (
			service as unknown as { state: { clients: Map<string, unknown> } }
		).state;
		const key = `${RustServer.id}:${normalizeMapKey(B)}`;
		clients.set(key, client(false));
		const pending = touch();
		await held.first;
		const replacement = client(true);
		clients.set(key, replacement);
		held.release();
		expect((await pending)?.client).toBe(replacement);
		expect(clients.get(key)).toBe(replacement);
		expect(spawn).not.toHaveBeenCalled();
	});
	it("bounds a held SDK load and retries on the next owning turn", async () => {
		// Recurrence F1: a pending host import retained the root's in-flight start.
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		saved(B, true);
		setProjectTrustState("trusted");
		let release!: (value: typeof sdk) => void;
		const held = new Promise<typeof sdk>((resolve) => {
			release = resolve;
		});
		const load = vi.fn().mockReturnValueOnce(held).mockResolvedValue(sdk);
		setHostProjectTrustLoader(load);
		const { touch, spawn } = setup();
		await runWithTurnContext("held-5469", async () => {
			beginTurnContext("held-5469");
			let settled = false;
			const first = touch().then(() => {
				settled = true;
			});
			await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
			await vi.advanceTimersByTimeAsync(500);
			const bounded = settled;
			// Release even on the old implementation so a red cannot strand teardown.
			release(sdk);
			await first;
			expect(bounded).toBe(true);
			expect(spawn).not.toHaveBeenCalled();
			await flushLatencyLog();
			const { rows, skipped } = readNdjsonRows(getLatencyLogPath());
			expect(skipped).toBe(0);
			expect(
				rows.some(
					(row) =>
						row.phase === "degradation_ledger" &&
						row.filePath === `adopted-trust:${B}` &&
						(row.metadata as { kind?: unknown })?.kind ===
							"lsp-registry-decision",
				),
			).toBe(true);
			beginTurnContext("held-5469");
			await touch();
			expect(load).toHaveBeenCalledTimes(2);
			expect(spawn).toHaveBeenCalledTimes(1);
		});
	});

	it("retires a held SDK load before shutdown joins starts", async () => {
		// Recurrence F1: shutdown and generation handoff waited for host import.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		saved(B, true);
		setProjectTrustState("trusted");
		let release!: (value: typeof sdk) => void;
		const held = new Promise<typeof sdk>((resolve) => {
			release = resolve;
		});
		const load = vi.fn().mockReturnValueOnce(held).mockResolvedValue(sdk);
		setHostProjectTrustLoader(load);
		const { service, touch, spawn } = setup();
		const first = touch();
		await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
		let retired = false;
		const stop = service.shutdown().then(() => {
			retired = true;
		});
		await vi.advanceTimersByTimeAsync(0);
		const abandoned = retired;
		// The singleton passes this same teardown promise to its successor.
		const replacement = new LSPService(stop, A);
		services.push(replacement);
		const next = replacement.getClientForFile(path.join(B, "main.rs"));
		await vi.advanceTimersByTimeAsync(0);
		const replacementStarted = spawn.mock.calls.length;
		release(sdk);
		await Promise.all([first, stop, next]);
		expect(abandoned).toBe(true);
		expect(replacementStarted).toBe(1);
		expect(load).toHaveBeenCalledTimes(2);
		expect(spawn).toHaveBeenCalledTimes(1);
	});

	it("detached diagnostics rereads saved trust after the host turn changes", async () => {
		// Recurrence F2: direct tool calls retained a refusal under turn:0 forever.
		resources();
		saved(B, false);
		setProjectTrustState("trusted");
		const load = vi.fn(async () => sdk);
		setHostProjectTrustLoader(load);
		const { service, spawn } = setup();
		const tool = createLspDiagnosticsTool(
			undefined,
			undefined,
			() => service,
			() => false,
		);
		const call = () =>
			tool.execute(
				"detached",
				{ path: path.join(B, "main.rs") },
				undefined,
				undefined,
				{ cwd: A },
			);
		await call();
		expect(spawn).not.toHaveBeenCalled();
		const reads = load.mock.calls.length;
		saved(B, true);
		beginTurnContext("detached-host-5469");
		await call();
		expect(load.mock.calls.length).toBeGreaterThan(reads);
		expect(spawn).toHaveBeenCalled();
	});

	it("admits LSP transport and refuses compiler fallback", () => {
		// Recurrence: #5469 stripped the transport before the registry could answer.
		expect(
			filterGroupsForAdoptedRoot([
				{ mode: "first-success", runnerIds: ["lsp", "cpp-check"] },
			])[0]?.runnerIds,
		).toEqual(["lsp"]);
	});
});
