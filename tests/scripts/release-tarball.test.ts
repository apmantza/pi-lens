// The tarball is written here; the one child is the system `tar` the check
// itself reads it with.
/**
 * #6481 — `publish-npm` publishes the file the install cells installed, or
 * nothing. Recurrence: the release judged one tarball and published a second
 * one built in `publish-npm`.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	RELEASE_RECORD,
	RELEASE_TARBALL,
	main,
	recordTarball,
	verifyTarball,
} from "../../scripts/release-tarball.mjs";

const RELEASE = { name: "pi-lens", version: "4.8.0" };

/** A ustar archive of one file, gzipped: what `npm pack` writes, cut down. */
function tgz(name: string, text: string): Buffer {
	const header = Buffer.alloc(512);
	const octal = (value: number, at: number, width: number) =>
		header.write(value.toString(8).padStart(width - 1, "0"), at);
	header.write(name, 0);
	octal(0o644, 100, 8);
	octal(Buffer.byteLength(text), 124, 12);
	header.write("        ", 148);
	header.write("0", 156);
	header.write("ustar\u000000", 257);
	octal(
		header.reduce((sum, byte) => sum + byte, 0),
		148,
		7,
	);
	const body = Buffer.alloc(Math.ceil(Buffer.byteLength(text) / 512) * 512);
	body.write(text);
	return gzipSync(Buffer.concat([header, body, Buffer.alloc(1024)]));
}

describe("release-tarball (#6481)", () => {
	let root: string;
	let dir: string;
	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-release-tarball-"));
		dir = path.join(root, "out");
		fs.mkdirSync(dir);
	});
	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	const pack = (manifest: { name: string; version: string } = RELEASE) =>
		fs.writeFileSync(
			path.join(dir, RELEASE_TARBALL),
			tgz("package/package.json", JSON.stringify(manifest)),
		);
	const tarball = () => path.join(dir, RELEASE_TARBALL);
	const record = () => path.join(dir, RELEASE_RECORD);
	const rewrite = (over: Record<string, unknown>) =>
		fs.writeFileSync(
			record(),
			JSON.stringify({
				...JSON.parse(fs.readFileSync(record(), "utf8")),
				...over,
			}),
		);

	it("passes the recorded tarball of the release", () => {
		pack();
		const recorded = recordTarball(dir);
		expect(recorded.sha512).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);
		expect(verifyTarball(dir, RELEASE)).toEqual(recorded);
	});

	it.each([
		["a missing tarball", () => fs.rmSync(tarball()), "found none"],
		["a missing record", () => fs.rmSync(record()), "ENOENT"],
		[
			"a second tarball",
			() => fs.copyFileSync(tarball(), path.join(dir, "other.tgz")),
			"no other tarball",
		],
		[
			"a renamed tarball",
			() => fs.renameSync(tarball(), path.join(dir, "other.tgz")),
			"found other.tgz",
		],
		[
			"a changed byte",
			() => fs.appendFileSync(tarball(), "x"),
			"pack recorded",
		],
		[
			"a record without a sha512",
			() => rewrite({ sha512: undefined }),
			"pack recorded undefined",
		],
		[
			"another name in the record",
			() => rewrite({ name: "pi-len" }),
			"the record is pi-len@4.8.0",
		],
		[
			"another version in the record",
			() => rewrite({ version: "4.7.0" }),
			"the record is pi-lens@4.7.0",
		],
	])("refuses %s", (_label, damage, reason) => {
		pack();
		recordTarball(dir);
		damage();
		expect(() => verifyTarball(dir, RELEASE)).toThrow(reason);
	});

	// The record is honest here: only the tarball's own manifest can tell.
	it.each([
		["name", { name: "other", version: "4.8.0" }],
		["version", { name: "pi-lens", version: "4.7.0" }],
	])("refuses a tarball of another %s", (_label, manifest) => {
		pack(manifest);
		recordTarball(dir);
		rewrite(RELEASE);
		expect(() => verifyTarball(dir, RELEASE)).toThrow(
			`the tarball is ${manifest.name}@${manifest.version}`,
		);
	});

	it("returns the exit code that stops the publish", () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		pack();
		expect(main(["record", dir])).toBe(0);
		expect(main(["verify", dir, "4.8.0"])).toBe(0);
		expect(main(["verify", dir, "4.8.1"])).toBe(1);
		fs.appendFileSync(tarball(), "x");
		expect(main(["verify", dir, "4.8.0"])).toBe(1);
		expect(error).toHaveBeenLastCalledWith(
			expect.stringContaining("REFUSED: sha512"),
		);
		expect(main(["verify", dir])).toBe(2);
		log.mockRestore();
		error.mockRestore();
	});
});
