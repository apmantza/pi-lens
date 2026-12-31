/**
 * #4576: the runner-side path seam (`resolveRunnerPath`, used by
 * `createDispatchContext` for runner file location) resolved a host-supplied
 * `~` operand as a literal relative directory, so a runner reported
 * `<cwd>/~/proj/a.ts` — a path that never existed. It now normalizes once at
 * entry through the shared host resolver, and resolves every other relative
 * path against the folder it was given (#6375).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDispatchContext } from "../../../clients/dispatch/dispatcher.js";
import { FactStore } from "../../../clients/dispatch/fact-store.js";
import { resolveRunnerPath } from "../../../clients/dispatch/runner-context.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { pinFixtureHome, removeTempDirSync } from "../test-utils.js";

const pi = { getFlag: () => false } as never;

let tmp: string;
let cwd: string;
let home: string;
let restoreHome: () => void;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-runner-context-4576-"));
	cwd = path.join(tmp, "workspace");
	// #4591: the fixture HOME is outside the fixture root, which this file
	// deletes, so no straggler write can re-create it.
	({ home, restore: restoreHome } = pinFixtureHome("runner-context-4576"));
	fs.mkdirSync(cwd, { recursive: true });
	fs.mkdirSync(path.join(home, "proj"), { recursive: true });
});

afterEach(() => {
	restoreHome();
	removeTempDirSync(tmp);
});

describe("resolveRunnerPath host-path normalization (#4576)", () => {
	it("expands a ~ file to $HOME instead of pinning it under the cwd", () => {
		expect(os.homedir()).toBe(home);
		const realFile = path.join(home, "proj", "a.ts");
		fs.writeFileSync(realFile, "export const a = 1;\n");
		expect(resolveRunnerPath(cwd, "~/proj/a.ts")).toBe(
			normalizeMapKey(realFile),
		);
		expect(resolveRunnerPath(cwd, "~/proj/a.ts")).not.toBe(
			normalizeMapKey(path.join(cwd, "~", "proj", "a.ts")),
		);
	});

	it("resolves a plain relative path against the given folder", () => {
		const realFile = path.join(cwd, "src", "b.ts");
		fs.mkdirSync(path.dirname(realFile), { recursive: true });
		fs.writeFileSync(realFile, "export const b = 1;\n");
		expect(resolveRunnerPath(cwd, "src/b.ts")).toBe(normalizeMapKey(realFile));
	});

	it("leaves ~user relative to the cwd, matching the host tool resolver", () => {
		expect(resolveRunnerPath(cwd, "~user/proj/a.ts")).toBe(
			normalizeMapKey(path.join(cwd, "~user", "proj", "a.ts")),
		);
	});
});

describe("a relative name belongs to the given folder (#6375)", () => {
	const write = (...parts: string[]) => {
		const file = path.join(...parts);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "x = 1\n");
		return file;
	};
	const dispatched = (folder: string, file: string) =>
		createDispatchContext(file, folder, pi, new FactStore()).filePath;

	// RECURRENCE GUARDED: a folder name equal to the cwd's was stripped.
	it("keeps a nested folder that has the project's own name", () => {
		const app = path.join(cwd, "app");
		const nested = write(app, "app", "mod.py");
		write(app, "mod.py");
		expect(dispatched(app, "app/mod.py")).toBe(normalizeMapKey(nested));
	});

	// RECURRENCE GUARDED: a deleted file took a same-named one higher up.
	it("keeps the name of a deleted file when a parent has that name", () => {
		const pkg = path.join(cwd, "pkg");
		fs.mkdirSync(pkg, { recursive: true });
		write(cwd, "gone.py");
		expect(dispatched(pkg, "gone.py")).toBe(
			normalizeMapKey(path.join(pkg, "gone.py")),
		);
	});
});
