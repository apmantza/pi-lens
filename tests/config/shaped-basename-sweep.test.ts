/**
 * Defect shape 2 (AGENTS.md): the last segment of a path is read by the path's
 * own shape at ONE seam, `basenameForShape` in `clients/path-utils.ts`.
 *
 * Recurrence this guards: eight copies of "pick win32 or the host by the path's
 * shape, then take the basename" (file-role twice, generated-artifacts,
 * formatters with a different predicate, bash-file-access, language-registry,
 * safe-spawn, render-compact) with four different predicates. Two of them were
 * wrong: `detectFileKind` and `getLanguageId` never picked a shape, so
 * `C:\\work\\Dockerfile` matched no basename pattern on POSIX, and the registry's
 * split on either separator read a POSIX `src\\Dockerfile` as a Dockerfile.
 *
 * STATE TABLE (written with the detector, after the fix: this routine had no
 * orchestrator to read it first; the seam change is covered by
 * `tests/clients/basename-for-shape-sites.test.ts`). Over comment-blanked source
 * of `clients/`, `tools/`, `mcp/` and `index.ts`, a file is ADMITTED to parse a
 * last segment by hand only through one of these forms, and every other form
 * refuses:
 *
 * | form                                                        | verdict            |
 * | ----------------------------------------------------------- | ------------------ |
 * | `basenameForShape(x)` from path-utils                        | admitted (no needle) |
 * | host-default `basename(x)` / `path.basename(x)`               | out of scope: not a shape pick (129 sites, uncounted) |
 * | a file naming `win32` or `posix` AND `basename`             | refused unless in ADMITTED_SHAPE_PICKS |
 * | a regex `.split(\\ and / class)` read through pop/at(-1)      | refused unless in ADMITTED_SPLITS |
 * | `lastIndexOf` of a backslash literal                         | refused unless in ADMITTED_SPLITS |
 * | anything else                                               | not read by this detector |
 *
 * KNOWN MISSED SHAPES (accepted floor): a last segment taken by `slice` over an
 * index computed by a helper in another file, and `basename` reached through a
 * computed key (`api["base" + "name"]`). Live population 0 on the authoring head.
 * A split bound to a name and indexed later (`parts[parts.length - 1]`) is also
 * missed: live population 1, `baseName` in `tools/render-compact.ts`, display only
 * with its own empty and trailing-separator contract (stays distributed).
 * The shape-pick needle is a co-occurrence (the path module's shape member and
 * `basename` in one file), so it over-reports: each admitted file says what its
 * shape pick is for.
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	assertNonEmptyScan,
	listSourceFiles,
	relativePosix,
	stripSource,
} from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);

/** Files that may name win32/posix beside basename, each with its reason. */
const ADMITTED_SHAPE_PICKS: Readonly<Record<string, string>> = {
	"clients/path-utils.ts":
		"the seam itself, plus its own nonexistent-tail walk",
	"clients/bash-file-access.ts":
		"a bash operand is POSIX text on every host, so the non-Windows arm is path.posix, not the host path",
	"clients/config-locations.ts":
		"basename of a toPosix() relative path, never a Windows-shaped input",
	"clients/config-resolve.ts":
		"compares posix relative paths from a config table",
	"clients/file-utils.ts": "path.posix.join of a slug, no last-segment read",
	"clients/installer/index.ts":
		"win32 is a platform-table key, not the path module",
	"clients/lsp/implicit-scope.ts": "path.posix.dirname of two slug paths",
	"clients/lsp/server-launch.ts":
		"picks the host platform's executable spelling for a host-native bin dir; its basename calls are host-default on a resolved host path (moved from clients/lsp/server.ts, #277)",
	"clients/lsp/server-roots.ts":
		"picks a shape for the root-ceiling containment test (moved from clients/lsp/server.ts, #277)",
	"clients/mcp/ipc.ts": "a socket endpoint name, always POSIX text",
	"clients/runtime-tool-result.ts":
		"the executable word of a shell command, read by either separator and stripped of .cmd/.exe: a Windows launcher spelled in bash",
	"clients/safe-spawn.ts":
		"keys a PATH entry by the explicit platform argument; its basename reads go through basenameForShape or the host path",
	"clients/tool-cwd.ts":
		"picks a shape to relate a server root to a marker; its basename call is host-default on a host-native anchor file",
};

/** Files that may split on either separator, each with its reason. */
const ADMITTED_SPLITS: Readonly<Record<string, string>> = {
	"clients/safe-spawn.ts":
		"a spawn command may be a Windows relative path (.\\npx.cmd) on a Windows host; only an offline env var depends on it, and a cell needs a real spawn",
};

export interface ShapedBasenameHit {
	needle: "shape-pick" | "either-separator-split" | "backslash-lastindexof";
	line: number;
}

