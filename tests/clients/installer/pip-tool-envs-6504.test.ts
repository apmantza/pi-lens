// flake-shape: in-process-mock — pip, python and the launchers are the process boundary (`safeSpawnAsync` is answered by a fake that writes real venv trees); the installer, discovery, the probe cache and the cleanup run for real under the worker's pinned home.
/**
 * One venv per pip tool. Recurrence guarded (#6504): jedi and cmake installed
 * into one shared `pip-tools` venv, each install replaced the other's `pygls`,
 * and `ensureTool` kept answering with the server that no longer started.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getGlobalPiLensDir } from "../../../clients/file-utils.js";

vi.unmock("../../../clients/installer/index.js");

const JEDI = "jedi-language-server";
const CMAKE = "cmake-language-server";
const WIN = process.platform === "win32";
const EXE = WIN ? ".exe" : "";
const BIN = WIN ? "Scripts" : "bin";
/** The one version of the shared dependency each server can import. */
const NEEDS: Record<string, string> = { [JEDI]: "2", [CMAKE]: "1" };

function sitePackages(venv: string): string {
	return WIN
		? path.join(venv, "Lib", "site-packages")
		: path.join(venv, "lib", "python3.12", "site-packages");
}

function touch(file: string, text = "x"): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text, { mode: 0o755 });
}

function makeVenv(venv: string): void {
	touch(path.join(venv, "pyvenv.cfg"));
	touch(path.join(venv, BIN, `pip${EXE}`));
	fs.mkdirSync(sitePackages(venv), { recursive: true });
}

/** `pip install`: the package, its launcher, and ITS `pygls`, for the venv. */
function pipInstall(venv: string, name: string, version = "1.0.0"): void {
	fs.mkdirSync(
		path.join(sitePackages(venv), `${name.replaceAll("-", "_")}-1.0.dist-info`),
		{
			recursive: true,
		},
	);
	if (NEEDS[name]) touch(path.join(venv, "pygls"), NEEDS[name]);
	touch(path.join(venv, BIN, `${name}${EXE}`), version);
}

function onPath(command: string): string | undefined {
	if (path.isAbsolute(command)) return command;
	return (process.env.PATH ?? "")
		.split(path.delimiter)
		.map((dir) => path.join(dir, `${command}${EXE}`))
		.find((file) => fs.existsSync(file));
}

vi.mock("../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../clients/safe-spawn.js")>()),
	safeSpawnAsync: async (command: string, args: readonly string[]) => {
		const ok = { stdout: "1.0.0\n", stderr: "", status: 0 };
		const no = { stdout: "", stderr: "no", status: 1 };
		const file = onPath(command);
		if (!file || !fs.existsSync(file)) return no;
		const name = path.basename(file, EXE);
		const venv = path.dirname(path.dirname(file));
		if (name.startsWith("py") && args[1] === "venv") {
			if (venvBroken) return no;
			makeVenv(args[2] as string);
			return ok;
		}
		if (name === "pip" && args[0] === "install") {
			const spec = args.at(-1) as string;
			const version = args.includes("-U") ? "2.0.0" : "1.0.0";
			pipInstall(venv, spec.replace(/[<>=[].*/, ""), version);
			return ok;
		}
		if (name === "pip") return ok;
		// The `--user` rung: the launcher lands on PATH; `-m site` never answers.
		if (args[1] === "pip" && args[2] === "install") {
			const spec = args.at(-1) as string;
			touch(path.join(fakeBin, `${spec}${EXE}`), "2.0.0");
			touch(path.join(home, "pygls"), NEEDS[spec]);
			return ok;
		}
		if (!NEEDS[name]) return no;
		const has = fs.readFileSync(path.join(venv, "pygls"), "utf8");
		const stdout = fs.readFileSync(file, "utf8");
		return has === NEEDS[name] ? { ...ok, stdout } : no;
	},
}));

const home = getGlobalPiLensDir();
const shared = path.join(home, "pip-tools");
const launcher = (venv: string, name: string) =>
	path.join(venv, BIN, `${name}${EXE}`);
const ownEnv = (id: string) => path.join(home, "pip-envs", id);

let savedPath: string | undefined;
let fakeBin: string;
let venvBroken = false;

/** A new session: module caches gone, and PATH without an install's prepends. */
async function session() {
	process.env.PATH = fakeBin;
	vi.resetModules();
	return import("../../../clients/installer/index.js");
}

/** The venv an earlier release filled: `pygls` is the last install's. */
function seedShared(names: string[]): void {
	makeVenv(shared);
	for (const name of names) pipInstall(shared, name);
}

