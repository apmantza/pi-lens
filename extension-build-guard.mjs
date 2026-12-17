// The second `pi.extensions` entry (#6210). It is always present, so pi always
// loads it, and it does one thing: when `dist/index.js`, the first entry, is
// not there, it fails the load with one clear message.
//
// WHY A SECOND ENTRY. pi drops a manifest entry whose file does not exist,
// without an error (`addManifestEntries`, pi-coding-agent 1.10.0). A git install
// builds `dist/` in the root `prepare`; pnpm 12 skips it under `--prod` and
// exits 0 (#6210), so the install reports success and pi loads nothing. A
// missing entry cannot report itself; this file can. pi shows its error as
// `Failed to load extension: <message>`, and one record goes to the install log
// (`scripts/lib/install-log.mjs`) so the question has an answer after the
// terminal scrolls away.
//
// KEEP IT SMALL AND SYNCHRONOUS-LOOKING. It runs on every load of every
// install, built or not: plain `node:fs`, no pi-lens import, and the install
// log is imported only on the failing branch.
import * as fs from "node:fs";

export const MISSING_BUILD_MESSAGE =
	"pi-lens was installed without its build; reinstall with npm, or run `npm run build:dist` in the clone";

/** The built entry this guard stands in front of. */
const BUILT_ENTRY = new URL("./dist/index.js", import.meta.url);

/** pi's extension factory: a no-op when the build is there, a throw when not. */
export default async function requireBuild() {
	if (fs.existsSync(BUILT_ENTRY)) return;
	try {
		const { appendInstallLog } = await import("./scripts/lib/install-log.mjs");
		appendInstallLog("missing_build", { entry: "dist/index.js" });
	} catch {
		// Diagnostic only: the throw below is the signal.
	}
	throw new Error(MISSING_BUILD_MESSAGE);
}
