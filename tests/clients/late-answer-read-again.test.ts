/**
 * #6094 step 2: two servers owe an answer about one file, and the second one
 * answers while the first is asked. Only the two server processes are
 * simulated.
 *
 * Recurrence it prevents: a reader read the clients once, asked one server for
 * up to 750 ms, and judged the other by what it held before the ask, so the
 * commit gate passed an error the client already had.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { CacheManager } from "../../clients/cache-manager.js";
import { evaluateGitGuard } from "../../clients/git-guard.js";
import { absorbLatePrimaryBlockers } from "../../clients/late-answer-drain.js";
import { _setServersForFileForTests } from "../../clients/lsp/config.js";
import { getLSPService, resetLSPService } from "../../clients/lsp/index.js";
import {
	peekLatePrimaryPairsToSettle,
	resetPendingAuxiliaryCoverage,
} from "../../clients/lsp/pending-aux-coverage.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { type Peer, simSpawn } from "../support/sim-lsp-server.js";
import { setupTestEnvironment } from "./test-utils.js";

const SESSION = "read-again-6094";

beforeEach(() => {
	vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "250");
});
afterEach(() => {
	vi.unstubAllEnvs();
	_setServersForFileForTests(undefined);
	resetPendingAuxiliaryCoverage();
});
afterAll(() => resetLSPService());

it("an answer that arrives while another server is asked is read", async () => {
	const env = setupTestEnvironment("pi-lens-late-read-again");
	const file = path.join(env.tmpDir, "code.sim");
	const runtime = new RuntimeCoordinator();
	runtime.setTelemetryIdentity({ sessionId: SESSION });
	runtime.beginTurn();
	const service = getLSPService();

	let linter: { peer: Peer; uri: string } | undefined;
	let asks = 0;
	/** Set once the edit is over: the next pull is the commit gate's ask. */
	let lateAsk: (() => Promise<void>) | undefined;
	let releasePulls = () => {};
	const closed = new Promise<void>((resolve) => {
		releasePulls = resolve;
	});
	const asked = simSpawn(() => {}, {
		onPull: async () => {
			if (!lateAsk) await closed;
			else {
				asks += 1;
				await lateAsk();
			}
			return [];
		},
	});
	const silent = simSpawn((peer, uri) => {
		linter = { peer, uri };
	});
	const entry = (id: string, role: "language" | "auxiliary") => ({
		id,
		name: id,
		extensions: [".sim"],
		idleEviction: "resident" as const,
		role,
		root: async () => env.tmpDir,
		spawn: (id === "asked" ? asked : silent).spawn,
	});
	_setServersForFileForTests(() => [
		entry("asked", "language"),
		entry("linter", "auxiliary"),
	]);
	const read = async () =>
		(
			await service.readCachedDiagnosticsForServers(file, new Set(["linter"]))
		).get("linter");
	try {
		const content = "one\n";
		fs.writeFileSync(file, content);
		await service.touchFile(file, content, {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "with-auxiliary",
			auxiliaryServerIds: ["linter"],
			source: "dispatch",
			sessionId: SESSION,
		});
		expect(
			peekLatePrimaryPairsToSettle(true)
				.map((pair) => pair.serverId)
				.sort(),
		).toEqual(["asked", "linter"]);
		lateAsk = async () => {
			await linter!.peer.sendNotification("textDocument/publishDiagnostics", {
				uri: linter!.uri,
				diagnostics: [
					{
						range: {
							start: { line: 0, character: 0 },
							end: { line: 0, character: 3 },
						},
						severity: 1,
						message: "linter-error",
					},
				],
			});
			while (!(await read())?.diags.length)
				await new Promise((resolve) => setTimeout(resolve, 5));
		};

		await absorbLatePrimaryBlockers(runtime, env.tmpDir, SESSION);

		expect(asks).toBe(1);
		expect(
			evaluateGitGuard(runtime, new CacheManager(false), env.tmpDir).block,
		).toBe(true);
	} finally {
		releasePulls();
		asked.kill();
		silent.kill();
		asked.dispose();
		silent.dispose();
		env.cleanup();
	}
}, 30_000);
