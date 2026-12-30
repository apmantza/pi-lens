/**
 * A child-row command stand-in for a suite that mocks `safeSpawnAsync`: the
 * command sits beside a package the shared read-only check can locate (#5310),
 * so the runner reaches its spawn without the package's real code running.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { READ_ONLY_CHECK_ROWS } from "../../clients/dispatch/runners/utils/read-only-check.js";

export function plantChildRowCommand(
	dir: string,
	toolId: string,
): string | null {
	const row = READ_ONLY_CHECK_ROWS[toolId as keyof typeof READ_ONLY_CHECK_ROWS];
	if (!row || row.mode !== "child") return null;
	const binDir = path.join(dir, ".fake-bin");
	const command = path.join(binDir, toolId);
	fs.mkdirSync(binDir, { recursive: true });
	fs.writeFileSync(command, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	const pkg = path.join(binDir, "node_modules", row.packageName);
	fs.mkdirSync(pkg, { recursive: true });
	fs.writeFileSync(
		path.join(pkg, "package.json"),
		JSON.stringify({ name: row.packageName, exports: { ".": "./entry.mjs" } }),
	);
	fs.writeFileSync(path.join(pkg, "entry.mjs"), "export {};\n");
	return command;
}
