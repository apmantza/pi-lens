#!/usr/bin/env node
/**
 * Which cells of `.github/workflows/install-matrix.yml` a run has (#6481), and
 * the job name the release gate looks each one up by.
 *
 * A pull request that changes install paths runs every Linux and Windows cell
 * and the npm and pnpm macOS cells (macOS runners are scarce, #6483). Any other
 * pull request that changes more than docs runs the Linux npm cell. Every other
 * event runs all nine.
 *
 * Usage: node scripts/install-matrix-cells.mjs
 *   reads EVENT_NAME, CODE and INSTALL (ci-changed-files.mjs outputs; anything
 *   but the literal "false" counts as true) and writes `matrix` and `any` to
 *   GITHUB_OUTPUT.
 */
import * as fs from "node:fs";
import { isMainModule } from "./lib/is-main-module.mjs";

export const CELL_OSES = Object.freeze([
	"ubuntu-latest",
	"macos-latest",
	"windows-latest",
]);
export const CELL_PMS = Object.freeze(["npm", "pnpm", "bun"]);

const ALL_CELLS = CELL_OSES.flatMap((os) => CELL_PMS.map((pm) => ({ os, pm })));

/** The job name GitHub gives a cell of the reusable workflow. */
export function cellJobName({ os, pm }, caller = "install-matrix") {
	return `${caller} / cell · ${os} · ${pm}`;
}

export function cellsFor({ event, code, install }) {
	if (event !== "pull_request") return ALL_CELLS;
	if (install !== "false")
		return ALL_CELLS.filter((c) => c.os !== "macos-latest" || c.pm !== "bun");
	return code === "false" ? [] : [{ os: "ubuntu-latest", pm: "npm" }];
}

if (isMainModule(import.meta.url)) {
	const cells = cellsFor({
		event: process.env.EVENT_NAME,
		code: process.env.CODE,
		install: process.env.INSTALL,
	});
	const lines = `matrix=${JSON.stringify({ include: cells })}\nany=${cells.length > 0}\n`;
	console.log(lines);
	if (process.env.GITHUB_OUTPUT)
		fs.appendFileSync(process.env.GITHUB_OUTPUT, lines);
}
