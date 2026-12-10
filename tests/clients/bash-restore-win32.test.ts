// flake-shape: in-process-mock — inject native win32 path resolution on every host; platform path semantics are the boundary under test (#5896, shape 35)
import * as path from "node:path";
import { expect, it, vi } from "vitest";
import { scanShellWriteScopes } from "../../clients/bash-file-access.js";

// Inject host path semantics and the filesystem boundary for Windows operands.
vi.mock("node:path", async (original) => {
	const actual = await original<typeof import("node:path")>();
	return {
		...actual,
		resolve: (...parts: string[]) =>
			parts[0]?.startsWith("C:")
				? actual.win32.resolve(...parts)
				: actual.resolve(...parts),
	};
});
vi.mock("node:fs", async (original) => {
	const actual = await original<typeof import("node:fs")>();
	return {
		...actual,
		statSync: (...args: Parameters<typeof actual.statSync>) =>
			String(args[0]).startsWith("C:\\work\\")
				? { isFile: () => true }
				: actual.statSync(...args),
	};
});
it.each([
	"echo agent > src/a.ts",
	"git add src/a.ts",
	"echo agent > other/a.ts",
	"git add other/a.ts",
])("keeps Windows directory-restore rewrite evidence for %s", (write) => {
	const scan = scanShellWriteScopes(
		"git checkout HEAD~1 -- src && " + write,
		"C:/work",
	);
	expect(scan.vcsRestoredRewritten).toEqual(
		write.includes("other/") ? [] : [path.win32.resolve("C:/work/src/a.ts")],
	);
});
