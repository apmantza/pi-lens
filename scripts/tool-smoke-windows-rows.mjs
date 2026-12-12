#!/usr/bin/env node
/**
 * #5944: which rows of each `scripts/smoke-tools.mjs` layer the weekly Windows
 * smoke runs, from the one list that owns them,
 * `scripts/lib/tool-smoke-windows-rows.json`, a reason beside every row.
 *
 * The list has two sections, because the layers differ in what a silent
 * mistake costs:
 *
 *  - `included.lsp`: the LSP layers (handshake and clean gate) run ONLY the
 *    listed servers. Most of the 58 rows start a server that no path or shim
 *    of the host touches, and the Linux nightly covers them; the list names
 *    the ones where the host matters.
 *  - `excluded.<layer>` (`tool`, `format`, `lens-full`): the layer runs EVERY
 *    row except the listed ones. A row added to the harness runs on Windows
 *    the day it lands, and leaving one out takes an entry with its reason, so
 *    a new row cannot be missing in silence.
 *
 * Both sections fail closed: a listed name that no longer names a row of its
 * layer is an error here, because `smoke-tools.mjs` ignores an unknown name as
 * long as one other row matches, so a renamed row would drop out unseen.
 *
 * The CLI prints one `key=row row row` line per layer, for `$GITHUB_OUTPUT`.
 */
import fs from "node:fs";
import path from "node:path";
import { isMainModule } from "./lib/is-main-module.mjs";
import {
	FIXTURES,
	FORMAT_FIXTURES,
	LSP_FIXTURES,
	lensFullPopulation,
} from "./smoke-tools.mjs";

export const ROWS_FILE = path.join(
	import.meta.dirname,
	"lib",
	"tool-smoke-windows-rows.json",
);

/** Every row name each layer selects by, from the harness's own tables. */
export function layerRows() {
	const names = (rows) => [...new Set(rows.map((row) => row.lang))];
	return {
		lsp: names(LSP_FIXTURES),
		tool: names(FIXTURES),
		format: names(FORMAT_FIXTURES),
		"lens-full": names(lensFullPopulation()),
	};
}

/**
 * The rows each layer runs on Windows, and the problems with the list.
 * `list` is the parsed JSON, `rows` the table from `layerRows()`.
 */
export function windowsRows(list, rows = layerRows()) {
	const problems = [];
	const selected = {};
	const checkNames = (section, layer, entries) => {
		for (const [name, reason] of Object.entries(entries ?? {})) {
			if (!rows[layer].includes(name))
				problems.push(`${section}.${layer}: "${name}" names no ${layer} row`);
			if (
				typeof reason !== "string" ||
				reason.trim().length < 20 ||
				/[\r\n]/.test(reason)
			)
				problems.push(
					`${section}.${layer}: "${name}" needs a one-line reason of at least 20 characters`,
				);
		}
	};
	for (const section of Object.keys(list))
		if (section !== "included" && section !== "excluded")
			problems.push(`unknown section "${section}"`);
	for (const layer of Object.keys(list.included ?? {}))
		if (layer !== "lsp") problems.push(`included.${layer}: only lsp is opt-in`);
	for (const layer of Object.keys(list.excluded ?? {}))
		if (layer === "lsp" || !(layer in rows))
			problems.push(`excluded.${layer}: not an opt-out layer`);

	checkNames("included", "lsp", list.included?.lsp);
	selected.lsp = Object.keys(list.included?.lsp ?? {}).filter((name) =>
		rows.lsp.includes(name),
	);
	for (const layer of ["tool", "format", "lens-full"]) {
		checkNames("excluded", layer, list.excluded?.[layer]);
		const excluded = new Set(Object.keys(list.excluded?.[layer] ?? {}));
		selected[layer] = rows[layer].filter((name) => !excluded.has(name));
	}
	for (const [layer, names] of Object.entries(selected))
		if (names.length === 0) problems.push(`${layer}: no row would run`);
	return { selected, problems };
}

function main() {
	const list = JSON.parse(fs.readFileSync(ROWS_FILE, "utf8"));
	const { selected, problems } = windowsRows(list);
	for (const problem of problems) console.error(`✗ ${problem}`);
	if (problems.length > 0) process.exit(1);
	for (const [layer, names] of Object.entries(selected))
		console.log(`${layer.replace("-", "_")}=${names.join(" ")}`);
}

if (isMainModule(import.meta.url)) main();
