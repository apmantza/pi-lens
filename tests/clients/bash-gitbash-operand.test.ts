// flake-shape: in-process-mock — the filesystem is the host boundary: no `C:\` volume exists on a POSIX CI host, so `statSync` answers for the one native drive path the read case names; the bash operand scan, the path helpers and the platform seam are real (#5972).
import { describe, expect, it, vi } from "vitest";
import {
	extractDeletedPathsFromCommand,
	extractReadPathsFromCommand,
	extractWrittenPathsFromCommand,
	scanShellWriteScopes,
} from "../../clients/bash-file-access.js";
import { resolveGitTargetDirectory } from "../../clients/git-guard.js";
import {
	normalizeHostToolPath,
	normalizeMapKey,
	shellDriveToNativePath,
} from "../../clients/path-utils.js";
import { withPlatform } from "../support/platform-stub.js";

vi.mock("node:fs", async (original) => {
	const actual = await original<typeof import("node:fs")>();
	return {
		...actual,
		statSync: (...args: Parameters<typeof actual.statSync>) =>
			String(args[0]) === String.raw`C:\repo\a.ts`
				? { isFile: () => true, isDirectory: () => false }
				: actual.statSync(...args),
	};
});

// The key pi's own read and edit tools give the same file: they resolve the
// path to its native drive spelling before keying (#5972).
const HOST_SPELLING = "C:/repo/a.ts";
const NATIVE = String.raw`C:\repo\a.ts`;
const CWD = String.raw`C:\work`;

const DRIVE_FORMS = [
	["Git Bash", "/c/repo/a.ts"],
	["Git Bash, upper-case drive", "/C/repo/a.ts"],
	["Cygwin", "/cygdrive/c/repo/a.ts"],
	// pi's `normalizeWindowsShellPath` also maps the WSL mount, so its own
	// tools and a bash operand must agree on that spelling too.
	["WSL", "/mnt/c/repo/a.ts"],
] as const;

describe("a Git Bash drive operand keys as the file the host tools track (#5972)", () => {
	// Recurrence: #5972. `operandPath` returned `/c/repo/a.ts` as spelled, so a
	// bash write retired or credited a key (`/c/repo/a.ts`) that names no file
	// while the host tools key the same file `c:/repo/a.ts`.
	it.each(DRIVE_FORMS)(
		"maps a %s redirect target to the native drive path",
		(_label, operand) => {
			const written = withPlatform("win32", () => {
				const files = extractWrittenPathsFromCommand(
					`echo x > ${operand}`,
					CWD,
				);
				return files.map((file) => [file, normalizeMapKey(file)]);
			});
			expect(written).toEqual([
				[NATIVE, withPlatform("win32", () => normalizeMapKey(HOST_SPELLING))],
			]);
			expect(written[0][1]).toBe("c:/repo/a.ts");
		},
	);

	// Recurrence: #5972. The read credit stats the operand; `/c/repo/a.ts`
	// resolves to `C:\c\repo\a.ts` on Windows and the stat failed, so no span
	// registered and the next edit met the zero-read gate.
	it("credits a read of a Git Bash operand under the native path", () => {
		const spans = withPlatform("win32", () =>
			extractReadPathsFromCommand("cat /c/repo/a.ts", CWD),
		);
		expect(spans.map((span) => span.filePath)).toEqual([NATIVE]);
	});

	it("names the native path for a delete and a move destination", () => {
		withPlatform("win32", () => {
			expect(extractDeletedPathsFromCommand("rm /c/repo/a.ts", CWD)).toEqual([
				NATIVE,
			]);
			expect(extractWrittenPathsFromCommand("mv -t /c/repo b.ts", CWD)).toEqual(
				[String.raw`C:\repo\b.ts`],
			);
		});
	});

	// Recurrence: #5972. `cd /c/repo` named `/c/repo`, so every relative
	// operand after it resolved under `C:\c\repo`.
	it("reads a cd target in the same dialect", () => {
		const scan = withPlatform("win32", () =>
			scanShellWriteScopes("cd /c/repo && echo x > /c/repo/a.ts", CWD),
		);
		expect(scan.cdTargets).toEqual([String.raw`C:\repo`]);
		expect(scan.written).toEqual([NATIVE]);
	});

	// Recurrence: #5972. The shared-checkout guard resolves `git -C DIR` through
	// `resolveGitTargetDirectory`; `-C /c/repo` named `C:\c\repo`, which is no
	// worktree, so the guard logged `not_a_git_worktree` and allowed the command.
	it.each([
		[["git", "-C", "/c/repo", "reset", "--hard"]],
		[["git", "-C/c/repo", "reset", "--hard"]],
		[["git", "--work-tree=/c/repo", "reset", "--hard"]],
		[["git", "--work-tree", "/cygdrive/c/repo", "reset", "--hard"]],
	])("targets the native drive directory for git %j", (tokens) => {
		expect(
			withPlatform("win32", () => resolveGitTargetDirectory(tokens, CWD)),
		).toBe(String.raw`C:\repo`);
	});

	// Recurrence: a POSIX host has a real `/c` directory; mapping it there
	// would credit a file the command never touched (#5972 acceptance).
	it("keeps /c/repo/a.ts a real directory path on a POSIX host", () => {
		withPlatform("linux", () => {
			expect(
				extractWrittenPathsFromCommand("echo x > /c/repo/a.ts", "/work"),
			).toEqual(["/c/repo/a.ts"]);
			expect(scanShellWriteScopes("cd /c/repo", "/work").cdTargets).toEqual([
				"/c/repo",
			]);
			expect(shellDriveToNativePath("/c/repo/a.ts")).toBeUndefined();
			expect(
				resolveGitTargetDirectory(["git", "-C", "/c/repo", "status"], "/work"),
			).toBe("/c/repo");
		});
	});

	// Recurrence: a gate that maps more than the drive form would rewrite
	// paths bash never meant as a drive. Every spelling that is not
	// `/<letter>[/...]` or its cygdrive/mnt form keeps its spelling.
	it.each([
		"/cc/repo/a.ts",
		"/usr/bin/a.ts",
		"//server/share/a.ts",
		"/cygdrive/cc/a.ts",
		"/cygdrive/a.ts/x",
		"C:/repo/a.ts",
		String.raw`C:\repo\a.ts`,
		"/c\\repo\\a.ts",
	])("keeps %s as spelled on win32", (operand) => {
		expect(withPlatform("win32", () => shellDriveToNativePath(operand))).toBe(
			undefined,
		);
	});

	// Recurrence: #5972 folded pi's host-tool mapping onto the same helper; no
	// Linux-lane test read `normalizeHostToolPath`'s drive arm, so dropping it
	// stayed green.
	it("maps the host tool path through the same helper, on win32 only", () => {
		expect(
			withPlatform("win32", () => normalizeHostToolPath("/c/repo/a.ts")),
		).toBe(NATIVE);
		expect(
			withPlatform("linux", () => normalizeHostToolPath("/c/repo/a.ts")),
		).toBe("/c/repo/a.ts");
	});

	it("maps a bare drive root and a trailing slash", () => {
		withPlatform("win32", () => {
			expect(shellDriveToNativePath("/c")).toBe("C:\\");
			expect(shellDriveToNativePath("/c/")).toBe("C:\\");
			expect(shellDriveToNativePath("/cygdrive/d/x")).toBe(String.raw`D:\x`);
		});
	});
});
