import * as fs from "node:fs";
import * as path from "node:path";
import { toProjectRelativePath } from "./path-utils.js";
import { scannerReportParentDir } from "./scanner-temp-root.js";

/**
 * Runs `run` with the golangci-lint flags for a patch that adds `filePath`
 * alone. They keep a package's findings, and so what
 * `--fix` rewrites, to that file (#6775).
 */
export async function withOwnFilePatch<T>(
	root: string,
	filePath: string,
	run: (flags: string[]) => Promise<T>,
): Promise<T> {
	const dir = fs.mkdtempSync(
		path.join(scannerReportParentDir(), "pi-lens-golangci-fix-"),
	);
	try {
		const patch = path.join(dir, "only.patch");
		const name = toProjectRelativePath(filePath, root);
		const lines = fs
			.readFileSync(filePath, "utf8")
			.replace(/\n$/, "")
			.split("\n");
		fs.writeFileSync(
			patch,
			[
				"diff --git a/" + name + " b/" + name,
				"--- /dev/null",
				"+++ b/" + name,
				"@@ -0,0 +1," + lines.length + " @@",
				...lines.map((line) => "+" + line),
				"",
			].join("\n"),
		);
		return await run([
			"--new-from-patch=" + patch,
			"--max-issues-per-linter=0",
			"--max-same-issues=0",
		]);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}
