import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	collectSettledLateAnswers,
	LATE_AUX_SETTLE_BOUND_MS,
} from "../../clients/late-answer-drain.js";
import {
	markPendingAuxiliaryCoverage,
	markPendingLatePrimaryCoverage,
	resetPendingAuxiliaryCoverage,
	peekPendingLatePrimaryCoverage,
	drainPendingAuxiliaryCoverage,
} from "../../clients/lsp/pending-aux-coverage.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import { setupTestEnvironment } from "./test-utils.js";
import { resetBoundedTelemetry } from "../../clients/bounded-telemetry.js";
import { resetDegradationLedger } from "../../clients/degradation-ledger.js";
import {
	flushLatencyLog,
	getLatencyLogPath,
} from "../../clients/latency-logger.js";
import { readNdjsonRows } from "../support/ndjson-rows.js";

beforeEach(() => {
	vi.stubEnv("PI_LENS_TEST_MODE", "0");
	resetPendingAuxiliaryCoverage();
	resetBoundedTelemetry();
	resetDegradationLedger();
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	resetPendingAuxiliaryCoverage();
});

function fixture() {
	const env = setupTestEnvironment("pi-lens-settle-drain");
	const file = path.join(env.tmpDir, "code.py");
	fs.writeFileSync(file, "value = 1\n");
	const past = new Date(Date.now() - 10_000);
	fs.utimesSync(file, past, past);
	return { file, cwd: env.tmpDir, signal: undefined, isCurrent: () => true };
}

async function gaps() {
	await flushLatencyLog();
	const read = readNdjsonRows(getLatencyLogPath());
	expect(read.skipped).toBe(0);
	return read.rows.filter(
		(r) =>
			r.phase === "lsp_scanner_coverage_gap" &&
			String((r.metadata as any)?.identity).startsWith("settle:"),
	);
}

