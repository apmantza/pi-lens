/**
 * The fake external scanner binary the scanner-report-root witnesses plant
 * (#4133): a shim that runs `tests/fixtures/fake-scanner.mjs`, which records
 * the report directory it was handed and parks until the harness kills it.
 *
 * #5822: the POSIX shim answers the availability probe (`--version`, or
 * gitleaks's `version` verb) itself and execs node only for a scan. The child
 * under test gives jscpd's probe a 1.5 s budget (`tool-policy.ts` `jscpd`),
 * and a node cold start of the fixture sat inside it: on a loaded runner the
 * start alone can outlast it, the verdict is transient, and the lane goes cold
 * without spawning the scan, so the marker never appears. The Windows `.cmd`
 * launcher is unchanged: the flake was seen on Linux only.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const FAKE_SCANNER = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"fixtures",
	"fake-scanner.mjs",
);

/** Place a fake scanner shim named after `name` in `binDir`. */
export function writeFakeScanner(binDir: string, name: string): void {
	fs.mkdirSync(binDir, { recursive: true });
	fs.writeFileSync(
		path.join(binDir, name),
		`#!/bin/sh\ncase "$1" in --version|version) echo 0.0.0-fake; exit 0;; esac\nexec node "${FAKE_SCANNER}" "$@"\n`,
		{ mode: 0o755 },
	);
	fs.writeFileSync(
		path.join(binDir, `${name}.cmd`),
		`@echo off\r\nnode "${FAKE_SCANNER}" %*\r\n`,
	);
}
