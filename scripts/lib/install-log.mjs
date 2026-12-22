// scripts/lib/install-log.mjs (#1926, #6210)
//
// The one writer of pi-lens's install log: a bounded JSONL file named by
// PI_LENS_INSTALL_LOG, or install.log under PI_LENS_HOME (falling back to
// ~/.pi-lens). pi's install output scrolls away, so without it nothing
// answers after the fact whether the extension entry found no build (#6210). The
// log is diagnostic: losing a record never changes an install or a load.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Cap for the install log, in lines. */
export const INSTALL_LOG_MAX_LINES = 100;

/**
 * Append one JSONL record `{ ts, event, ...entry }`. Never throws.
 *
 * @param {string} event
 * @param {Record<string, unknown>} entry
 * @param {NodeJS.ProcessEnv} [env]
 */
export function appendInstallLog(event, entry, env = process.env) {
	try {
		const override = env.PI_LENS_INSTALL_LOG;
		const home = env.PI_LENS_HOME?.trim();
		const file =
			typeof override === "string" && override.length > 0
				? override
				: path.join(home || path.join(os.homedir(), ".pi-lens"), "install.log");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const existing = fs.existsSync(file)
			? fs.readFileSync(file, "utf8").split("\n")
			: [];
		const line = JSON.stringify({
			ts: new Date().toISOString(),
			event,
			...entry,
		});
		const lines = [...existing.filter((l) => l.trim().length > 0), line];
		fs.writeFileSync(
			file,
			`${lines.slice(-INSTALL_LOG_MAX_LINES).join("\n")}\n`,
		);
	} catch {
		// The log is diagnostic. Losing it must not change the outcome.
	}
}
