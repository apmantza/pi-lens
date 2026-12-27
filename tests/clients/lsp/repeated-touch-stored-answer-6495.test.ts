/**
 * #6495: a repeated touch of the same text sends nothing to a helper, so the
 * helper's stored answer is the answer. Real `LSPService.touchFile`, the real
 * opengrep server row and the real client; only the server process is a
 * double, an in-process JSON-RPC peer over two pipes.
 */

import { resolveOpengrepConfig } from "../../../clients/opengrep-config.js";
import { noteWorkspaceFileCreated } from "../../../clients/lsp/workspace-diagnostics-session.js";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	createMessageConnection,
	StreamMessageReader,
	StreamMessageWriter,
} from "vscode-jsonrpc/node";

const race = vi.hoisted(() => {
	process.env.PI_LENS_LSP_TOUCH_DEBOUNCE_MS = "60000";
	return { beforeStat: undefined as ((file: unknown) => void) | undefined };
});

// The host filesystem, unchanged, with one seam: a test changes a file between
// the rule resolution that finds it and the stat that dates it.
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		statSync: ((file, options) => {
			race.beforeStat?.(file);
			return actual.statSync(file, options);
		}) as typeof actual.statSync,
	};
});

import { createLSPClient } from "../../../clients/lsp/client.js";
import {
	_setServersForFileForTests,
	resetLSPConfigStateForTests,
} from "../../../clients/lsp/config.js";
import { LSPService } from "../../../clients/lsp/index.js";
import { OpengrepServer } from "../../../clients/lsp/server.js";
import {
	clearLatencyLog,
	flushLatencyLog,
	getLatencyLogPath,
} from "../../../clients/latency-logger.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { readNdjsonRows } from "../../support/ndjson-rows.js";
import { setupTestEnvironment } from "../test-utils.js";

const FINDING = {
	range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
	severity: 1 as const,
	code: "rule-6495",
	message: "no eval",
};
const V1 = "eval(a)\n";
const V2 = "export const v = 2;\n";

let env: ReturnType<typeof setupTestEnvironment>;
let service: LSPService;
const peers: Array<() => void> = [];

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-6495-");
	service = new LSPService(undefined, env.tmpDir);
	_setServersForFileForTests(() => [OpengrepServer]);
});

afterEach(async () => {
	race.beforeStat = undefined;
	vi.unstubAllEnvs();
	delete process.env.PI_LENS_LATE_AUX_REARM_TTL_MS;
	await service.shutdown().catch(() => {});
	for (const close of peers.splice(0)) close();
	resetLSPConfigStateForTests();
	env.cleanup();
});

afterAll(() => {
	delete process.env.PI_LENS_LSP_TOUCH_DEBOUNCE_MS;
});

/** A real opengrep client whose server is this function: it answers the
 *  handshake and publishes when the test says. */
