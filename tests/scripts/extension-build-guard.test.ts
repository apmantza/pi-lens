// flake-shape: none — imports the guard from a scratch package directory; the real pi load of it is the git-install cells (scripts/git-install-smoke.mjs).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { MISSING_BUILD_MESSAGE } from "../../extension-build-guard.mjs";
import { appendInstallLog } from "../../scripts/lib/install-log.mjs";
import { INSTALL_LOG_MAX_LINES } from "../../scripts/lib/warm-loader-cache.mjs";

const ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);
const pkg = JSON.parse(
	fs.readFileSync(path.join(ROOT, "package.json"), "utf8"),
);

// Recurrence (#6210): pnpm 12 skips the root `prepare` of a git install and
// exits 0, so there is no `dist/index.js`. pi drops a manifest entry whose file
// does not exist, without an error, so pi-lens loaded nothing and the install
// reported success. The guard is the entry that is always there and says so.
describe("extension-build-guard (#6210)", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const d of dirs.splice(0))
			fs.rmSync(d, { recursive: true, force: true });
	});

	// A copy of the files a git clone has, so `import.meta.url` resolves the
	// scratch package's own `dist/`, not this checkout's (which `build:dist` may
	// have filled).
	function installedPackage({ built }: { built: boolean }) {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-guard-"));
		dirs.push(dir);
		fs.mkdirSync(path.join(dir, "scripts", "lib"), { recursive: true });
		fs.copyFileSync(
			path.join(ROOT, "extension-build-guard.mjs"),
			path.join(dir, "extension-build-guard.mjs"),
		);
		for (const f of ["install-log.mjs", "warm-loader-cache.mjs"])
			fs.copyFileSync(
				path.join(ROOT, "scripts", "lib", f),
				path.join(dir, "scripts", "lib", f),
			);
		if (built) {
			fs.mkdirSync(path.join(dir, "dist"));
			fs.writeFileSync(path.join(dir, "dist", "index.js"), "");
		}
		return dir;
	}
	const load = async (dir: string) =>
		(await import(
			pathToFileURL(path.join(dir, "extension-build-guard.mjs")).href
		)) as { default: () => Promise<void> };
	const installLog = () => {
		const file = process.env.PI_LENS_INSTALL_LOG as string;
		return fs.existsSync(file)
			? fs
					.readFileSync(file, "utf8")
					.split("\n")
					.filter(Boolean)
					.map((l) => JSON.parse(l))
			: [];
	};

	it("fails the load with the one clear message when dist/index.js is missing", async () => {
		const { default: guard } = await load(installedPackage({ built: false }));
		await expect(guard()).rejects.toThrow(
			new Error(
				"pi-lens was installed without its build; reinstall with npm, or run `npm run build:dist` in the clone",
			),
		);
		expect(MISSING_BUILD_MESSAGE).toBe(
			"pi-lens was installed without its build; reinstall with npm, or run `npm run build:dist` in the clone",
		);
	});

	it("records one missing_build line in the install log", async () => {
		const before = installLog().length;
		const { default: guard } = await load(installedPackage({ built: false }));
		await expect(guard()).rejects.toThrow();
		const added = installLog().slice(before);
		expect(added).toHaveLength(1);
		expect(added[0]).toMatchObject({
			event: "missing_build",
			entry: "dist/index.js",
		});
	});

	it("still throws the message when the install log cannot be written", async () => {
		const dir = installedPackage({ built: false });
		fs.rmSync(path.join(dir, "scripts"), { recursive: true });
		const { default: guard } = await load(dir);
		await expect(guard()).rejects.toThrow(MISSING_BUILD_MESSAGE);
	});

	it("is a no-op, and writes nothing, when dist/index.js is there", async () => {
		const before = installLog().length;
		const { default: guard } = await load(installedPackage({ built: true }));
		await expect(guard()).resolves.toBeUndefined();
		expect(installLog()).toHaveLength(before);
	});
});

// Recurrence (#6210): the guard only helps if pi lists it and the package
// ships it. A manifest edit that drops either leaves the silent
// load-nothing install, and every behavioural test above stays green.
describe("the guard is a listed, shipped extension entry (#6210)", () => {
	it("lists dist/index.js first and the guard after it", () => {
		// `release.yml` and `ci.yml` read `pi.extensions[0]` as the built entry.
		expect(pkg.pi.extensions).toEqual([
			"./dist/index.js",
			"./extension-build-guard.mjs",
		]);
	});

	it("ships the guard and what it imports on failure", () => {
		for (const f of [
			"extension-build-guard.mjs",
			"scripts/lib/install-log.mjs",
			"scripts/lib/warm-loader-cache.mjs",
		])
			expect(pkg.files, f).toContain(f);
	});
});

// Recurrence (#6210): the install log gained a second writer, the guard, on
// top of the cache warm. The bound lived only in `appendBounded`'s own test,
// so a writer that stopped using it passed every test and grew the file on
// each pi start of an unbuilt install.
describe("appendInstallLog (#6210)", () => {
	it("keeps the newest INSTALL_LOG_MAX_LINES lines and never throws on an unwritable path", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-install-log-"));
		try {
			const file = path.join(dir, "install.log");
			for (let i = 0; i < INSTALL_LOG_MAX_LINES + 5; i++)
				appendInstallLog(
					"missing_build",
					{ n: i },
					{ PI_LENS_INSTALL_LOG: file },
				);
			const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
			expect(lines).toHaveLength(INSTALL_LOG_MAX_LINES);
			expect(JSON.parse(lines.at(-1) as string)).toMatchObject({
				n: INSTALL_LOG_MAX_LINES + 4,
			});
			expect(JSON.parse(lines[0]).n).toBe(5);
			// A directory where the file should be: the write fails, the call does not.
			fs.mkdirSync(path.join(dir, "blocked"));
			expect(() =>
				appendInstallLog(
					"x",
					{},
					{ PI_LENS_INSTALL_LOG: path.join(dir, "blocked") },
				),
			).not.toThrow();
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
