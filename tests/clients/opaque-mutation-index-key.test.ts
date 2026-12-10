// flake-shape: real-process-spawn — the subject is git's own index text: the scan runs a real `git ls-files --stage` and `git hash-object` over a real conflicted repo and compares the path text git prints with the key the scan builds, so a stubbed git would compare the key with itself.
// flake-shape: in-process-mock — native path semantics are the host boundary: `path.relative` answers the Windows backslash spelling on every host, so the Linux lane reproduces the win32 key defect (#5973, shape 35); a no-op on win32.
// lane: windows-vitest — admitted in WINDOWS_LANE_ADMISSIONS: on a Windows host the injected seam is the identity and the real `path.relative` emits the backslash key.
/**
 * #5973: the conflict-side stage lookup (#5896 round 2, R4) keys git's
 * `ls-files --stage` output, which is always `/`-separated, so the key built
 * from `path.relative` must be too. On win32 `path.relative` emits `src\a.ts`;
 * the lookup then missed every file below the repo root, a `git checkout
 * --theirs` restore kept the agent's credit, and no Linux cell could see it
 * (shape 35). The seam below gives every host the Windows spelling.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The Windows spelling of `path.relative` on a POSIX host; a no-op on win32,
// where the native function already answers it. Nothing else in `node:path`
// is touched, so git, the status read and the key forms stay real.
vi.mock("node:path", async (original) => {
	const actual = await original<typeof import("node:path")>();
	return {
		...actual,
		relative: (from: string, to: string) =>
			process.platform === "win32"
				? actual.relative(from, to)
				: actual.relative(from, to).replaceAll("/", "\\"),
	};
});

import { execSync } from "../support/git-fixture-env.js";
import { recoverOpaqueChangesViaGit } from "../../clients/opaque-mutation-scan.js";
import { normalizeMapKey } from "../../clients/path-utils.js";
import { removeTempDirSync } from "./test-utils.js";

let repoDir = "";

beforeEach(() => {
	repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-opaque-index-key-"));
});

afterEach(() => {
	removeTempDirSync(repoDir);
});

/** A repo where `rel` conflicts: `master` holds "local", `incoming` holds "incoming". */
function conflictedRepo(rel: string): string {
	const file = path.join(repoDir, ...rel.split("/"));
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "base\n");
	execSync(
		"git init -q && git config user.email t@t.local && git config user.name t && git add -A && git commit -qm base",
		{ cwd: repoDir },
	);
	execSync("git checkout -qb incoming", { cwd: repoDir });
	fs.writeFileSync(file, "incoming\n");
	execSync("git add -A && git commit -qm incoming", { cwd: repoDir });
	execSync("git checkout -q master", { cwd: repoDir });
	fs.writeFileSync(file, "local\n");
	execSync("git add -A && git commit -qm local", { cwd: repoDir });
	// The merge conflicts and exits non-zero; the conflict is the fixture.
	try {
		execSync("git merge incoming", { cwd: repoDir, stdio: "ignore" });
	} catch {
		/* expected */
	}
	return file;
}

const restore = (file: string) =>
	recoverOpaqueChangesViaGit(repoDir, Date.now() - 60_000, {
		vcsRestoredScopes: [file],
		vcsConflictSides: { [file]: 3 },
	});

describe("conflict-side stage lookup key (#5973)", () => {
	it.each(["src/conflict.ts", "src/deep/nested/conflict.ts"])(
		"withholds the credit of a --theirs restore below the repo root: %s",
		{ timeout: 30_000 },
		async (rel) => {
			const file = conflictedRepo(rel);
			execSync("git checkout --theirs -- " + JSON.stringify(rel), {
				cwd: repoDir,
			});

			const outcome = await restore(file);

			expect(outcome.verdict).toBe("recovered");
			expect(outcome.vcsRestoredWithheld).toEqual([normalizeMapKey(file)]);
		},
	);

	it(
		"withholds a root-level restore (the key had no separator, so it always matched)",
		{
			timeout: 30_000,
		},
		async () => {
			const file = conflictedRepo("conflict.ts");
			execSync("git checkout --theirs -- conflict.ts", { cwd: repoDir });

			const outcome = await restore(file);

			expect(outcome.vcsRestoredWithheld).toEqual([normalizeMapKey(file)]);
		},
	);

	it(
		"keeps the credit of a file the agent edited after the restore",
		{
			timeout: 30_000,
		},
		async () => {
			const file = conflictedRepo("src/conflict.ts");
			execSync("git checkout --theirs -- src/conflict.ts", { cwd: repoDir });
			fs.writeFileSync(file, "agent edit\n");

			const outcome = await restore(file);

			expect(outcome.verdict).toBe("recovered");
			expect(outcome.paths).toEqual([normalizeMapKey(file)]);
			expect(outcome.vcsRestoredWithheld).toBeUndefined();
		},
	);
});