async function arm(traits: { resendRecheck?: "rechecks" } = {}) {
	const server = { ...OpengrepServer, ...traits };
	_setServersForFileForTests(() => [server]);
	const file = path.join(env.tmpDir, "src", "a.ts");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const root = (await (
		service as unknown as {
			clientRegistry: {
				resolveServerRoot: (
					server: typeof OpengrepServer,
					target: string,
				) => Promise<string>;
			};
		}
	).clientRegistry.resolveServerRoot(OpengrepServer, file)) as string;
	const toServer = new PassThrough();
	const toClient = new PassThrough();
	const peer = createMessageConnection(
		new StreamMessageReader(toServer),
		new StreamMessageWriter(toClient),
	);
	peer.onRequest("initialize", () => ({
		capabilities: { textDocumentSync: 1 },
	}));
	peer.onRequest("shutdown", () => null);
	peer.listen();
	peers.push(() => peer.dispose());
	const child = Object.assign(new EventEmitter(), {
		killed: false,
		exitCode: null as number | null,
		kill: () => true,
	});
	peer.onNotification("exit", () => {
		child.exitCode = 0;
		child.emit("exit", 0, null);
	});
	const client = await createLSPClient({
		serverId: "opengrep",
		root,
		role: "auxiliary",
		deviations: OpengrepServer.deviations,
		// What the registry passes: the rules resolved at this start.
		initialization: {
			scan: {
				configuration: [
					resolveOpengrepConfig(root, { enabled: true }).configArg,
				],
				onlyGitDirty: false,
				jobs: 16,
			},
		},
		process: {
			process: child,
			stdin: toServer,
			stdout: toClient,
			stderr: new PassThrough(),
			pid: 0,
		} as never,
	});
	// opengrep holds its empty publications until its rules are loaded (#4764).
	await peer.sendNotification("semgrep/rulesRefreshed");
	(
		service as unknown as { state: { clients: Map<string, unknown> } }
	).state.clients.set("opengrep:" + normalizeMapKey(root), client);
	// Every wait ends at once: what is asked is whether the touch waited, and
	// the publications are sent by hand.
	const wait = vi
		.spyOn(client, "waitForDiagnostics")
		.mockResolvedValue(undefined);
	return {
		wait,
		file,
		client,
		service,
		/** opengrep reloaded its rules: it republishes, so an answer is owed. */
		async rulesRefreshed() {
			await peer.sendNotification("semgrep/rulesRefreshed");
			await peer.sendRequest("workspace/configuration", { items: [] });
		},
		/** A publication the client has read and still holds in its debounce. */
		async publishUnsettled(diagnostics: unknown[]) {
			await peer.sendNotification("textDocument/publishDiagnostics", {
				uri: pathToFileURL(file).href,
				diagnostics,
			});
			await peer.sendRequest("workspace/configuration", { items: [] });
		},
		/** A version-less publication, stored: the client has read it once it
		 *  answers the request that follows it on the same stream, and its
		 *  debounce timer is then run. */
		async publish(diagnostics: unknown[], version?: number) {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				await peer.sendNotification("textDocument/publishDiagnostics", {
					uri: pathToFileURL(file).href,
					diagnostics,
					...(version !== undefined && { version }),
				});
				await peer.sendRequest("workspace/configuration", { items: [] });
				await vi.advanceTimersByTimeAsync(300);
			} finally {
				vi.useRealTimers();
			}
		},
		async touch(
			content: string,
			options: { resend?: boolean; scope?: "all" } = {},
		) {
			fs.writeFileSync(file, content);
			const result = await service.touchFile(file, content, {
				clientScope: options.scope ?? "with-auxiliary",
				auxiliaryServerIds: ["opengrep"],
				collectDiagnostics: true,
				diagnostics: "document",
				...(options.resend === true && { resendUnchanged: true }),
			});
			return {
				confirmation: result?.confirmation,
				unconfirmed: result?.unconfirmedServerIds ?? [],
				messages: (result?.diags ?? []).map((d) => d.message),
			};
		},
	};
}

/** Runs `change` until the file's change time is past the server start: the
 *  kernel stamps files with a clock a few milliseconds coarse. */
function changeAfterStart(
	scanner: Awaited<ReturnType<typeof arm>>,
	file: string,
	change: () => void,
) {
	const startedAt = scanner.client.getSentContent?.(scanner.file)
		?.clientStartedAtMs as number;
	do change();
	while (fs.statSync(file).ctimeMs <= startedAt);
}

