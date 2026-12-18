#!/usr/bin/env node
/**
 * Shared tracking-issue CLI for nightly workflow alerts.
 *
 * Usage:
 *   node scripts/upsert-tracking-issue.mjs --title TITLE --label LABEL \
 *     --body-file BODY [--comment TEXT] [--close-when-clean] [--clean]
 */
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { trackingRunMarker, upsertTrackingIssue } from "./lib/drift-issue.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";

function valueAfter(argv, flag) {
	const index = argv.indexOf(flag);
	if (index < 0 || !argv[index + 1] || argv[index + 1].startsWith("--")) {
		throw new Error(`${flag} requires a value`);
	}
	return argv[index + 1];
}

function gh(args) {
	return execFileSync("gh", args, { encoding: "utf8" });
}

function main(argv = process.argv.slice(2), ghRunner = gh) {
	const title = valueAfter(argv, "--title");
	const label = valueAfter(argv, "--label");
	const bodyFile = argv.includes("--body-file")
		? valueAfter(argv, "--body-file")
		: undefined;
	const clean = argv.includes("--clean");
	const closeWhenClean = argv.includes("--close-when-clean");
	const comment = argv.includes("--comment")
		? valueAfter(argv, "--comment")
		: undefined;
	const runId = argv.includes("--run-id")
		? valueAfter(argv, "--run-id")
		: undefined;
	if (!clean && !bodyFile) {
		throw new Error("--body-file is required unless --clean is set");
	}
	let writtenBodyFile = bodyFile;
	let temporaryBody = null;
	if (bodyFile) {
		const bodyText = readFileSync(bodyFile, "utf8");
		if (!clean && runId !== undefined) {
			temporaryBody = `${bodyFile}.run-${runId}.md`;
			writeFileSync(
				temporaryBody,
				`${bodyText}\n\n${trackingRunMarker(runId)}\n`,
			);
			writtenBodyFile = temporaryBody;
		} else if (runId !== undefined) trackingRunMarker(runId);
	}
	try {
		const action = upsertTrackingIssue({
			title,
			label,
			bodyFile: writtenBodyFile,
			body: writtenBodyFile ?? "",
			clean,
			closeWhenClean,
			comment,
			runId,
			gh: ghRunner,
		});
		console.log(`[upsert-tracking-issue] ${action.action} ${title}`);
		return action;
	} finally {
		if (temporaryBody) rmSync(temporaryBody, { force: true });
	}
}

if (isMainModule(import.meta.url)) {
	try {
		main();
	} catch (error) {
		console.error(`[upsert-tracking-issue] failed: ${error?.message ?? error}`);
		process.exitCode = 1;
	}
}

export { main };
