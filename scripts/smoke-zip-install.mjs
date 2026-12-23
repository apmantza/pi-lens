// One cold install of a small zip tool through the real installer (#6517).
//
// CI runs it on Windows from `shell: pwsh`: the defect only appears when the
// installer's children inherit a PowerShell 7 parent's environment. Run after
// `npm run build`.
//
// Exit 0: installed. Exit 1: the archive arrived and the install failed (the
// unpack or what follows it). Exit 2: the archive never arrived (network,
// GitHub API, rate limit), which says nothing about the unpack.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const TOOL = "actionlint";
// A space and a non-ASCII character; on a Windows runner os.tmpdir() is also an
// 8.3 short path. A fresh home makes the install cold.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens zip é "));
process.env.PI_LENS_HOME = home;

const { installTool } = await import("../clients/installer/index.js");
const { flushSessionStartLog, SESSIONSTART_LOG_FILE } =
	await import("../clients/sessionstart-logger.js");

const startedAt = Date.now();
const installed = await installTool(TOOL);
const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
await flushSessionStartLog();
const log = fs.existsSync(SESSIONSTART_LOG_FILE)
	? fs.readFileSync(SESSIONSTART_LOG_FILE, "utf8")
	: "";
const lines = log.split("\n").filter((line) => line.includes(TOOL));
console.log(lines.join("\n"));
console.log(`home: ${home}`);

if (installed) {
	console.log(`zip install smoke: installed ${TOOL} in ${seconds}s`);
} else if (
	lines.some((line) => line.includes(`github-install ${TOOL}: downloaded `))
) {
	console.log(
		`::error title=zip install smoke: unpack::${TOOL} downloaded, then the install failed. See the github-install lines above.`,
	);
	process.exitCode = 1;
} else {
	console.log(
		`::error title=zip install smoke: download::${TOOL} never downloaded (network, GitHub API or rate limit). The unpack did not run; rerun the job.`,
	);
	process.exitCode = 2;
}
