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
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as piTui from "@earendil-works/pi-tui";
import * as typebox from "typebox";

function loadCore() {
	const require = createRequire(import.meta.url);
	const file = require.resolve("./core.cjs");
	// pi evaluates this file again on /reload and when a second session starts
	// in another folder. Reuse the loaded core while its bytes are unchanged,
	// and replace it on /reload only after an update (#6905).
	const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
	const cached = require.cache[file]?.exports;
	if (cached?.__piLensCoreDigest === digest) return cached.__piLensCore;
	delete require.cache[file];
	const factory = require(file);
	const core = factory({ typebox, "@earendil-works/pi-tui": piTui });
	factory.__piLensCoreDigest = digest;
	factory.__piLensCore = core;
	return core;
}

const core = loadCore();

export const createHostPorts = core.createHostPorts;

// The host SDK import has to be in this file: pi's loader serves it from the
// running pi, and Node, which loads core.cjs, would not find it.
export default (pi) =>
	core.default(pi, () => import("@earendil-works/pi-coding-agent"));
