/** The environment `npm-commands-6480.test.ts` runs the shipped commands in. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scratchEnv } from "../../scripts/release-qa.mjs";

/**
 * The environment a command runs in: a home inside `scratch`, and the suite's
 * temp dir rather than the host's shared one.
 */
export function commandEnv(scratch: string): NodeJS.ProcessEnv {
	const scannerTmp = path.join(scratch, "scanner-tmp");
	fs.mkdirSync(scannerTmp, { recursive: true });
	return {
		...process.env,
		...scratchEnv(scratch),
		PI_LENS_DISABLE_LSP_INSTALL: "1",
		TMPDIR: os.tmpdir(),
		TEMP: os.tmpdir(),
		TMP: os.tmpdir(),
		PI_LENS_TEST_SCANNER_TMPDIR: scannerTmp,
		PI_LENS_TEST_SCANNER_HARNESS: "1",
	};
}
