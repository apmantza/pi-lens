#!/usr/bin/env node
/**
 * Fail if package.json's `allowScripts` policy does not decide every resolved
 * install-time lifecycle script exactly (#1185): a script with no decision, an
 * approval whose version no longer resolves, a stale or name-only approval, or
 * a direct script-bearing dependency on a floating range.
 *
 * It also holds the Bun (`trustedDependencies`) and pnpm
 * (`pnpm-workspace.yaml` `allowBuilds`) lists to the same approvals, because a
 * git install makes the checkout the install root and neither reads
 * `allowScripts` (#6187, #6189).
 *
 * Reads package.json, package-lock.json and pnpm-workspace.yaml from the working
 * directory (the same contract as check-lockfile-sync.mjs) and names the install phase from
 * node_modules when the tree is installed. Offline and deterministic.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { load as loadYaml } from "js-yaml";
import {
	checkAllowScriptsPolicy,
	checkBunTrustPolicy,
	checkPnpmBuildPolicy,
	formatAllowScriptsProblems,
	installPhasesOf,
} from "./lib/allow-scripts-policy.mjs";

function read(file) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf-8"));
	} catch (err) {
		console.error(`Cannot read ${file}: ${err.message}`);
		process.exit(1);
	}
}

const pkg = read("package.json");
const lock = read("package-lock.json");

const readPhases = (installPath) => {
	const manifest = path.join(installPath, "package.json");
	if (!fs.existsSync(manifest)) return undefined;
	try {
		return installPhasesOf(JSON.parse(fs.readFileSync(manifest, "utf-8")));
	} catch {
		return undefined;
	}
};

// A git install makes the checkout the install root, and pnpm reads its approved
// build scripts from the root's pnpm-workspace.yaml (#6189). An absent file is
// `undefined`, which the check treats as no approvals; an unreadable or
// unparsable one is a failure, never a pass.
function readWorkspace(file) {
	if (!fs.existsSync(file)) return undefined;
	try {
		return loadYaml(fs.readFileSync(file, "utf-8")) ?? {};
	} catch (err) {
		console.error(`Cannot read ${file}: ${err.message}`);
		process.exit(1);
	}
}

const problems = [
	...checkAllowScriptsPolicy(pkg, lock, { readPhases }),
	...checkBunTrustPolicy(pkg),
	...checkPnpmBuildPolicy(pkg, readWorkspace("pnpm-workspace.yaml")),
];
if (problems.length > 0) {
	console.error(formatAllowScriptsProblems(problems));
	process.exit(1);
}
console.log("allowScripts policy matches the resolved lockfile ✓");
