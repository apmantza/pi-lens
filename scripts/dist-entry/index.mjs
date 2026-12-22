// pi-lens extension entry. `scripts/bundle-dist.mjs` copies this file to
// dist/index.js; the extension itself is in core.cjs beside it (#6473).
//
// WHY TWO FILES. pi installs a package without its peer dependencies, so the
// two host modules imported below are not on disk. Node therefore cannot load
// this file itself, and pi's loader runs Babel over it and serves the imports
// from pi's own copies. While the whole bundle was in this file, that transform
// took 7 to 9 s and 1.2 GB on the first start after every install. Now the
// loader transforms only this file, and Node loads core.cjs. Keep it small, and
// keep every import of a host module here: core.cjs cannot resolve one.
import { createRequire } from "node:module";
import * as piTui from "@earendil-works/pi-tui";
import * as typebox from "typebox";

// core.cjs reads the host modules from this slot in its first statement (the
// banner in scripts/bundle-dist.mjs), and never after.
const HOST_MODULES = Symbol.for("pi-lens.host-modules");

function loadCore() {
	const require = createRequire(import.meta.url);
	const file = require.resolve("./core.cjs");
	// pi evaluates this file again on /reload. Without this, Node would answer
	// with the core it already has, and an update would need a restart.
	delete require.cache[file];
	globalThis[HOST_MODULES] = {
		typebox,
		"@earendil-works/pi-tui": piTui,
	};
	try {
		return require(file);
	} finally {
		delete globalThis[HOST_MODULES];
	}
}

const core = loadCore();

export const createHostPorts = core.createHostPorts;

// The host SDK import has to be in this file: pi's loader serves it from the
// running pi, and Node, which loads core.cjs, would not find it.
export default (pi) =>
	core.default(pi, () => import("@earendil-works/pi-coding-agent"));
