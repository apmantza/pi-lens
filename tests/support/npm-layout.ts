import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);

/**
 * The built entry: the tests over this layout need `npm run build:dist`. The
 * entry and not the core, so a bundle without a core fails them (#6473).
 */
export const distEntry = path.join(repoRoot, "dist", "index.js");

/**
 * Lay out the built package under `dir` as pi's npm install leaves it: the
 * published files beside pi-lens's runtime dependencies, and none of its peer
 * dependencies (`npm install --legacy-peer-deps`, pi 1.11.0
 * `package-manager.js`). `dir` must be outside the repo: from inside it, Node
 * finds the checkout's own `typebox` and `@earendil-works/pi-tui`, which is the
 * difference between this layout and a dev checkout (#6473).
 *
 * `dist/` and the entry files are copies, so a test can edit them; the asset
 * directories and the dependencies are links. With `tarball` (an `npm pack`
 * output) the package is that archive unpacked, so it holds what would be
 * published and nothing else. Returns the package directory.
 */
export function createNpmLayout(dir: string, tarball?: string): string {
	const manifest = JSON.parse(
		fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
	) as {
		files: string[];
		dependencies?: Record<string, string>;
		optionalDependencies?: Record<string, string>;
	};
	const nodeModules = path.join(dir, "node_modules");
	const packageDir = path.join(nodeModules, "pi-lens");
	fs.mkdirSync(path.join(packageDir, "dist"), { recursive: true });
	if (tarball === undefined)
		fs.copyFileSync(
			path.join(repoRoot, "package.json"),
			path.join(packageDir, "package.json"),
		);
	else
		// Relative, with no drive letter: GNU tar reads `C:` as a remote host.
		execFileSync(
			"tar",
			["-xzf", path.relative(packageDir, tarball), "--strip-components=1"],
			{ cwd: packageDir, stdio: "pipe" },
		);
	for (const pattern of tarball === undefined ? manifest.files : []) {
		for (const entry of fs.globSync(pattern.replace(/\/$/, ""), {
			cwd: repoRoot,
		})) {
			const source = path.join(repoRoot, entry);
			const target = path.join(packageDir, entry);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			if (fs.statSync(source).isDirectory() && !entry.startsWith("dist"))
				fs.symlinkSync(source, target, "junction");
			else fs.cpSync(source, target, { recursive: true });
		}
	}
	for (const name of Object.keys({
		...manifest.dependencies,
		...manifest.optionalDependencies,
	})) {
		const source = path.join(repoRoot, "node_modules", name);
		if (!fs.existsSync(source)) continue;
		const target = path.join(nodeModules, name);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.symlinkSync(fs.realpathSync(source), target, "junction");
	}
	return packageDir;
}
