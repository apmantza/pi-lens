/**
 * The `absent` event of the linter nightly (#6744): one linter through real
 * dispatch with its tool not findable and installs off. It runs in its own
 * process, so no earlier lookup's latch or cache answers for it, and in its own
 * environment, so the user's installs are never touched.
 */

import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

/** What a spawn of a hidden command is turned into: a file that is not there. */
export const HIDDEN_COMMAND = path.join(path.sep, "pi-lens-hidden-command");

/**
 * In this process, a spawn of a hidden command fails as a missing one, however
 * it is spelled. PATH cannot hide the install places a client names in full
 * (`/usr/local/go/bin/go`), and a list of them would be this host's only.
 */
export function hideSpawns(hidden) {
	const names = new Set(hidden);
	const hides = (command) => {
		const name = path.basename(String(command)).toLowerCase();
		return names.has(name.replace(/\.(exe|cmd|bat)$/, ""));
	};
	// A client may take a file it finds for an installed tool without running
	// it (the toolchain sweep does). A directory of that name is no command.
	const exists = fs.existsSync;
	// One that cannot be stat'ed counts as the command, so it stays hidden.
	const isFile = (target) => {
		try {
			return fs.statSync(target).isFile();
		} catch {
			return true;
		}
	};
	fs.existsSync = (target) =>
		exists(target) && !(hides(target) && isFile(target));
	for (const method of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
		const real = childProcess[method];
		childProcess[method] = (command, ...rest) =>
			real(hides(command) ? HIDDEN_COMMAND : command, ...rest);
	}
	syncBuiltinESMExports();
}

/** `$PATH` with every command named in `hidden` gone, in `shadowRoot`. */
export function hiddenPath(searchPath, hidden, shadowRoot) {
	const names = new Set(
		hidden.flatMap((name) => [
			name,
			`${name}.exe`,
			`${name}.cmd`,
			`${name}.bat`,
		]),
	);
	// A directory that cannot be listed stays only when it provably holds none.
	const mayHold = (dir) =>
		[...names].some((name) => {
			try {
				fs.lstatSync(path.join(dir, name));
				return true;
			} catch (err) {
				return err.code !== "ENOENT" && err.code !== "ENOTDIR";
			}
		});
	return searchPath
		.split(path.delimiter)
		.filter(Boolean)
		.map((dir, index) => {
			let entries;
			try {
				entries = fs.readdirSync(dir);
			} catch {
				return mayHold(dir) ? "" : dir;
			}
			if (!entries.some((entry) => names.has(entry))) return dir;
			const shadow = path.join(shadowRoot, String(index));
			fs.mkdirSync(shadow, { recursive: true });
			for (const entry of entries) {
				if (names.has(entry)) continue;
				try {
					fs.symlinkSync(path.join(dir, entry), path.join(shadow, entry));
				} catch (err) {
					// Windows stats the target first, and an app execution alias
					// refuses that. Left out, it is only one more command not found.
					if (err.code !== "EACCES") throw err;
				}
			}
			return shadow;
		})
		.filter(Boolean)
		.join(path.delimiter);
}

/**
 * The child's environment: the hidden names off `PATH`; an empty home, pi-lens
 * home and package-manager prefix, so no global or managed bin dir holds them.
 */
export function absentEnv(env, hidden, root, merge) {
	const dir = (name) => {
		const made = path.join(root, name);
		fs.mkdirSync(made, { recursive: true });
		return made;
	};
	// `merge` is `mergeWindowsEnvironment`: one spelling of each name survives.
	return merge(env, {
		PATH: hiddenPath(env.PATH ?? env.Path ?? "", hidden, dir("path")),
		HOME: dir("home"),
		USERPROFILE: dir("home"),
		APPDATA: dir("appdata"),
		PI_LENS_HOME: dir("pi-lens"),
		PILENS_DATA_DIR: dir("data"),
		npm_config_prefix: dir("npm"),
		PNPM_HOME: dir("pnpm"),
		BUN_INSTALL: dir("bun"),
		GOPATH: dir("go"),
		CARGO_HOME: dir("cargo"),
		PI_LENS_DISABLE_TOOL_INSTALL: "1",
	});
}
