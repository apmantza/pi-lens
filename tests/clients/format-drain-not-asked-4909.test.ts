/**
 * #4909: a formatter lookup that does not answer in time is "not known", never
 * "no formatter". Before the fix the deferred drain counted such a file as
 * formatted and never tried it again, and in-band a runner-up rewrote the file
 * in another style than the project's.
 */
import { wireBus } from "../../clients/live-bus-emitter.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TRANSIENT_BASE_COOLDOWN_MS } from "../../clients/dispatch/runners/utils/availability-policy.js";

const lookup = vi.hoisted(() => ({
	/** What `which`/`where` answers for a binary; unlisted is absent. */
	verdicts: {} as Record<string, "found" | "stall">,
	ran: [] as string[],
	exit: 0,
}));

// The process boundary only: the PATH lookup and the formatter child.
vi.mock("../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/safe-spawn.js")>()),
	safeSpawnAsync: async (command: string, args: string[]) => {
		if (command === "which" || command === "where") {
			const verdict = lookup.verdicts[args[0] ?? ""];
			if (verdict === "stall")
				return {
					stdout: "",
					stderr: "",
					status: null,
					error: new Error("Process timed out after 5000ms"),
					failure: "timeout",
					spawnFailure: { kind: "timeout" },
				};
			return verdict === "found"
				? { stdout: "/usr/bin/" + args[0] + "\n", stderr: "", status: 0 }
				: { stdout: "", stderr: "", status: 1 };
		}
		lookup.ran.push(path.basename(command));
		return { stdout: "", stderr: "", status: lookup.exit };
	},
}));

import { CacheManager } from "../../clients/cache-manager.js";
import { resetDegradationLedger } from "../../clients/degradation-ledger.js";
import { FormatService } from "../../clients/format-service.js";
import { clearFormatterCache } from "../../clients/formatters.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import { normalizeFilePath } from "../../clients/path-utils.js";
import { type PipelineDeps, runPipeline } from "../../clients/pipeline.js";
import {
	_resetFormatEventsPublishForTests,
	BUS_FORMAT_DONE_EVENT,
} from "../../clients/format-events-publish.js";
import { handleAgentEnd } from "../../clients/runtime-agent-end.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { setupTestEnvironment } from "./test-utils.js";

let env: ReturnType<typeof setupTestEnvironment>;
let runtime: RuntimeCoordinator;
let notices: string[];

beforeEach(() => {
	setProjectTrustState("trusted");
	clearFormatterCache();
	resetDegradationLedger();
	lookup.verdicts = {};
	lookup.ran = [];
	lookup.exit = 0;
	notices = [];
	env = setupTestEnvironment("pi-lens-format-not-asked-");
	runtime = new RuntimeCoordinator();
	runtime.projectRoot = env.tmpDir;
	vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
	vi.useRealTimers();
	resetProjectTrust();
	env.cleanup();
});

function queue(name: string, content: string, config: Record<string, string>) {
	for (const [file, body] of Object.entries(config))
		fs.writeFileSync(path.join(env.tmpDir, file), body);
	const filePath = path.join(env.tmpDir, name);
	fs.writeFileSync(filePath, content);
	runtime.deferMutation(filePath, env.tmpDir, "edit", env.tmpDir, "format");
	return filePath;
}

const rust = () =>
	queue("lib.rs", "fn main() {}\n", {
		"Cargo.toml": "[package]\nname='a'\n",
	});
const ruby = () =>
	queue("app.rb", "puts 1\n", {
		".rubocop.yml": "AllCops:\n  NewCops: enable\n",
		Gemfile: "gem 'standard'\ngem 'rubocop'\n",
	});

const drain = (
	service: Pick<FormatService, "recordRead" | "formatFile"> = new FormatService(
		"format-not-asked",
		true,
	),
	ruffClient?: Record<string, unknown>,
) =>
	handleAgentEnd({
		...(ruffClient && { ruffClient, biomeClient: {} }),
		ctxCwd: env.tmpDir,
		getFlag: (name: string) => name === "no-lsp",
		notify: (msg: string) => notices.push(msg),
		dbg: () => {},
		runtime,
		cacheManager: new CacheManager(false),
		getFormatService: () => service,
	} as unknown as Parameters<typeof handleAgentEnd>[0]);

const NOTICE = /Auto-format did not run on (\S+): the lookup of (.+) did not/;
const notices4909 = () => notices.filter((n) => NOTICE.test(n));

