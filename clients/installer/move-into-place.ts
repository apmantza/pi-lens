/**
 * The owner of "move what the installer just wrote into its place", and of the
 * removal of what it wrote on the way.
 *
 * On Windows a scanner or indexer opens a new file for a moment, and a rename
 * of it, or of the folder around it, fails with EBUSY, EPERM or EACCES. One try
 * lost a finished download (CI job 164545730601). Elsewhere those codes are a
 * real answer.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { recordDegradationOnce } from "../degradation-ledger.js";
import { testOnlyEnv } from "../env-utils.js";
import { logSessionStart } from "../sessionstart-logger.js";

const HELD_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
/** 3.1 s of waiting over six tries, per move. */
const HELD_WAITS_MS = [100, 200, 400, 800, 1600];

/** Test-only platform seam for Windows resource-layout coverage on Linux CI. */
export function installerPlatform(): NodeJS.Platform {
	const override = testOnlyEnv("PI_LENS_TEST_PLATFORM");
	if (override === "win32" || override === "linux") {
		return override;
	}
	return process.platform;
}

/** `rename`, waiting out a Windows hold; throws the last rename's own error. */
export async function moveIntoPlace(from: string, to: string): Promise<void> {
	for (let tries = 1; ; tries++) {
		try {
			await fs.rename(from, to);
			if (tries > 1)
				logSessionStart(
					`installer: rename ${from} -> ${to} succeeded after ${tries} tries`,
				);
			return;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code ?? "";
			if (installerPlatform() !== "win32" || !HELD_CODES.has(code)) throw err;
			const wait = HELD_WAITS_MS[tries - 1];
			if (wait === undefined) {
				const reason = `rename ${from} -> ${to} still ${code} after ${tries} tries`;
				recordDegradationOnce({
					kind: "managed-tool-install",
					subject: `${path.basename(to)}:held`,
					reason,
				});
				logSessionStart(`installer: ${reason}`);
				throw err;
			}
			await sleep(wait);
		}
	}
}

/**
 * Delete a download, stage or unpack path the installer made. Never throws: a
 * leftover must not fail an install or replace the error that did.
 */
export async function removeScratch(target: string): Promise<void> {
	try {
		await fs.rm(target, {
			recursive: true,
			force: true,
			// Node waits 200 ms more before each retry: 3 s in all.
			...(installerPlatform() === "win32" && {
				maxRetries: 5,
				retryDelay: 200,
			}),
		});
	} catch (err) {
		logSessionStart(
			`installer: could not remove ${target}: ${(err as Error).message}`,
		);
	}
}
