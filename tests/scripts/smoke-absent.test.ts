/**
 * Hiding a tool for the `absent` event when the PATH holds an entry that cannot
 * be stat'ed (#6475): a Windows runner's app execution alias aborted the whole
 * row with `EACCES ... stat`.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hiddenPath } from "../../scripts/lib/smoke-absent.mjs";
import { setupTestEnvironment } from "../clients/test-utils.js";

afterEach(() => vi.restoreAllMocks());

function pathDir(root: string, ...names: string[]) {
	const dir = path.join(root, "bin");
	fs.mkdirSync(dir);
	for (const name of names) fs.writeFileSync(path.join(dir, name), "");
	return dir;
}

const failing = (code: string) =>
	Object.assign(new Error(`${code}: permission denied, stat`), { code });

/** What a lookup of `name` on the built PATH finds. */
const reaches = (built: string, name: string) =>
	built
		.split(path.delimiter)
		.filter(Boolean)
		.some((dir) => fs.existsSync(path.join(dir, name)));

function build(code: string, run: (made: () => string, dir: string) => void) {
	const env = setupTestEnvironment("pi-lens-hidden-path-");
	try {
		const dir = pathDir(env.tmpDir, "alias.exe", "kept", "python");
		const link = fs.symlinkSync;
		vi.spyOn(fs, "symlinkSync").mockImplementation((target, at, type) => {
			if (String(target).endsWith("alias.exe")) throw failing(code);
			link(target, at, type);
		});
		run(
			() => hiddenPath(dir, ["python"], path.join(env.tmpDir, "shadow")),
			dir,
		);
	} finally {
		env.cleanup();
	}
}

describe("hiddenPath over an entry that cannot be stat'ed", () => {
	it("leaves the entry out, keeps the rest and hides the program", () => {
		build("EACCES", (made) => {
			const built = made();
			expect(reaches(built, "kept")).toBe(true);
			expect(reaches(built, "alias.exe")).toBe(false);
			expect(reaches(built, "python")).toBe(false);
		});
	});

	it("fails on any other error", () => {
		build("EPERM", (made) => expect(made).toThrow("EPERM"));
	});
});

describe("hiddenPath over a directory that cannot be listed", () => {
	const unlisted = (held: string, lstat?: string) => {
		const env = setupTestEnvironment("pi-lens-hidden-path-");
		try {
			const dir = pathDir(env.tmpDir, held);
			vi.spyOn(fs, "readdirSync").mockImplementation(() => {
				throw failing("EACCES");
			});
			if (lstat)
				vi.spyOn(fs, "lstatSync").mockImplementation(() => {
					throw failing(lstat);
				});
			const built = hiddenPath(
				dir,
				["python"],
				path.join(env.tmpDir, "shadow"),
			);
			return built === dir ? "kept" : built;
		} finally {
			env.cleanup();
		}
	};

	// An empty PATH entry is the current directory on POSIX (#6808 review).
	it("leaves no empty entry where it was, before a kept directory", () => {
		const env = setupTestEnvironment("pi-lens-hidden-path-");
		try {
			const dir = pathDir(env.tmpDir, "python");
			const kept = path.join(env.tmpDir, "kept");
			fs.mkdirSync(kept);
			const list = fs.readdirSync;
			vi.spyOn(fs, "readdirSync").mockImplementation(((target: string) => {
				if (target === dir) throw failing("EACCES");
				return list(target);
			}) as typeof fs.readdirSync);
			const built = hiddenPath(
				[dir, kept].join(path.delimiter),
				["python"],
				path.join(env.tmpDir, "shadow"),
			);
			expect(built.split(path.delimiter)).toEqual([kept]);
		} finally {
			env.cleanup();
		}
	});

	it("drops it when it holds the program", () => {
		expect(unlisted("python")).toBe("");
	});

	it("drops it when that cannot be told", () => {
		expect(unlisted("other", "EACCES")).toBe("");
	});

	it("keeps it when it provably holds none", () => {
		expect(unlisted("other")).toBe("kept");
	});
});
