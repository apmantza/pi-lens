import { homedir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

it.each([
	["invalid", "usage: node scripts/bench-discovery.mjs"],
	["lsp", "unsafe discovery root"],
	["graph", "unsafe discovery root"],
])("rejects %s at the worker home before discovery", async (route, reason) => {
	const cli = resolve("scripts/bench-discovery.mjs");
	const argv = process.argv;
	try {
		process.argv = [process.execPath, cli, route, homedir()];
		// Each CLI invocation needs a fresh entry module, not a cached rejection.
		await expect(import(`${pathToFileURL(cli).href}?${route}`)).rejects.toThrow(
			reason,
		);
	} finally {
		process.argv = argv;
	}
});
