#!/usr/bin/env node
// Stand-in for `pi --mode rpc` at the process boundary of
// scripts/rpc-load-check.mjs (#4401). It speaks only the JSONL the script
// reads: a get_commands response, a prompt that reaches the provider named in
// models.json, agent_end, and the logs pi-lens would have written under
// PI_LENS_HOME. FAKE_PI_MODE injects exactly one failure signal.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

import { MISSING_BUILD_MESSAGE } from "../../../extension-build-guard.mjs";

const mode = process.env.FAKE_PI_MODE ?? "clean";
// The missing-build refusal as pi prints it (#6210), by a pi that then does
// what the mode says: exits 1 as pi 1.10.0 does, exits 0, or never exits. The
// git-install pnpm 12 cell must accept only the first (#6251 V1).
if (mode.startsWith("refuse-")) {
	process.stderr.write(
		`Error: Failed to load extension "/x/extension-build-guard.mjs": Failed to load extension: ${MISSING_BUILD_MESSAGE}\n`,
	);
	if (mode === "refuse-exit-1") process.exit(1);
	if (mode === "refuse-exit-0") process.exit(0);
	// Hung until the script closes stdin, which is pi's own cue to tear down.
	process.stdin.on("end", () => process.exit(0));
	process.stdin.resume();
	await new Promise(() => {});
}
// #6473: what pi's loader leaves behind: the small entry, or in
// `core-transformed` mode the whole bundle. Nothing when its cache is off:
// JITI_FS_CACHE decides, then JITI_CACHE (jiti 2.7.0). This suite sets both to 0
// for its own process.
if ((process.env.JITI_FS_CACHE ?? process.env.JITI_CACHE) !== "0") {
	const cache = path.join(process.env.TMPDIR, "jiti");
	fs.mkdirSync(cache, { recursive: true });
	fs.writeFileSync(
		path.join(cache, "dist-index.abc.mjs"),
		"x".repeat(mode === "core-transformed" ? 6e6 : 2000),
	);
}
const lensHome = process.env.PI_LENS_HOME;
const append = (file, record) =>
	fs.appendFileSync(path.join(lensHome, file), `${JSON.stringify(record)}\n`);
const sessionLog = (line) =>
	fs.appendFileSync(
		path.join(lensHome, "sessionstart.log"),
		`[2026-10-14T00:00:00.000Z] ${line}\n`,
	);
// The TypeScript server's terminal states, as pi-lens logs them (#4401 review:
// the real refusal lands about a second after the turn ends).
const tsStarted = () => {
	sessionLog("lsp spawn typescript: success source=managed (1800ms)");
	append("latency.log", {
		type: "phase",
		phase: "lsp_server_spawned",
		metadata: { serverId: "typescript", source: "managed" },
	});
};
const tsRefused = () => {
	append("extension.log", {
		level: "warn",
		subsystem: "lsp-registry",
		message: "project-local LSP binary refused: mark the project trusted in pi or upgrade pi",
	});
	sessionLog("lsp spawn typescript: unavailable (2288ms)");
};
const emit = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

// An extension handler that throws before pi answers get_commands: the commands
// are still registered (#6473).
if (mode === "early-extension-error") {
	emit({
		type: "extension_error",
		extensionPath: "/x/pi-lens/dist/index.js",
		event: "session_start",
		error: "boom at start",
	});
}

// Pi trusts the project only when its own setting says so (an RPC child has no
// UI to ask); the smoke must pin that setting.
const settings = JSON.parse(
	fs.readFileSync(path.join(process.env.PI_CODING_AGENT_DIR, "settings.json"), "utf8"),
);
const trusted = settings.defaultProjectTrust === "always" && mode !== "untrusted";
fs.appendFileSync(
	path.join(lensHome, "sessionstart.log"),
	`[2026-10-14T00:00:00.000Z] session_start: project trust = ${trusted ? "trusted" : "untrusted"}\n`,
);
// install-fail-once: the first attempt's language-server install fails (a
// registry blip) and logs the cascade; a retry in a new scratch finds the marker.
const marker = process.env.FAKE_PI_MARKER;
const installFails =
	mode === "install-fail-always" ||
	(mode === "install-fail-once" && marker && !fs.existsSync(marker));
if (installFails) {
	if (marker) fs.writeFileSync(marker, "attempted");
	fs.appendFileSync(
		path.join(lensHome, "sessionstart.log"),
		"[2026-10-14T00:00:00.000Z] auto-install typescript-language-server: failed (ECONNREFUSED)\n",
	);
	append("latency.log", {
		type: "phase",
		phase: "lsp_launch_candidate_failed",
		metadata: { tool: "deno" },
	});
	sessionLog("lsp spawn typescript: unavailable (900ms)");
}

setTimeout(() => {
	if (mode === "log-warn") {
		append("extension.log", {
			level: "warn",
			subsystem: "lsp",
			message: "LSP warm failed: Error [ERR_MODULE_NOT_FOUND]",
		});
	}
	if (mode === "warning-notice") {
		emit({
			type: "extension_ui_request",
			id: "n1",
			method: "notify",
			message: "something degraded",
			notifyType: "warning",
		});
	}
	if (mode === "extension-error") {
		emit({
			type: "extension_error",
			extensionPath: "/x/pi-lens/dist/index.js",
			event: "session_start",
			error: "boom",
		});
	}
	if (mode !== "no-warmup") {
		append("latency.log", { type: "phase", phase: "warmup_total" });
	}
	if (process.env.PI_LENS_TEST_SNAPSHOT_WORKER_FAIL && mode !== "no-fallback") {
		append("latency.log", {
			type: "phase",
			phase: "project_snapshot_worker_fallback",
			metadata: {
				reason: "forced snapshot worker failure (PI_LENS_TEST_SNAPSHOT_WORKER_FAIL)",
				degraded: true,
			},
		});
	}
	if (
		!installFails &&
		!["ts-late-refusal", "ts-late-start", "ts-never"].includes(mode)
	) {
		tsStarted();
	}
	if (mode === "host-exit") process.exit(1);
}, 300);

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
	const message = JSON.parse(line);
	if (message.type === "get_commands") {
		emit({
			id: message.id,
			type: "response",
			command: "get_commands",
			success: true,
			data: {
				commands: mode === "no-commands" ? [] : [{ name: "lens-toggle" }],
			},
		});
	}
	if (message.type === "prompt") {
		if (mode === "no-agent-end") return;
		const models = JSON.parse(
			fs.readFileSync(path.join(process.env.PI_CODING_AGENT_DIR, "models.json"), "utf8"),
		);
		if (mode !== "no-provider") {
			await fetch(`${models.providers.fake.baseUrl}/chat/completions`, {
				method: "POST",
				body: "{}",
			}).then((res) => res.text());
		}
		emit({
			type: "agent_end",
			messages: [
				{
					role: "assistant",
					stopReason: mode === "turn-error" ? "error" : "stop",
				},
			],
		});
		if (mode === "ts-late-refusal") setTimeout(tsRefused, 2500);
		if (mode === "ts-late-start") setTimeout(tsStarted, 2500);
	}
});
