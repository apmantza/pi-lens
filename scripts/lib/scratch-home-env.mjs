import * as fs from "node:fs";
import * as path from "node:path";

/**
 * The home pin an operator script or gate gives every child it spawns (#4789,
 * AGENTS.md shape 82: one home variable pinned, the rest left at the real
 * home). `home` becomes HOME and USERPROFILE (`os.homedir()`'s source on
 * Windows), the three XDG base directories sit under it, and `lensHome` is
 * PI_LENS_HOME (default: `home`). It reads no `process.env`, so the caller
 * decides whether the pin lands in a child env object or in `process.env`
 * itself. It creates the config directory: opengrep 2.2.0 exits 2 on every call
 * when XDG_CONFIG_HOME names a missing one.
 */
export function scratchHomeEnv(home, lensHome = home) {
	const config = path.join(home, ".config");
	fs.mkdirSync(config, { recursive: true });
	return {
		HOME: home,
		USERPROFILE: home,
		XDG_CONFIG_HOME: config,
		XDG_CACHE_HOME: path.join(home, ".cache"),
		XDG_DATA_HOME: path.join(home, ".local", "share"),
		PI_LENS_HOME: lensHome,
	};
}
