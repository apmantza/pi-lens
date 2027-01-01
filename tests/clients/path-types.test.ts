/**
 * Misuses of the path types that `tsc` must refuse (#6375). `tsc --project
 * tsconfig.json` in the Lint job reads this file; a type turned into a plain
 * string makes its `@ts-expect-error` unused, which is an error. Recurrence: a
 * branded `string & {…}` let every one of these compile.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { advisoryPathKey } from "../../clients/advisory-provenance.js";
import { fromTurnStateKey } from "../../clients/cache-manager.js";
import { reportedPath } from "../../clients/dispatch/runners/utils/tool-failure.js";
import {
	type BaseDir,
	type DiskPath,
	ownDiskPath,
	pathKeyOf,
	resolveReported,
	revivePathKey,
	showPath,
	toolBaseDir,
} from "../../clients/path-types.js";
import { removeTempDirSync } from "./test-utils.js";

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
	// @ts-expect-error a key is not a file to open
	void fs.readFileSync(key);
	const stored = fromTurnStateKey(raw, raw);
	// @ts-expect-error a stored key is not compared with a raw string
	void (stored.key === raw);
	// @ts-expect-error a stored key is not a file to open
	void fs.readFileSync(stored.key);
	// @ts-expect-error an advisory key is not joined as path text
	void path.join(advisoryPathKey(raw, raw), "x");
	// @ts-expect-error a disk path is not a key
	void new Set([key]).has(disk);
	// @ts-expect-error the session root is not a tool folder until converted
	void reportedPath(sessionRoot, "a.py", raw);
	// @ts-expect-error nor is a file path
	void resolveReported(raw, "a.py", disk);
	// @ts-expect-error a key is not a folder
	void resolveReported(key, "a.py", disk);
	void reportedPath(base, "a.py", raw);
	const shown = showPath(base, raw);
	void `${shown}`;
	// @ts-expect-error shown text is not a key
	void new Map<string, number>().get(shown);
	// @ts-expect-error nor compared with one
	void (shown === raw);
	// @ts-expect-error nor a file to open
	void fs.readFileSync(shown);
	// @ts-expect-error nor shown again as if it were a path
	void showPath(base, shown);
	// @ts-expect-error the session root is not a folder until converted
	void showPath(sessionRoot, raw);
}

describe("path types", () => {
	it("are plain strings at run time", () => {
		const base = toolBaseDir("/r");
		const resolved = resolveReported(base, "a.py", ownDiskPath(base, "b.py"));
		expect(resolved.ok && typeof resolved.disk).toBe("string");
	});
});

// #6375: recurrence: stored text came back as a plain string, so a relative or
// empty field was keyed against the process folder and named some other file.
describe("revivePathKey", () => {
	it("keys an absolute stored path and refuses anything else", () => {
		const file = path.resolve("ws", "a.ts");
		expect(revivePathKey(file)).toBe(
			pathKeyOf(ownDiskPath(toolBaseDir(file), file)),
		);
		for (const stored of ["a.ts", "", undefined, null, 7, {}])
			expect(revivePathKey(stored)).toBeUndefined();
	});
});

// #6375: recurrence: each surface built its own text, so a file outside the
// folder read `../..`, and a link could swap the caller's spelling for another.
describe("showPath", () => {
	const root = path.resolve("ws", "repo");
	const show = (file: string) => showPath(toolBaseDir(root), file).toString();

	it("is relative inside the folder, native separators", () => {
		expect(show(path.join(root, "src", "a.ts"))).toBe(path.join("src", "a.ts"));
	});

	it("is the whole path outside the folder and for the folder itself", () => {
		const outside = path.resolve("ws", "repo-b", "a.ts");
		expect(show(outside)).toBe(outside);
		expect(show(root)).toBe(root);
	});

	it("keeps the spelling through a link and relativizes a linked folder", (context) => {
		context.skip(process.platform === "win32", "symlinks need a privilege");
		const dir = fs.realpathSync.native(
			fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-shown-")),
		);
		try {
			fs.mkdirSync(path.join(dir, "real"));
			fs.writeFileSync(path.join(dir, "real", "a.ts"), "");
			fs.symlinkSync(path.join(dir, "real"), path.join(dir, "link"));
			const from = (base: string, file: string) =>
				showPath(
					toolBaseDir(path.join(dir, base)),
					path.join(dir, file),
				).toString();
			expect(from(".", "link/a.ts")).toBe(path.join("link", "a.ts"));
			expect(from("link", "real/a.ts")).toBe("a.ts");
		} finally {
			removeTempDirSync(dir);
		}
	});
});
