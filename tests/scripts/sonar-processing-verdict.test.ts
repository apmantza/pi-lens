// #6266: scripts/sonar-processing-verdict.mjs waits for SonarCloud's Compute
// Engine processing task after the scan. Master run 50022557321 printed
// ANALYSIS SUCCESSFUL / EXECUTION SUCCESS and stayed green while task
// AaKDckat8NMy3slmGa-9 FAILED ("The new code period couldn't be resolved").
// The script passes SUCCESS whatever the advisory quality gate says, fails
// FAILED/CANCELED and fails closed on errors, unknown statuses and the timeout.
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

type VerdictModule =
	typeof import("../../scripts/sonar-processing-verdict.mjs");
let cached: VerdictModule | undefined;
async function load() {
	cached ??= await import("../../scripts/sonar-processing-verdict.mjs");
	return cached;
}

const FIXTURES = resolve(
	import.meta.dirname,
	"../fixtures/sonar-processing-verdict",
);
const readFixture = (name: string) =>
	readFileSync(resolve(FIXTURES, name), "utf8");
const failedReport = readFixture("report-task-failed.txt");
const successReport = readFixture("report-task-success.txt");
const taskFailed = JSON.parse(readFixture("task-failed.json")) as {
	task: { id: string };
};
const taskSuccess = JSON.parse(readFixture("task-success.json")) as {
	task: { id: string };
};
const taskCanceled = JSON.parse(readFixture("task-canceled.json")) as {
	task: { id: string };
};