describe("#6495 a repeated touch of the same text", () => {
	// Recurrence #6495: the second touch waited its budget and reported the
	// stored clean answer as partial.
	it("confirms the stored empty answer without waiting", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const scanner = await arm();
		await scanner.touch(V1);
		await scanner.publish([]);
		scanner.wait.mockClear();
		clearLatencyLog();

		expect(await scanner.touch(V1)).toEqual({
			confirmation: "confirmed",
			unconfirmed: [],
			messages: [],
		});
		expect(scanner.wait).not.toHaveBeenCalled();
		await flushLatencyLog();
		const outcomes = readNdjsonRows(getLatencyLogPath()).rows.flatMap(
			(row: any) =>
				row.phase === "lsp_aux_wait_outcome" ? row.metadata.outcomes : [],
		);
		expect(outcomes.map((o: any) => o.outcome)).toEqual(["answered"]);
	});

	// Recurrence #6495: the stored finding was listed as unconfirmed.
	it("confirms the stored finding without waiting", async () => {
		const scanner = await arm();
		await scanner.touch(V1);
		await scanner.publish([FINDING]);
		scanner.wait.mockClear();

		expect(await scanner.touch(V1)).toEqual({
			confirmation: "confirmed",
			unconfirmed: [],
			messages: ["no eval"],
		});
		expect(scanner.wait).not.toHaveBeenCalled();
	});

	// Recurrence: a stored-answer rule that confirms silence (#1493).
	it("keeps a helper that never answered partial, and waits for it", async () => {
		const scanner = await arm();
		await scanner.touch(V1);
		scanner.wait.mockClear();

		const second = await scanner.touch(V1);
		expect(second.confirmation).toBe("partial");
		expect(second.unconfirmed).toEqual(["opengrep"]);
		expect(scanner.wait).toHaveBeenCalledTimes(1);
	});

	// Recurrence #6041: an older text's late version-less answer read as the
	// newer text's.
	it("keeps a late answer for older text partial", async () => {
		const scanner = await arm();
		await scanner.touch(V1);
		await scanner.touch(V2);
		await scanner.publish([]);
		scanner.wait.mockClear();

		const again = await scanner.touch(V2);
		expect(again.confirmation).toBe("partial");
		expect(scanner.wait).toHaveBeenCalledTimes(1);
	});

	// Recurrence: a surplus publication while two sends are owed (opengrep
	// answers an earlier send twice) balances the count; it stays unattributed.
	it("keeps a surplus publication partial", async () => {
		const scanner = await arm();
		await scanner.touch(V1);
		await scanner.touch(V2);
		await scanner.publish([FINDING]);
		await scanner.publish([FINDING]);
		scanner.wait.mockClear();

		expect((await scanner.touch(V2)).confirmation).toBe("partial");
	});

	// Recurrence: after the late bound the ledger presumes the older answer
	// lost, so a scan that ends later reads as the newer text's answer.
	it("keeps an answer paired past the late bound partial until a clean send", async () => {
		// Any later send is past a zero bound: a touch takes over 1 ms.
		process.env.PI_LENS_LATE_AUX_REARM_TTL_MS = "0";
		const scanner = await arm();
		await scanner.touch(V1);
		await scanner.touch(V2);
		await scanner.publish([]);
		scanner.wait.mockClear();

		// Recurrence (#6417): it names no bytes either, so it drops no recorded row.
		const late = await scanner.service.readCachedDiagnosticsForServers(
			scanner.file,
			new Set(["opengrep"]),
		);
		expect(late.get("opengrep")).toMatchObject({ diags: [] });
		expect(late.get("opengrep")?.aboutHash).toBeUndefined();
		expect((await scanner.touch(V2)).confirmation).toBe("partial");
		// A send made while nothing is owed pairs soundly again.
		await scanner.touch(V1);
		await scanner.publish([]);
		expect((await scanner.touch(V1)).confirmation).toBe("confirmed");
	});

	// Recurrence: opengrep loads its rules once per server start, so an answer
	// from before a rule-file edit describes the old rules.
	it("keeps a rule-file edit after the server start partial", async () => {
		const rules = path.join(env.tmpDir, ".opengrep.yml");
		fs.writeFileSync(rules, "rules: []\n");
		const past = new Date(Date.now() - 60_000);
		fs.utimesSync(rules, past, past);
		const scanner = await arm();
		await scanner.touch(V1);
		await scanner.publish([]);
		expect((await scanner.touch(V1)).confirmation).toBe("confirmed");

		changeAfterStart(scanner, rules, () =>
			fs.writeFileSync(rules, "rules: [] # edited\n"),
		);
		scanner.wait.mockClear();
		expect((await scanner.touch(V1)).confirmation).toBe("partial");
		expect(scanner.wait).toHaveBeenCalledTimes(1);
	});

	// Recurrence #6495 r3: `cp -p` or an archive replaced the rules with a file
	// that keeps an older modification time, and the repeat confirmed.
	it("keeps a rule file replaced by an older one partial", async () => {
		const rules = path.join(env.tmpDir, ".opengrep.yml");
		fs.writeFileSync(rules, "rules: []\n");
		const scanner = await arm();
		await scanner.touch(V1);
		await scanner.publish([]);
		expect((await scanner.touch(V1)).confirmation).toBe("confirmed");

		changeAfterStart(scanner, rules, () => {
			const next = path.join(env.tmpDir, "replacement.yml");
			fs.writeFileSync(next, "rules: [] # replaced\n");
			fs.utimesSync(next, new Date(1_000), new Date(1_000));
			fs.renameSync(next, rules);
		});
		expect((await scanner.touch(V1)).confirmation).toBe("partial");
	});

	// Recurrence #6495 r3: a rule file that cannot be stat'd made the touch
	// reject. Resolution skips a path that already fails, so the loop appears
	// after it. POSIX only: Windows needs a privilege to create a symlink.
	it.skipIf(process.platform === "win32")(
		"resolves partial when the rule file turns into a symlink loop",
		async () => {
			const rules = path.join(env.tmpDir, ".opengrep.yml");
			fs.writeFileSync(rules, "rules: []\n");
			const scanner = await arm();
			await scanner.touch(V1);
			await scanner.publish([]);
			let looped = false;
			race.beforeStat = (file) => {
				if (file !== rules) return;
				race.beforeStat = undefined;
				fs.rmSync(rules);
				fs.symlinkSync(rules, rules);
				looped = true;
			};

			expect((await scanner.touch(V1)).confirmation).toBe("partial");
			expect(looped).toBe(true);
		},
	);

	// Recurrence: ast-grep and typos name a version, so the second touch was
	// already confirmed but still waited out its budget.
	it("does not wait for a stored answer bound to the text", async () => {
		const scanner = await arm();
		await scanner.touch(V1);
		await scanner.publish([], 0);
		scanner.wait.mockClear();

		expect((await scanner.touch(V1)).confirmation).toBe("confirmed");
		expect(scanner.wait).not.toHaveBeenCalled();
	});

	// Recurrence: a text that is sent again must be waited for, whatever is
	// stored: only a skipped send has no answer coming.
	it("waits for a resend of text that has a stored answer", async () => {
		const scanner = await arm({ resendRecheck: "rechecks" });
		await scanner.touch(V1);
		await scanner.publish([], 0);
		scanner.wait.mockClear();

		await scanner.touch(V1, { resend: true });
		expect(scanner.wait).toHaveBeenCalledTimes(1);
	});

	// Recurrence: opengrep reloads its rules and republishes; until it does, the
	// stored answer is the old rules'.
	it("keeps the stored answer partial while a rules republish is owed", async () => {
		const scanner = await arm();
		await scanner.touch(V1);
		await scanner.publish([]);
		await scanner.rulesRefreshed();
		scanner.wait.mockClear();

		expect((await scanner.touch(V1)).confirmation).toBe("partial");
		expect(scanner.wait).toHaveBeenCalledTimes(1);
	});

	// Recurrence: another touch sends other text after this one chose to skip,
	// and its answer replaces the stored one before this touch reads it.
	it("refuses a stored answer for text another touch sent meanwhile", async () => {
		const scanner = await arm();
		await scanner.touch(V1);
		await scanner.publish([]);
		const sent = scanner.client.getSentContent?.(scanner.file);
		// The touch reads the backlog only after its skip decision: the other
		// send lands there.
		let skipDecided = false;
		const backlog = scanner.client.getAnswerBacklogForPath?.bind(
			scanner.client,
		);
		vi.spyOn(
			scanner.client as Required<typeof scanner.client>,
			"getAnswerBacklogForPath",
		).mockImplementation((target) => {
			skipDecided = true;
			return backlog!(target);
		});
		vi.spyOn(
			scanner.client as Required<typeof scanner.client>,
			"getSentContent",
		).mockImplementation(() =>
			skipDecided && sent ? { ...sent, hash: "other text" } : sent,
		);

		expect((await scanner.touch(V1)).confirmation).toBe("partial");
	});

	// Recurrence: #6294, a skipped touch replaying an answer the server was
	// about to replace after another file's save.
	it("waits when another file's save landed on the server", async () => {
		const scanner = await arm();
		scanner.wait.mockImplementationOnce(async () => scanner.publish([]));
		await scanner.touch(V1);
		scanner.wait.mockClear();
		noteWorkspaceFileCreated(
			"opengrep",
			scanner.client.root,
			[path.join(env.tmpDir, "src", "other.ts")],
			Date.now(),
			"holders",
		);

		await scanner.touch(V1);
		expect(scanner.wait).toHaveBeenCalledTimes(1);
	});

	// Recurrence #6627: an importer asked 976 ms after the exporter's save had
	// 24 ms for its pull. That save's window is for a server that re-checks by
	// itself; one that is asked has the whole budget from the ask.
	it.each([
		["the rest of the save's window", "push-only", false],
		["its whole budget when it is asked", "pull", true],
	] as const)("gives a server %s", async (_name, mode, whole) => {
		const scanner = await arm();
		scanner.wait.mockImplementationOnce(async () => scanner.publish([]));
		await scanner.touch(V1);
		const budget = scanner.wait.mock.calls[0]?.[1] as number;
		scanner.wait.mockClear();
		vi.spyOn(scanner.client, "getWorkspaceDiagnosticsSupport").mockReturnValue({
			...scanner.client.getWorkspaceDiagnosticsSupport(),
			mode,
		});
		noteWorkspaceFileCreated(
			"opengrep",
			scanner.client.root,
			[path.join(env.tmpDir, "src", "other.ts")],
			Date.now() - budget / 2,
			"holders",
		);

		await scanner.touch(V1);
		const given = scanner.wait.mock.calls[0]?.[1] as number;
		if (whole) expect(given).toBe(budget);
		else expect(given).toBeLessThanOrEqual(budget / 2);
	});

	// Recurrence: #6541, a drift heal's record names the root as
	// `normalizeMapKey` spells it; compared with the client's own spelling
	// (backslashes on Windows) it matched no client, and the touch did not wait.
	it("waits for a save recorded under another spelling of the root", async () => {
		const scanner = await arm();
		scanner.wait.mockImplementationOnce(async () => scanner.publish([]));
		await scanner.touch(V1);
		scanner.wait.mockClear();
		const root = normalizeMapKey(scanner.client.root);
		Object.defineProperty(scanner.client, "root", { value: `${root}/.` });
		noteWorkspaceFileCreated(
			"",
			root,
			[path.join(env.tmpDir, "src", "other.ts")],
			Date.now(),
			"holders",
		);

		await scanner.touch(V1);
		expect(scanner.wait).toHaveBeenCalledTimes(1);
	});

	// Recurrence #6495 F3: the aggregate row, used when no grace wait ran,
	// losing the stored answer.
	it("reports the stored answer on the aggregate outcome row", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const scanner = await arm();
		await scanner.touch(V1, { scope: "all" });
		await scanner.publish([]);
		clearLatencyLog();

		await scanner.touch(V1, { scope: "all" });
		await flushLatencyLog();
		const rows = readNdjsonRows(getLatencyLogPath()).rows.filter(
			(row: any) => row.phase === "lsp_aux_wait_outcome",
		) as any[];
		expect(
			rows.map((row) => [
				row.metadata.waitShape,
				row.metadata.outcomes.map((o: any) => o.outcome),
			]),
		).toEqual([["aggregate", ["answered"]]]);
	});

	// Recurrence #6495 F1: the stored answer confirmed while a newer
	// publication sat in the client's debounce. The real wait, not the stub.
	it("waits for a publication still in the debounce", async () => {
		const scanner = await arm();
		await scanner.touch(V1);
		await scanner.publish([]);
		await scanner.rulesRefreshed();
		scanner.wait.mockRestore();
		await scanner.publishUnsettled([FINDING]);

		expect(await scanner.touch(V1)).toEqual({
			confirmation: "confirmed",
			unconfirmed: [],
			messages: [FINDING.message],
		});
	});

	// Recurrence #6294 on the helper path: a save that landed while this
	// touch ran was read from a snapshot taken before it.
	it("waits when another file's save lands during the touch", async () => {
		const scanner = await arm();
		await scanner.touch(V1);
		await scanner.publish([]);
		scanner.wait.mockClear();
		// The client's backlog is read after the send decision and before the
		// wait is judged: the other file's save lands there.
		const backlog = scanner.client.getAnswerBacklogForPath?.bind(
			scanner.client,
		);
		vi.spyOn(
			scanner.client as Required<typeof scanner.client>,
			"getAnswerBacklogForPath",
		).mockImplementationOnce((target) => {
			noteWorkspaceFileCreated(
				"opengrep",
				scanner.client.root,
				[path.join(env.tmpDir, "src", "other.ts")],
				Date.now(),
				"holders",
			);
			return backlog!(target);
		});

		await scanner.touch(V1);
		expect(scanner.wait).toHaveBeenCalledTimes(1);
	});

	// Recurrence #6495 F2: a rule file removed after the start, and a server
	// started with another configuration, still confirmed.
	it.each([
		["a deleted rule file", "delete"],
		["another configuration now", "other"],
		["an unknown started configuration", "unknown"],
	])("keeps %s partial", async (_name, change) => {
		const ruleFile = path.join(env.tmpDir, ".opengrep.yml");
		fs.writeFileSync(ruleFile, "rules: []\n");
		fs.utimesSync(ruleFile, new Date(1_000), new Date(1_000));
		const scanner = await arm();
		await scanner.touch(V1);
		await scanner.publish([]);
		if (change === "delete") fs.rmSync(ruleFile);
		if (change === "other")
			fs.renameSync(ruleFile, path.join(env.tmpDir, ".semgrep.yml"));
		if (change === "unknown") delete scanner.client.initialization;

		expect((await scanner.touch(V1)).confirmation).toBe("partial");
	});

	// Recurrence: the stored-answer rule leaking into a sent touch's row.
	it("leaves a sent touch's outcome row as it was", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		const scanner = await arm();
		clearLatencyLog();
		scanner.wait.mockImplementationOnce(async () => scanner.publish([]));

		await scanner.touch(V1);
		await flushLatencyLog();
		const outcomes = readNdjsonRows(getLatencyLogPath()).rows.flatMap(
			(row: any) =>
				row.phase === "lsp_aux_wait_outcome" ? row.metadata.outcomes : [],
		);
		expect(
			outcomes.map((o: any) => [o.outcome, o.publishedThisContent]),
		).toEqual([["answered", false]]);
	});
});
