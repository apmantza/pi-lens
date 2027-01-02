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
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	addToolchainServers,
	programFixtures,
	refusal,
	select,
} from "./select.mjs";

const [root, layerList, ...names] = process.argv.slice(2);
const load = (rel) => import(pathToFileURL(path.join(root, rel)).href);

const harness = await load("scripts/smoke-tools.mjs");
const { CASCADE_FIXTURES } = await load("scripts/lib/lsp-cascade-smoke.mjs");
const { agedAnswerPopulation } = await load(
	"scripts/lib/drive-aged-answer.mjs",
);
const { getServersForFileWithConfig } = await load(
	"dist/clients/lsp/config.js",
);
const { isAuxiliary } = await load("dist/clients/lsp/server-traits.js");
const { TOOLS } = await load("dist/clients/installer/index.js");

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

// #6475: the linter layer is alone, so its names pick no server to provision.
// A `--ref` from before the whole-project rows has only the per-file names.
const linterPopulation = async () => {
	const scanners = "scripts/lib/smoke-scanner-events.mjs";
	const names = fs.existsSync(path.join(root, scanners))
		? (await load(scanners)).nightlyNames()
		: (await load("scripts/lib/smoke-linter-events.mjs")).linterNames();
	return { linters: names.map((lang) => ({ lang })) };
};
// #6475: a fixture table's layer starts no server either.
const tables = {
	format: "FORMAT_FIXTURES",
	autofix: "AUTOFIX_FIXTURES",
	"test-runners": "TEST_RUNNER_FIXTURES",
};
const alone = layerList === "linters" || Object.hasOwn(tables, layerList);
const LAYERS =
	layerList === "linters"
		? await linterPopulation()
		: alone
			? { [layerList]: harness[tables[layerList]] }
			: {
					lsp: harness.LSP_FIXTURES,
					"lsp-gate": harness.lspGatePopulation().gated,
					"lens-full": harness.lensFullPopulation(),
					"lsp-cascade": CASCADE_FIXTURES,
					"lsp-budgets": harness.productionBudgetPopulation(),
					"lsp-late-delivery": harness.lateDeliveryPopulation(),
					"lsp-aged-answer": agedAnswerPopulation(harness.LSP_FIXTURES),
				};

const {
	layers,
	servers: selected,
	unknown,
} = select(LAYERS, layerList.split(","), names, alone ? () => [] : serversOf);
if (unknown.length > 0) {
	console.error(refusal(unknown, LAYERS, alone));
	process.exit(64);
}
const servers = addToolchainServers(layers, selected);
// #6634: the fixture `tools` are installer ids; the program file is the
// installer's binary name. A refresh clears only the fixtures that use it.
const programs = programFixtures(harness.LSP_FIXTURES, TOOLS);
console.log(JSON.stringify({ layers, servers, programs }));
