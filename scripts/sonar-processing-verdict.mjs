#!/usr/bin/env node
/**
 * scripts/sonar-processing-verdict.mjs (#6266)
 *
 * Wait for the SonarCloud Compute Engine task named by the scanner's
 * `.scannerwork/report-task.txt` and exit on its terminal status:
 *   - SUCCESS: exit 0, whatever the quality gate says; the gate is advisory.
 *   - FAILED or CANCELED: exit 1 with the task's errorMessage on one line.
 *   - anything else: exit 1. A poll that does not settle inside the cap
 *     fails closed rather than passing a scan SonarCloud never processed.
 *
 * The scanner's own `sonar.qualitygate.wait=true` waits for processing too,
 * but its QualityGateCheck also reads the quality gate and throws on a red
 * gate, so this workflow cannot use it (#6266; run 50022557321 printed
 * ANALYSIS SUCCESSFUL while task AaKDckat8NMy3slmGa-9 FAILED).
 *
 * The cap mirrors the scanner's default `sonar.qualitygate.timeout` (300 s,
 * 10 s polling interval) and leaves about nine minutes of the report job's
 * 20-minute cap for checkout, merge and scan.
 *
 * Exit codes: 0 task SUCCESS, 1 failed/canceled/unproven, 2 usage.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isMainModule } from "./lib/is-main-module.mjs";
import { flattenLogLine } from "./lib/log-line.mjs";

export const REPORT_TASK_PATH = ".scannerwork/report-task.txt";
export const POLL_INTERVAL_MS = 10_000;
export const POLL_TIMEOUT_MS = 300_000;
const REQUEST_TIMEOUT_MS = 20_000;
const PENDING_STATUSES = new Set(["PENDING", "IN_PROGRESS"]);

export class VerdictFailure extends Error {}

/**
 * Read the scanner's metadata file. It is a flat `key=value` file; the CE
 * task URL carries the id, and a ceTaskId line must agree with it.
 *
 * @param {string} text
 * @returns {{ceTaskId: string, ceTaskUrl: string}}
 */
export function parseReportTask(text) {
	const fields = new Map();
	for (const [index, raw] of text.split(/\r?\n/).entries()) {
		const line = raw.trim();
		if (line === "") continue;
		const at = line.indexOf("=");
		if (at <= 0)
			throw new VerdictFailure(
				`report-task.txt line ${index + 1} is not key=value`,
			);
		fields.set(line.slice(0, at), line.slice(at + 1));
	}
	const ceTaskUrl = fields.get("ceTaskUrl");
	if (!ceTaskUrl) throw new VerdictFailure("report-task.txt has no ceTaskUrl");
	let url;
	try {
		url = new URL(ceTaskUrl);
	} catch {
		throw new VerdictFailure("report-task.txt ceTaskUrl is not a URL");
	}
	const urlId = url.searchParams.get("id");
	if (!urlId) throw new VerdictFailure("report-task.txt ceTaskUrl has no id");
	const ceTaskId = fields.get("ceTaskId");
	if (ceTaskId && ceTaskId !== urlId)
		throw new VerdictFailure(
			"report-task.txt ceTaskId disagrees with ceTaskUrl",
		);
	return { ceTaskId: ceTaskId ?? urlId, ceTaskUrl };
}

/**
 * @param {{ceTaskId: string, ceTaskUrl: string}} reportTask
 * @param {string | undefined} apiBase
 * @returns {string}
 */
export function processingTaskUrl({ ceTaskId, ceTaskUrl }, apiBase) {
	const base = (apiBase ?? "").trim();
	if (base === "") return ceTaskUrl;
	return `${base.replace(/\/+$/, "")}/ce/task?id=${encodeURIComponent(ceTaskId)}`;
}

/**
 * @param {{taskUrl: string, token: string, fetchImpl?: typeof fetch}} options
 * @returns {Promise<{id: string | null, status: string, errorMessage: string | null}>}
 */
