#!/usr/bin/env node
/**
 * What one local nightly run will do (#6498): which fixtures each harness layer
 * runs, and which registry servers the shared install recipe must provide. It
 * runs in the container against the source under test and reads that source's
 * own tables, so no list of fixtures is kept here.
 *
 *   plan.mjs <source dir> <layer,layer> [name...]
 *
 * A name is a fixture (`rust-borrow`) or a registry server id (`rust`, which
 * selects every fixture that runs it); none selects every fixture. Prints the
 * plan as JSON; exits 64 on a name that selects nothing.
 */
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const [root, layerList, ...names] = process.argv.slice(2);
const load = (rel) => import(pathToFileURL(path.join(root, rel)).href);

const harness = await load("scripts/smoke-tools.mjs");
const { CASCADE_FIXTURES } = await load("scripts/lib/lsp-cascade-smoke.mjs");
const { getServersForFileWithConfig } = await load(
	"dist/clients/lsp/config.js",
);
const { isAuxiliary } = await load("dist/clients/lsp/server-traits.js");

/** The registry servers a fixture runs; none for a server of its own. */
function serversOf(fx) {
	if (fx.customServer) return [];
	if (fx.auxiliaryServerIds?.length) return [...fx.auxiliaryServerIds];
	const named = fx.expectServerId ?? fx.serverId;
	if (named) return [named];
	const primary = getServersForFileWithConfig(path.join("/proj", fx.file)).find(
		(server) => !isAuxiliary(server),
	);
	return primary ? [primary.id] : [];
}

const LAYERS = {
	lsp: harness.LSP_FIXTURES,
	"lsp-gate": harness.lspGatePopulation().gated,
	"lens-full": harness.lensFullPopulation(),
	"lsp-cascade": CASCADE_FIXTURES,
	"lsp-budgets": harness.productionBudgetPopulation(),
};

const matches = (fx, name) => fx.lang === name || serversOf(fx).includes(name);
const all = Object.values(LAYERS).flat();
const unknown = names.filter((name) => !all.some((fx) => matches(fx, name)));
if (unknown.length > 0) {
	console.error(`no fixture and no server is named: ${unknown.join(", ")}`);
	process.exit(64);
}
const picked = (fx) =>
	names.length === 0 || names.some((name) => matches(fx, name));

const layers = {};
for (const layer of layerList.split(",")) {
	const langs = [...new Set(LAYERS[layer].filter(picked).map((fx) => fx.lang))];
	if (langs.length > 0) layers[layer] = langs;
}
const servers = [...new Set(all.filter(picked).flatMap(serversOf))].sort();
console.log(JSON.stringify({ layers, servers }));