describe("settlement late-answer drain", () => {
	it("pins the measured bound to all 66 raw extraction rows", () => {
		const read = readNdjsonRows(
			fileURLToPath(
				new URL(
					"../fixtures/lsp-ux/late-aux-latency-6369.jsonl",
					import.meta.url,
				),
			),
		);
		expect(read.skipped).toBe(0);
		expect(read.rows).toHaveLength(66);
		const samples = read.rows
			.flatMap((r) => (r.metadata as any).outcomes)
			.filter((o) => o.serverId === "opengrep" && o.outcome === "answered")
			.map((o) => o.elapsedSinceNotifyMs)
			.sort((a, b) => a - b);
		expect(samples).toHaveLength(46);
		expect(samples[Math.floor(samples.length * 0.95)]).toBe(2482);
		expect(samples.at(-1)).toBe(2502);
		expect(LATE_AUX_SETTLE_BOUND_MS).toBe(3000);
		expect(LATE_AUX_SETTLE_BOUND_MS - samples.at(-1)).toBeGreaterThan(250);
	});
	it("takes no primary pair and does no probe without an auxiliary", async () => {
		const args = fixture();

		await installLspServiceDouble(null);
		markPendingLatePrimaryCoverage(args.file, ["pyright"], Date.now() - 2000);
		const before = peekPendingLatePrimaryCoverage();
		expect(await collectSettledLateAnswers(args)).toBeUndefined();
		expect(peekPendingLatePrimaryCoverage()).toEqual(before);
	});
	it("records one gap per server per session at the bound, with an unattributed reason", async () => {
		const args = fixture();
		vi.useFakeTimers();
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([
					[
						"opengrep",
						{ diags: [], answerRecoveryOwed: false, unattributed: true },
					],
				]),
		});
		const before = (await gaps()).length;
		for (let round = 0; round < 2; round++) {
			markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 2000);
			markPendingAuxiliaryCoverage(
				args.file + ".other",
				["opengrep"],
				Date.now() - 2000,
			);
			let finished = false;
			const result = collectSettledLateAnswers(args).then((value) => {
				finished = true;
				return value;
			});
			await vi.advanceTimersByTimeAsync(LATE_AUX_SETTLE_BOUND_MS - 1);
			expect(finished).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(await result).toBeUndefined();
		}
		const rows = (await gaps()).slice(before);
		expect(rows).toHaveLength(1);
		expect((rows[0]!.metadata as any).reason).toBe(
			"late-auxiliary-unattributed-publication-at-settle-bound",
		);
		expect(drainPendingAuxiliaryCoverage()).toEqual([]);
	});
	it("keeps no-publication gaps distinct from unattributed answers", async () => {
		const args = fixture();
		vi.useFakeTimers();
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([["opengrep", { diags: [], answerRecoveryOwed: false }]]),
		});
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 2000);
		const before = (await gaps()).length;
		const result = collectSettledLateAnswers(args);
		await vi.advanceTimersByTimeAsync(3000);
		expect(await result).toBeUndefined();
		const rows = (await gaps()).slice(before);
		expect(rows).toHaveLength(1);
		expect((rows[0]!.metadata as any).reason).toBe(
			"late-auxiliary-no-current-answer-at-settle-bound",
		);
	});
	it("a wedged probe spends one shared bound across all pending pairs", async () => {
		const args = fixture();
		vi.useFakeTimers();
		const probe = vi.fn(() => new Promise<Map<string, never>>(() => {}));
		await installLspServiceDouble({ readCachedDiagnosticsForServers: probe });
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 2000);
		markPendingAuxiliaryCoverage(
			args.file + ".other",
			["opengrep"],
			Date.now() - 2000,
		);
		const result = collectSettledLateAnswers(args);
		await vi.advanceTimersByTimeAsync(3000);
		expect(await result).toBeUndefined();
		expect(probe).toHaveBeenCalledTimes(1);
	});

	it("a stale publication is not delivered and leaves a current-answer gap", async () => {
		const args = fixture();
		vi.useFakeTimers();
		fs.utimesSync(args.file, new Date(), new Date());
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () =>
				new Map([
					[
						"opengrep",
						{
							diags: [
								{
									range: {
										start: { line: 0, character: 0 },
										end: { line: 0, character: 4 },
									},
									message: "stale must not deliver",
									severity: 2,
									code: "rule-x",
									source: "opengrep",
								},
							],
							publishedAt: Date.now(),
							answerRecoveryOwed: false,
						},
					],
				]),
		});
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 5000);
		const before = (await gaps()).length;
		const result = collectSettledLateAnswers(args);
		await vi.advanceTimersByTimeAsync(3000);
		expect(await result).toBeUndefined();
		expect((await gaps()).slice(before)).toHaveLength(1);
	});

	it("a clean publication adds no entry and stops polling", async () => {
		const args = fixture();
		const probe = vi.fn(
			async () =>
				new Map([
					[
						"opengrep",
						{ diags: [], answerRecoveryOwed: false, publishedAt: Date.now() },
					],
				]),
		);
		await installLspServiceDouble({ readCachedDiagnosticsForServers: probe });
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 2000);
		expect(await collectSettledLateAnswers(args)).toBeUndefined();
		expect(probe).toHaveBeenCalledTimes(1);
	});
	it("abort and session replacement discard an answer after the probe await", async () => {
		const args = fixture();
		const controller = new AbortController();
		let current = true;
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () => {
				controller.abort();
				current = false;
				return new Map([
					[
						"opengrep",
						{
							diags: [
								{
									range: {
										start: { line: 0, character: 0 },
										end: { line: 0, character: 4 },
									},
									message: "must not deliver",
									severity: 2,
									code: "rule-x",
									source: "opengrep",
								},
							],
							publishedAt: Date.now(),
							answerRecoveryOwed: false,
						},
					],
				]);
			},
		});
		markPendingAuxiliaryCoverage(args.file, ["opengrep"], Date.now() - 2000);
		expect(
			await collectSettledLateAnswers({
				...args,
				signal: controller.signal,
				isCurrent: () => current,
			}),
		).toBeUndefined();
	});
});
