/**
 * `npm pack` through the repo's pinned npm, for tests that judge a tarball.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export const npx = process.platform === "win32" ? "npx.cmd" : "npx";

// #3885: run the real pack through the repo's pinned npm -- the same
// `npx -y "npm@<packageManager>"` argv `release.yml` and `ci.yml` publish and
// install with. A host on npm 9 (pacote@13) does not forward `script-shell` to
// the `prepare` lifecycle `npm pack` runs for a directory (`pacote/lib/dir.js`
// `_prepareDir` builds its runScript options without `scriptShell`), so the
// #2652 forced-failure wrapper in packaging-pack-manifest is inert and the pack
// wrongly exits 0; npm 10+ forwards it. #6480: npm 9 and 10 also run `prepare`
// under `--ignore-scripts`, which rebuilds the artifact the test judges.
const npmPin = String(
	(
		JSON.parse(
			fs.readFileSync(
				path.join(import.meta.dirname, "../..", "package.json"),
				"utf8",
			),
		) as { packageManager?: string }
	).packageManager ?? "",
).replace(/^npm@/, "");

export function pinnedPackArgs(extra: string[]): string[] {
	return ["-y", `npm@${npmPin}`, "pack", ...extra];
}