const workdirs: string[] = [];
afterEach(() => {
	for (const dir of workdirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function reportTaskDir(text: string): string {
	const root = mkdtempSync(join(tmpdir(), "pi-lens-sonar-verdict-"));
	workdirs.push(root);
	mkdirSync(join(root, ".scannerwork"), { recursive: true });
	writeFileSync(join(root, ".scannerwork", "report-task.txt"), text);
	return root;
}

function jsonResponse(body: unknown, init: ResponseInit = {}) {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { "content-type": "application/json" },
		...init,
	});
}

function scriptedFetch(responses: Array<Response | Error>) {
	const calls: Array<{ url: string; init?: RequestInit }> = [];
	const fetchImpl = (async (
		url: string | URL | Request,
		init?: RequestInit,
	) => {
		calls.push({ url: String(url), init });
		const next = responses.shift();
		if (!next) throw new Error("unexpected request");
		if (next instanceof Error) throw next;
		return next;
	}) as typeof fetch;
	return { fetchImpl, calls };
}

async function run({
	report,
	env = { SONAR_TOKEN: "test-token" },
	responses,
}: {
	report: string;
	env?: NodeJS.ProcessEnv;
	responses: Array<Response | Error>;
}) {
	const { runProcessingVerdict } = await load();
	const { fetchImpl, calls } = scriptedFetch(responses);
	const logs: string[] = [];
	const errors: string[] = [];
	const code = await runProcessingVerdict({
		cwd: reportTaskDir(report),
		env,
		fetchImpl,
		log: (line) => logs.push(line),
		errorLog: (line) => errors.push(line),
	});
	return { code, logs, errors, calls };
}

describe("sonar-processing-verdict (#6266)", () => {
	// Recurrence: run 50022557321's scanner exited 0 on a FAILED processing task.
	it("fails on the real FAILED task with its errorMessage on one line", async () => {
		const result = await run({
			report: failedReport,
			responses: [jsonResponse(taskFailed)],
		});
		expect(result.code).toBe(1);
		expect(result.logs).toEqual([]);
		expect(result.errors).toEqual([
			`::error::sonar-processing-verdict: CE task ${taskFailed.task.id} FAILED: The new code period couldn't be resolved`,
		]);
		expect(result.calls).toHaveLength(1);
		expect(result.calls[0].url).toBe(
			`https://sonarcloud.io/api/ce/task?id=${taskFailed.task.id}`,
		);
		const headers = result.calls[0].init?.headers as Record<string, string>;
		expect(headers.authorization).toBe("Bearer test-token");
		expect(headers.accept).toBe("application/json");
	});

	// Recurrence: sonar.qualitygate.wait also fails the scanner on a red gate,
	// which this advisory workflow must not do.
	it("passes the real SUCCESS task without reading the advisory quality gate", async () => {
		const result = await run({
			report: successReport,
			env: {
				SONAR_TOKEN: "test-token",
				SONAR_API_BASE_URL: "http://127.0.0.1:9",
			},
			responses: [
				jsonResponse(taskSuccess),
				jsonResponse({ projectStatus: { status: "ERROR", conditions: [] } }),
			],
		});
		expect(result.code).toBe(0);
		expect(result.errors).toEqual([]);
		expect(result.logs).toEqual([
			`sonar-processing-verdict: CE task ${taskSuccess.task.id} SUCCESS (quality gate is advisory and not checked)`,
		]);
		expect(result.calls).toHaveLength(1);
		expect(result.calls[0].url).toBe(
			`http://127.0.0.1:9/ce/task?id=${taskSuccess.task.id}`,
		);
	});

	it("fails a CANCELED task on one line", async () => {
		const report = `ceTaskUrl=https://sonarcloud.io/api/ce/task?id=${taskCanceled.task.id}\n`;
		const result = await run({
			report,
			responses: [jsonResponse(taskCanceled)],
		});
		expect(result.code).toBe(1);
		expect(result.errors).toEqual([
			`::error::sonar-processing-verdict: CE task ${taskCanceled.task.id} CANCELED: Task cancelled`,
		]);
	});

	it("flattens control characters from an API errorMessage before logging it", async () => {
		const result = await run({
			report: failedReport,
			responses: [
				jsonResponse({
					task: {
						id: taskFailed.task.id,
						status: "FAILED",
						errorMessage:
							"first line\n::error::forged\rsecond\u2028third\u2029fourth\u0007",
					},
				}),
			],
		});
		expect(result.code).toBe(1);
		expect(result.errors).toEqual([
			`::error::sonar-processing-verdict: CE task ${taskFailed.task.id} FAILED: first line ::error::forged second third fourth `,
		]);
	});

	it("flattens control characters from a SUCCESS task id before logging it", async () => {
		const result = await run({
			report: successReport,
			responses: [
				jsonResponse({
					task: {
						id: "task\n::warning::forged\rid\u2028x\u2029y\u0007",
						status: "SUCCESS",
					},
				}),
			],
		});
		expect(result.code).toBe(0);
		expect(result.errors).toEqual([]);
		expect(result.logs).toEqual([
			"sonar-processing-verdict: CE task task ::warning::forged id x y  SUCCESS (quality gate is advisory and not checked)",
		]);
	});

	it("flattens control characters from a VerdictFailure message before logging it", async () => {
		const result = await run({
			report: failedReport,
			responses: [
				new Error("boom\n::error::forged\rsecond\u2028third\u2029fourth\u0007"),
			],
		});
		expect(result.code).toBe(1);
		expect(result.logs).toEqual([]);
		expect(result.errors).toEqual([
			"::error::sonar-processing-verdict: cannot reach SonarCloud CE task: boom ::error::forged second third fourth ",
		]);
	});

	it("flattens control characters at the default console sinks", async () => {
		const { runProcessingVerdict } = await load();
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const success = scriptedFetch([
				jsonResponse({
					task: { id: "task\n::warning::forged", status: "SUCCESS" },
				}),
			]);
			expect(
				await runProcessingVerdict({
					cwd: reportTaskDir(successReport),
					env: { SONAR_TOKEN: "test-token" },
					fetchImpl: success.fetchImpl,
				}),
			).toBe(0);
			expect(logSpy.mock.calls).toEqual([
				[
					"sonar-processing-verdict: CE task task ::warning::forged SUCCESS (quality gate is advisory and not checked)",
				],
			]);
			const failed = scriptedFetch([
				jsonResponse({
					task: {
						id: taskFailed.task.id,
						status: "FAILED",
						errorMessage: "first\n::error::forged\rsecond\u0007",
					},
				}),
			]);
			expect(
				await runProcessingVerdict({
					cwd: reportTaskDir(failedReport),
					env: { SONAR_TOKEN: "test-token" },
					fetchImpl: failed.fetchImpl,
				}),
			).toBe(1);
			expect(errorSpy.mock.calls).toEqual([
				[
					`::error::sonar-processing-verdict: CE task ${taskFailed.task.id} FAILED: first ::error::forged second `,
				],
			]);
		} finally {
			logSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});

	it("polls PENDING and IN_PROGRESS until a terminal status", async () => {
		const { waitForProcessingTask, POLL_INTERVAL_MS } = await load();
		const sleeps: number[] = [];
		const { fetchImpl, calls } = scriptedFetch([
			jsonResponse({ task: { id: "t1", status: "PENDING" } }),
			jsonResponse({ task: { id: "t1", status: "IN_PROGRESS" } }),
			jsonResponse({ task: { id: "t1", status: "SUCCESS" } }),
		]);
		const result = await waitForProcessingTask({
			taskUrl: "https://example.test/ce/task?id=t1",
			token: "test-token",
			fetchImpl,
			sleepImpl: async (ms) => {
				sleeps.push(ms);
			},
		});
		expect(result.outcome).toBe("success");
		expect(result.task.status).toBe("SUCCESS");
		expect(calls).toHaveLength(3);
		expect(sleeps).toEqual([POLL_INTERVAL_MS, POLL_INTERVAL_MS]);
	});

	it("polls until FAILED and reports the errorMessage", async () => {
		const { waitForProcessingTask } = await load();
		const { fetchImpl, calls } = scriptedFetch([
			jsonResponse({ task: { id: "t1", status: "IN_PROGRESS" } }),
			jsonResponse({
				task: { id: "t1", status: "FAILED", errorMessage: "rejected" },
			}),
		]);
		const result = await waitForProcessingTask({
			taskUrl: "https://example.test/ce/task?id=t1",
			token: "test-token",
			fetchImpl,
			sleepImpl: async () => {},
		});
		expect(result.outcome).toBe("failed");
		expect(result.task.errorMessage).toBe("rejected");
		expect(calls).toHaveLength(2);
	});

	it("fails closed when the poll cap is reached", async () => {
		const { waitForProcessingTask } = await load();
		const sleeps: number[] = [];
		const { fetchImpl, calls } = scriptedFetch(
			Array.from({ length: 10 }, () =>
				jsonResponse({ task: { id: "t1", status: "IN_PROGRESS" } }),
			),
		);
		await expect(
			waitForProcessingTask({
				taskUrl: "https://example.test/ce/task?id=t1",
				token: "test-token",
				fetchImpl,
				timeoutMs: 30_000,
				intervalMs: 10_000,
				sleepImpl: async (ms) => {
					sleeps.push(ms);
				},
			}),
		).rejects.toThrow(
			"CE task t1 did not reach a terminal status within 30s (last status: IN_PROGRESS)",
		);
		expect(calls).toHaveLength(3);
		expect(sleeps).toEqual([10_000, 10_000]);
	});

	it("names the production cap and interval", async () => {
		const { POLL_TIMEOUT_MS, POLL_INTERVAL_MS } = await load();
		expect(POLL_TIMEOUT_MS).toBe(300_000);
		expect(POLL_INTERVAL_MS).toBe(10_000);
	});

	it.each([
		[
			"HTTP 500",
			() =>
				jsonResponse({}, { status: 500, statusText: "Internal Server Error" }),
			"SonarCloud CE task API returned 500 Internal Server Error",
		],
		[
			"invalid JSON",
			() => new Response("not-json", { status: 200 }),
			"SonarCloud CE task response was not JSON",
		],
		[
			"missing task.status",
			() => jsonResponse({ task: { id: "t1" } }),
			"SonarCloud CE task response has no task.status",
		],
		[
			"transport failure",
			() => new Error("boom"),
			"cannot reach SonarCloud CE task: boom",
		],
	])("fails closed on %s", async (_name, makeResponse, message) => {
		const { waitForProcessingTask } = await load();
		const { fetchImpl } = scriptedFetch([makeResponse()]);
		await expect(
			waitForProcessingTask({
				taskUrl: "https://example.test/ce/task?id=t1",
				token: "test-token",
				fetchImpl,
			}),
		).rejects.toThrow(message);
	});

	it("fails closed on unknown status", async () => {
		const { waitForProcessingTask } = await load();
		const { fetchImpl } = scriptedFetch([
			jsonResponse({ task: { id: "t1", status: "WEIRD" } }),
		]);
		await expect(
			waitForProcessingTask({
				taskUrl: "https://example.test/ce/task?id=t1",
				token: "test-token",
				fetchImpl,
				sleepImpl: async () => {},
			}),
		).rejects.toThrow('CE task t1 reported unrecognized status "WEIRD"');
	});

	it("fails closed without SONAR_TOKEN", async () => {
		const result = await run({
			report: failedReport,
			env: {},
			responses: [],
		});
		expect(result.code).toBe(1);
		expect(result.errors).toEqual([
			"::error::sonar-processing-verdict: SONAR_TOKEN is required",
		]);
		expect(result.calls).toEqual([]);
	});

	it("fails closed when report-task.txt is absent or malformed", async () => {
		const { runProcessingVerdict, parseReportTask, VerdictFailure } =
			await load();
		const root = mkdtempSync(join(tmpdir(), "pi-lens-sonar-verdict-"));
		workdirs.push(root);
		const errors: string[] = [];
		const code = await runProcessingVerdict({
			cwd: root,
			env: { SONAR_TOKEN: "test-token" },
			errorLog: (line) => errors.push(line),
		});
		expect(code).toBe(1);
		expect(errors[0]).toMatch(
			/::error::sonar-processing-verdict: cannot read \.scannerwork\/report-task\.txt: ENOENT/,
		);
		for (const [text, message] of [
			["not-a-line\n", /line 1 is not key=value/],
			["=value\n", /line 1 is not key=value/],
			["projectKey=x\n", /has no ceTaskUrl/],
			["ceTaskUrl=not a url\n", /ceTaskUrl is not a URL/],
			["ceTaskUrl=https://sonarcloud.io/api/ce/task\n", /ceTaskUrl has no id/],
			[
				"ceTaskId=a\nceTaskUrl=https://sonarcloud.io/api/ce/task?id=b\n",
				/ceTaskId disagrees with ceTaskUrl/,
			],
		] as const) {
			expect(() => parseReportTask(text), text).toThrow(VerdictFailure);
			expect(() => parseReportTask(text), text).toThrow(message);
		}
	});

	it("builds the API URL from ceTaskUrl or the base override", async () => {
		const { parseReportTask, processingTaskUrl } = await load();
		const report = parseReportTask(failedReport);
		expect(
			parseReportTask(
				"ceTaskUrl=https://sonarcloud.io/api/ce/task?id=only-url\n",
			).ceTaskId,
		).toBe("only-url");
		expect(processingTaskUrl(report, undefined)).toBe(report.ceTaskUrl);
		expect(processingTaskUrl(report, "http://127.0.0.1:1234")).toBe(
			`http://127.0.0.1:1234/ce/task?id=${taskFailed.task.id}`,
		);
	});
});
