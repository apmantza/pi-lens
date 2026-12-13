// #5994 r2 V6: `--import` preload for the real MCP server child. A module
// customization hook rewrites the server's own `clients/hook-budgets.js` as it
// loads, so the turn_end wall is 1 ms. A cold `pilens_turn_end` then always
// takes the cut branch, through the server's real reply path. Nothing else in
// the server changes.
import { register } from "node:module";
import { isMainThread } from "node:worker_threads";

// The hooks run on their own thread, which loads this file again.
if (isMainThread) register(import.meta.url);

export async function load(url, context, nextLoad) {
	const loaded = await nextLoad(url, context);
	if (!url.endsWith("/clients/hook-budgets.js")) return loaded;
	const source =
		typeof loaded.source === "string"
			? loaded.source
			: new TextDecoder().decode(loaded.source);
	return {
		...loaded,
		source: source.replace(/\bturn_end:\s*\d+,/, "turn_end: 1,"),
	};
}