/** Scan one file's source; `blank` and `keep` are the two strip policies. */
export function scanShapedBasename(source: string): ShapedBasenameHit[] {
	const blank = stripSource(source);
	const keep = stripSource(source, { strings: "keep" });
	const hits: ShapedBasenameHit[] = [];
	const lineOf = (index: number): number =>
		source.slice(0, index).split("\n").length;
	if (/\b(?:win32|posix)\b/.test(blank) && /\bbasename\b/.test(blank)) {
		const at = blank.search(/\b(?:win32|posix)\b/);
		hits.push({ needle: "shape-pick", line: lineOf(at) });
	}
	for (const match of keep.matchAll(
		/\.split\(\/(.{1,40}?)\/[a-z]*\)(?:\.filter\(Boolean\))?\.(?:pop\(\)|at\(-1\))/g,
	)) {
		const body = match[1] ?? "";
		// Both separators in one pattern: an escaped backslash and a slash.
		if (/\\\\/.test(body) && body.includes("/")) {
			hits.push({
				needle: "either-separator-split",
				line: lineOf(match.index),
			});
		}
	}
	for (const match of keep.matchAll(/lastIndexOf\(\s*["'`]\\\\+["'`]/g)) {
		hits.push({ needle: "backslash-lastindexof", line: lineOf(match.index) });
	}
	return hits;
}

function populationFiles(): string[] {
	const roots = ["clients", "tools", "mcp"].flatMap((root) =>
		listSourceFiles(path.join(REPO_ROOT, root)),
	);
	return [...roots, path.join(REPO_ROOT, "index.ts")];
}

describe("last-segment reads go through basenameForShape (shape 2)", () => {
	it(
		"no file outside the admission tables picks a path shape or splits on both separators by hand",
		() => {
			const files = populationFiles();
			assertNonEmptyScan("shaped-basename population", files.length, 200);
			const refused: string[] = [];
			const seenAdmitted = new Set<string>();
			for (const file of files) {
				const rel = relativePosix(REPO_ROOT, file);
				const hits = scanShapedBasename(readFileSync(file, "utf8"));
				for (const hit of hits) {
					const table =
						hit.needle === "shape-pick"
							? ADMITTED_SHAPE_PICKS
							: ADMITTED_SPLITS;
					if (rel in table) seenAdmitted.add(rel);
					else refused.push(`${rel}:${hit.line} ${hit.needle}`);
				}
			}
			expect(refused).toEqual([]);
			// A stale admission is a finding: every entry still matches its file.
			const admitted = [
				...Object.keys(ADMITTED_SHAPE_PICKS),
				...Object.keys(ADMITTED_SPLITS),
			];
			expect(admitted.filter((rel) => !seenAdmitted.has(rel))).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	// Plants the author did not design the needles around (shape 69): each must
	// red, so a spelling that slips past the detector is a finding here.
	describe("plants", () => {
		const reads = (source: string): string[] =>
			scanShapedBasename(source).map((hit) => hit.needle);

		it("reds a hand-rolled shape pick through an alias of path.win32", () => {
			expect(
				reads(
					'import * as path from "node:path";\nconst w = path.win32;\nexport const f = (p: string) => w.basename(p);\n',
				),
			).toContain("shape-pick");
		});

		it("reds a shape pick through a destructured basename", () => {
			expect(
				reads(
					'import { win32 } from "node:path";\nconst { basename: b } = win32;\nexport const f = (p: string) => b(p);\n',
				),
			).toContain("shape-pick");
		});

		it("reds a shape chosen in another binding and applied later", () => {
			expect(
				reads(
					"import path from 'node:path';\nconst api = p.startsWith('C:') ? path.win32 : path.posix;\nexport const f = (p: string) => api.basename(p);\n",
				),
			).toContain("shape-pick");
		});

		it("reds an either-separator split read through at(-1) and through pop", () => {
			expect(
				reads("export const f = (p: string) => p.split(/[\\\\/]+/).at(-1);\n"),
			).toContain("either-separator-split");
			expect(
				reads("export const f = (p: string) => p.split(/[/\\\\]/).pop();\n"),
			).toContain("either-separator-split");
		});

		it("reds a backslash lastIndexOf", () => {
			expect(
				reads(
					"export const f = (p: string) => p.slice(p.lastIndexOf('\\\\') + 1);\n",
				),
			).toContain("backslash-lastindexof");
		});

		it("does not read a comment or a string that quotes the needle", () => {
			expect(
				reads(
					'// path.win32.basename(x)\nexport const s = "win32 basename";\n',
				),
			).toEqual([]);
		});

		it("admits the seam call and a host-default basename", () => {
			expect(
				reads(
					'import { basename } from "node:path";\nexport const f = (p: string) => basename(p);\n',
				),
			).toEqual([]);
		});
	});
});
