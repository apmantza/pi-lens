#!/usr/bin/env node
/**
 * The one file a release publishes (#6481): `install-matrix.yml`'s `pack` job
 * records its name, version and sha512, and `publish-npm` publishes it only
 * when it still matches. Recurrence: the release judged one tarball and
 * `publish-npm` built and packed a second one.
 *
 * Usage:
 *   node scripts/release-tarball.mjs record <dir>
 *   node scripts/release-tarball.mjs verify <dir> <version>
 * `<dir>` holds `pi-lens.tgz` and no other tarball. `verify` expects the package
 * name of this checkout. Exit 0 = recorded or verified; 1 = refused; 2 = usage.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isMainModule } from "./lib/is-main-module.mjs";

export const RELEASE_TARBALL = "pi-lens.tgz";
export const RELEASE_RECORD = "package-record.json";

/** The sha512 of the directory's one tarball, in npm's integrity form. */
function hashTarball(dir) {
	const tarballs = fs.readdirSync(dir).filter((f) => f.endsWith(".tgz"));
	if (tarballs.length !== 1 || tarballs[0] !== RELEASE_TARBALL)
		throw new Error(
			`expected ${RELEASE_TARBALL} and no other tarball, found ${tarballs.join(", ") || "none"}`,
		);
	const bytes = fs.readFileSync(path.join(dir, RELEASE_TARBALL));
	return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

/** Name and version from the tarball's own manifest. */
function readManifest(dir) {
	// A relative name under `cwd`: GNU tar reads `C:` as a remote host.
	const { name, version } = JSON.parse(
		execFileSync("tar", ["-xzOf", RELEASE_TARBALL, "package/package.json"], {
			cwd: dir,
			encoding: "utf8",
		}),
	);
	return { name, version };
}

export function recordTarball(dir) {
	const sha512 = hashTarball(dir);
	const record = { ...readManifest(dir), sha512 };
	fs.writeFileSync(path.join(dir, RELEASE_RECORD), JSON.stringify(record));
	return record;
}

/** Throws unless the tarball is the recorded one and is `name@version`. */
export function verifyTarball(dir, { name, version }) {
	const record = JSON.parse(
		fs.readFileSync(path.join(dir, RELEASE_RECORD), "utf8"),
	);
	const sha512 = hashTarball(dir);
	if (record?.sha512 !== sha512)
		throw new Error(
			`sha512 of ${RELEASE_TARBALL} is ${sha512}, pack recorded ${record?.sha512}`,
		);
	const actual = { ...readManifest(dir), sha512 };
	for (const [whose, seen] of [
		["the record", record],
		["the tarball", actual],
	])
		if (seen.name !== name || seen.version !== version)
			throw new Error(
				`${whose} is ${seen.name}@${seen.version}, the release is ${name}@${version}`,
			);
	return actual;
}

/** The command line; returns the exit code. */
export function main(argv) {
	const [mode, dir, version] = argv;
	if (!dir || !(mode === "record" || (mode === "verify" && version))) {
		console.error(
			"usage: release-tarball.mjs record <dir> | verify <dir> <version>",
		);
		return 2;
	}
	try {
		const { name } = JSON.parse(
			fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
		);
		const seen =
			mode === "record"
				? recordTarball(dir)
				: verifyTarball(dir, { name, version });
		console.log(`${mode}: ${seen.name}@${seen.version} ${seen.sha512}`);
		return 0;
	} catch (error) {
		console.error(`REFUSED: ${error?.message ?? error}`);
		return 1;
	}
}

if (isMainModule(import.meta.url)) process.exit(main(process.argv.slice(2)));
