/**
 * `@earendil-works/pi-ai` is not a dependency of this repo (#4664 F1): it ships
 * inside the host install. Its modules are loaded at runtime from the
 * host's node_modules, as `tests/support/pi-session.ts` loads pi-ai, never
 * through a static specifier the dependency graph (and knip) would read. A
 * `PI_LENS_PI_HOST_PACKAGE` override is searched from that host's directory.
 *
 * One loader for every test that drives the host's own conversion or
 * validation code (#5471 strict conversion, #5951 provider profiles).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export async function hostPiAi<T>(...module: string[]): Promise<T> {
	const override = process.env.PI_LENS_PI_HOST_PACKAGE;
	const start = override
		? path.resolve(override)
		: path.dirname(fileURLToPath(import.meta.url));
	for (let dir = start; ; dir = path.dirname(dir)) {
		const candidate = path.join(
			dir,
			"node_modules",
			"@earendil-works",
			"pi-ai",
			"dist",
			...module,
		);
		if (fs.existsSync(candidate))
			return (await import(pathToFileURL(candidate).href)) as T;
		if (path.dirname(dir) === dir)
			throw new Error(
				`no @earendil-works/pi-ai ${module.join("/")} is reachable from ${start} (#5471)`,
			);
	}
}