async function fetchProcessingTask({ taskUrl, token, fetchImpl = fetch }) {
	let response;
	try {
		response = await fetchImpl(taskUrl, {
			headers: {
				accept: "application/json",
				authorization: `Bearer ${token}`,
			},
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	} catch (error) {
		throw new VerdictFailure(
			`cannot reach SonarCloud CE task: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!response.ok)
		throw new VerdictFailure(
			`SonarCloud CE task API returned ${response.status} ${response.statusText}`,
		);
	let body;
	try {
		body = await response.json();
	} catch {
		throw new VerdictFailure("SonarCloud CE task response was not JSON");
	}
	const task = body?.task;
	if (!task || typeof task !== "object" || typeof task.status !== "string")
		throw new VerdictFailure("SonarCloud CE task response has no task.status");
	return {
		id: typeof task.id === "string" && task.id !== "" ? task.id : null,
		status: task.status,
		errorMessage:
			typeof task.errorMessage === "string" && task.errorMessage !== ""
				? task.errorMessage
				: null,
	};
}

/**
 * @param {{
 *   taskUrl: string,
 *   token: string,
 *   fetchImpl?: typeof fetch,
 *   sleepImpl?: (ms: number) => Promise<void>,
 *   timeoutMs?: number,
 *   intervalMs?: number,
 * }} options
 * @returns {Promise<{outcome: "success" | "failed", task: {id: string | null, status: string, errorMessage: string | null}}>}
 */
export async function waitForProcessingTask({
	taskUrl,
	token,
	fetchImpl = fetch,
	sleepImpl = (ms) =>
		new Promise((resolveSleep) => setTimeout(resolveSleep, ms)),
	timeoutMs = POLL_TIMEOUT_MS,
	intervalMs = POLL_INTERVAL_MS,
}) {
	let elapsed = 0;
	for (;;) {
		const task = await fetchProcessingTask({ taskUrl, token, fetchImpl });
		if (task.status === "SUCCESS") return { outcome: "success", task };
		if (task.status === "FAILED" || task.status === "CANCELED")
			return { outcome: "failed", task };
		if (!PENDING_STATUSES.has(task.status))
			throw new VerdictFailure(
				`CE task ${task.id ?? "(unknown)"} reported unrecognized status ${JSON.stringify(task.status)}`,
			);
		if (elapsed + intervalMs >= timeoutMs)
			throw new VerdictFailure(
				`CE task ${task.id ?? "(unknown)"} did not reach a terminal status within ${Math.round(timeoutMs / 1000)}s (last status: ${task.status})`,
			);
		await sleepImpl(intervalMs);
		elapsed += intervalMs;
	}
}

function readReportTask(displayPath, fullPath) {
	let text;
	try {
		text = readFileSync(fullPath, "utf8");
	} catch (error) {
		throw new VerdictFailure(
			`cannot read ${displayPath}: ${error?.code ?? error?.message ?? error}`,
		);
	}
	return parseReportTask(text);
}

/**
 * @param {{
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   fetchImpl?: typeof fetch,
 *   sleepImpl?: (ms: number) => Promise<void>,
 *   log?: (line: string) => void,
 *   errorLog?: (line: string) => void,
 * }} options
 * @returns {Promise<number>}
 */
export async function runProcessingVerdict({
	cwd = process.cwd(),
	env = process.env,
	fetchImpl = fetch,
	sleepImpl,
	log = (line) => console.log(line),
	errorLog = (line) => console.error(line),
} = {}) {
	try {
		const token = env.SONAR_TOKEN;
		if (typeof token !== "string" || token.trim() === "")
			throw new VerdictFailure("SONAR_TOKEN is required");
		const reportTask = readReportTask(
			REPORT_TASK_PATH,
			resolve(cwd, REPORT_TASK_PATH),
		);
		const taskUrl = processingTaskUrl(reportTask, env.SONAR_API_BASE_URL);
		const { outcome, task } = await waitForProcessingTask({
			taskUrl,
			token,
			fetchImpl,
			sleepImpl,
		});
		const id = task.id ?? reportTask.ceTaskId;
		if (outcome === "success") {
			log(
				flattenLogLine(
					`sonar-processing-verdict: CE task ${id} SUCCESS (quality gate is advisory and not checked)`,
				),
			);
			return 0;
		}
		errorLog(
			flattenLogLine(
				`::error::sonar-processing-verdict: CE task ${id} ${task.status}: ${task.errorMessage ?? "no errorMessage reported"}`,
			),
		);
		return 1;
	} catch (error) {
		if (error instanceof VerdictFailure) {
			errorLog(
				flattenLogLine(`::error::sonar-processing-verdict: ${error.message}`),
			);
			return 1;
		}
		throw error;
	}
}

if (isMainModule(import.meta.url)) {
	process.exitCode = await runProcessingVerdict();
}
