/**
 * Misuses of the path types that `tsc` must refuse (#6375). `tsc --project
 * tsconfig.json` in the Lint job reads this file; a type turned into a plain
 * string makes its `@ts-expect-error` unused, which is an error. Recurrence: a
 * branded `string & {…}` let every one of these compile.
 */
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { reportedPath } from "../../clients/dispatch/runners/utils/tool-failure.js";
import {
	type BaseDir,
	type DiskPath,
	ownDiskPath,
	pathKeyOf,
	resolveReported,
	toolBaseDir,
} from "../../clients/path-types.js";

/** Never called: the compiler is the test. */
export function misuses(
	disk: DiskPath,
	raw: string,
	sessionRoot: string,
	base: BaseDir,
): void {
	// @ts-expect-error a raw string is not pi-lens's resolved target
	void resolveReported(base, "a.py", raw);
	const key = pathKeyOf(disk);
	// @ts-expect-error a key is not compared with a raw string
	void (key === raw);
	// @ts-expect-error a Set of strings is not asked about a key
	void new Set<string>().has(key);
	// @ts-expect-error a key is not joined as path text
	void path.join(key, "x");
	// @ts-expect-error a disk path is not a key
	void new Set([key]).has(disk);
	// @ts-expect-error the session root is not a tool folder until converted
	void reportedPath(sessionRoot, "a.py", raw);
	// @ts-expect-error nor is a file path
	void resolveReported(raw, "a.py", disk);
	// @ts-expect-error a key is not a folder
	void resolveReported(key, "a.py", disk);
	void reportedPath(base, "a.py", raw);
}

describe("path types", () => {
	it("are plain strings at run time", () => {
		const base = toolBaseDir("/r");
		const resolved = resolveReported(base, "a.py", ownDiskPath(base, "b.py"));
		expect(resolved.ok && typeof resolved.disk).toBe("string");
	});
});