describe("a stalled formatter lookup does not lose the format (#4909)", () => {
	it("does not count the file, tries once more, then says so once", async () => {
		rust();
		lookup.verdicts = { rustfmt: "stall" };

		const first = await drain();
		expect(first?.formatted).toBe(0);
		expect(notices4909()).toEqual([]);

		const second = await drain();
		expect(second?.formatted).toBe(0);
		expect(notices4909()).toEqual([
			"pi-lens: Auto-format did not run on lib.rs: the lookup of rustfmt did not answer in time.",
		]);

		// The retry limit: nothing is left for a third run.
		expect(await drain()).toBeUndefined();
		expect(lookup.ran).toEqual([]);
	});

	it("formats on the retry when the lookup then answers", async () => {
		rust();
		lookup.verdicts = { rustfmt: "stall" };
		await drain();
		vi.setSystemTime(Date.now() + TRANSIENT_BASE_COOLDOWN_MS + 1);
		lookup.verdicts = { rustfmt: "found" };

		const retried = await drain();

		expect(retried?.formatted).toBe(1);
		expect(lookup.ran).toEqual(["rustfmt"]);
		expect(notices4909()).toEqual([]);
	});

	it("does not let the runner-up rewrite the file while the preferred formatter is not known", async () => {
		ruby();
		lookup.verdicts = { rubocop: "stall", standardrb: "found" };

		expect((await drain())?.formatted).toBe(0);
		expect(lookup.ran).toEqual([]);

		vi.setSystemTime(Date.now() + TRANSIENT_BASE_COOLDOWN_MS + 1);
		lookup.verdicts = { rubocop: "found", standardrb: "found" };
		await drain();
		expect(lookup.ran).toEqual(["rubocop"]);
	});

	it("does not call a configured language's stalled formatter missing", async () => {
		rust();
		fs.writeFileSync(
			path.join(env.tmpDir, ".pi-lens.json"),
			JSON.stringify({
				languages: { rust: { format: { formatter: "rustfmt" } } },
			}),
		);
		lookup.verdicts = { rustfmt: "stall" };

		expect((await drain())?.formatted).toBe(0);
		expect((await drain())?.formatted).toBe(0);
		expect(notices4909()).toHaveLength(1);
	});

	it("says in the edit's own reply that an immediate format did not run", async () => {
		const filePath = rust();
		lookup.verdicts = { rustfmt: "stall" };

		const result = await runPipeline(
			{
				filePath,
				cwd: env.tmpDir,
				toolName: "edit",
				autofixMode: "deferred",
				getFlag: (name: string) =>
					name === "no-lsp" || name === "immediate-format",
				dbg: () => {},
			},
			{
				biomeClient: {} as never,
				ruffClient: {} as never,
				getFormatService: () => new FormatService("format-not-asked", true),
				fixedThisTurn: new Set<string>(),
			} as PipelineDeps,
		);

		expect(result.output).toContain(
			"Auto-format did not run on this file: the lookup of rustfmt did not answer in time.",
		);
	});

	it("keeps a truly missing formatter as it was: counted, not retried", async () => {
		rust();

		expect((await drain())?.formatted).toBe(1);
		expect(await drain()).toBeUndefined();
		expect(notices4909()).toEqual([]);
	});
});

// Recurrence (#6884): a formatter that failed and one that had nothing to
// change sent the same `pilens:format:done`, so a listener took both as done.
describe("pilens:format:done names the formatter that did not format", () => {
	let done: { paths: string[]; failed?: object[] }[];
	beforeEach(() => {
		done = [];
		wireBus(() => (name, payload) => {
			if (name === BUS_FORMAT_DONE_EVENT) done.push(payload as never);
		});
	});
	afterEach(() => _resetFormatEventsPublishForTests());

	it.each([
		["fails", { rustfmt: "found" }, 1, expect.any(String)],
		[
			"does not answer the lookup",
			{ rustfmt: "stall" },
			0,
			"its lookup did not answer in time",
		],
	] as const)("when it %s", async (_name, verdicts, exit, reason) => {
		const filePath = rust();
		lookup.verdicts = verdicts;
		lookup.exit = exit;
		await drain();
		expect(done).toHaveLength(1);
		expect(done[0]?.paths).toEqual([]);
		expect(done[0]?.failed).toEqual([
			{ path: normalizeFilePath(filePath), formatter: "rustfmt", reason },
		]);
	});

	it("when its program is gone at the run", async () => {
		const filePath = rust();
		const gone = {
			name: "rustfmt",
			success: true,
			changed: false,
			outcome: "unavailable" as const,
			error: "rustfmt: formatter executable not found",
		};
		await drain({
			recordRead: () => {},
			formatFile: async () => ({
				filePath,
				formatters: [gone],
				anyChanged: false,
				allSucceeded: true,
			}),
		});
		expect(done[0]?.failed).toEqual([
			{
				path: normalizeFilePath(filePath),
				formatter: "rustfmt",
				reason: gone.error,
			},
		]);
	});

	// Recurrence (#6889 r3): an autofix that threw was listed here with no
	// formatter, which says that the format step failed.
	it("does not list an autofix that failed", async () => {
		const filePath = queue("a.py", "x = 1\n", { "ruff.toml": "" });
		runtime.deferMutation(filePath, env.tmpDir, "edit", env.tmpDir, "autofix");
		const ruff = {
			name: "ruff",
			success: true,
			changed: false,
			outcome: "unchanged" as const,
		};
		const summary = await drain(
			{
				recordRead: () => {},
				formatFile: async () => ({
					filePath,
					formatters: [ruff],
					anyChanged: false,
					allSucceeded: true,
				}),
			},
			{
				isPythonFile: () => true,
				resolveCommandForFile: async () => {
					throw new Error("the fixer crashed");
				},
			},
		);
		expect(summary?.failed).toEqual([
			{ filePath, errors: [{ reason: "the fixer crashed" }] },
		]);
		expect(done).toHaveLength(1);
		expect(done[0]).not.toHaveProperty("failed");
	});

	it("carries no list when the formatter ran", async () => {
		rust();
		lookup.verdicts = { rustfmt: "found" };
		await drain();
		expect(done).toHaveLength(1);
		expect(done[0]).not.toHaveProperty("failed");
	});
});