beforeEach(() => {
	savedPath = process.env.PATH;
	// The suite sets the install kill switch; this file installs, into fakes.
	vi.stubEnv("PI_LENS_DISABLE_TOOL_INSTALL", "0");
	venvBroken = false;
	fakeBin = path.join(home, "fake-bin");
	touch(path.join(fakeBin, `python3${EXE}`));
	touch(path.join(fakeBin, `python${EXE}`));
});

afterEach(() => {
	process.env.PATH = savedPath;
	vi.unstubAllEnvs();
	for (const entry of [
		"pip-envs",
		"pip-tools",
		"fake-bin",
		"pygls",
		"probe-cache.json",
	])
		fs.rmSync(path.join(home, entry), { recursive: true, force: true });
});

describe("pip tools get their own venv (#6504)", () => {
	it.each([
		[JEDI, CMAKE],
		[CMAKE, JEDI],
	])("%s then %s: both start", async (first, second) => {
		const installer = await session();
		expect(await installer.ensureTool(first)).toBeDefined();
		expect(await installer.ensureTool(second)).toBeDefined();

		const next = await session();
		expect(await next.getToolPath(first)).toBe(launcher(ownEnv(first), first));
		expect(await next.getToolPath(second)).toBe(
			launcher(ownEnv(second), second),
		);
	});

	it("heals a broken shared pair and leaves the working tool in place", async () => {
		seedShared([CMAKE, JEDI]); // jedi last: cmake cannot start
		const installer = await session();

		expect(await installer.ensureTool(JEDI)).toBe(launcher(shared, JEDI));
		expect(await installer.ensureTool(CMAKE)).toBeDefined();

		const next = await session();
		expect(await next.getToolPath(CMAKE)).toBe(launcher(ownEnv(CMAKE), CMAKE));
		// Not reinstalled, and its venv is still there.
		expect(await next.getToolPath(JEDI)).toBe(launcher(shared, JEDI));
		expect(fs.existsSync(ownEnv(JEDI))).toBe(false);
	});

	it("does not answer from the probe cache with a shared-venv launcher that no longer starts", async () => {
		seedShared([CMAKE, JEDI]);
		const before = await session();
		await before.updateProbeCache(CMAKE, launcher(shared, CMAKE));
		await before.flushProbeCache();

		const installer = await session();
		expect(
			await installer.ensureTool(CMAKE, { allowInstall: false }),
		).toBeUndefined();
	});

	it("keeps the shared venv after every tool in it has moved", async () => {
		seedShared([CMAKE, JEDI]);
		const installer = await session();

		await installer.installTool(JEDI);
		await installer.installTool(CMAKE);

		expect(fs.existsSync(launcher(shared, CMAKE))).toBe(true);
		// The new venv answers ahead of the shared one that stays.
		const next = await session();
		expect(await next.getToolPath(JEDI)).toBe(launcher(ownEnv(JEDI), JEDI));
	});

	it("evicts a probe cache entry whose path is not a string", async () => {
		touch(path.join(home, "probe-cache.json"), `{"${JEDI}":{}}`);
		const installer = await session();

		expect(await installer.checkProbeCache(JEDI)).toBeUndefined();
	});

	// Recurrence: the refresh read the version through the cached shared-venv
	// launcher while the upgrade had moved the tool to its own venv.
	it.each([
		["the shared launcher still there", false],
		["the shared launcher gone", true],
	])("reads the upgraded launcher with %s", async (_label, gone) => {
		seedShared([JEDI]);
		const before = await session();
		await before.updateProbeCache(JEDI, launcher(shared, JEDI));
		await before.flushProbeCache();
		if (gone) fs.rmSync(shared, { recursive: true });
		const installer = await session();
		// This session already holds the old launcher, when there is one.
		await installer.ensureTool(JEDI, { allowInstall: false });

		expect(await installer.refreshManagedTool(JEDI, {})).toMatchObject({
			ok: true,
			version: "2.0.0",
		});
		expect(await installer.ensureTool(JEDI)).toBe(launcher(ownEnv(JEDI), JEDI));
	});

	it("drops the cached path when the pip-user rung cannot name its launcher", async () => {
		seedShared([JEDI]);
		const before = await session();
		await before.updateProbeCache(JEDI, launcher(shared, JEDI));
		await before.flushProbeCache();
		fs.rmSync(shared, { recursive: true });
		venvBroken = true;
		const installer = await session();

		// #6509: PATH could answer with a copy this upgrade never touched.
		expect(await installer.refreshManagedTool(JEDI, {})).toMatchObject({
			ok: false,
			reason: expect.stringContaining("cannot be named"),
		});
		// The claim on the old launcher is dropped, in memory and on disk.
		await installer.flushProbeCache();
		expect(
			fs.readFileSync(path.join(home, "probe-cache.json"), "utf-8"),
		).not.toContain(JSON.stringify(launcher(shared, JEDI)));
	});
});
