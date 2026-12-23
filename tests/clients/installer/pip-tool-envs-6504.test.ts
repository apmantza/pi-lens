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
function pipInstall(venv: string, name: string): void {
	fs.mkdirSync(
		path.join(sitePackages(venv), `${name.replaceAll("-", "_")}-1.0.dist-info`),
		{
			recursive: true,
		},
	);
	if (NEEDS[name]) touch(path.join(venv, "pygls"), NEEDS[name]);
	touch(path.join(venv, BIN, `${name}${EXE}`));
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
			makeVenv(args[2] as string);
			return ok;
		}
		if (name === "pip" && args[0] === "install") {
			const spec = args.at(-1) as string;
			pipInstall(venv, spec.replace(/[<>=[].*/, ""));
			return ok;
		}
		if (name === "pip") return ok;
		if (!NEEDS[name]) return no;
		const has = fs.readFileSync(path.join(venv, "pygls"), "utf8");
		return has === NEEDS[name] ? ok : no;
	},
}));

const home = getGlobalPiLensDir();
const shared = path.join(home, "pip-tools");
const launcher = (venv: string, name: string) =>
	path.join(venv, BIN, `${name}${EXE}`);
const ownEnv = (id: string) => path.join(home, "pip-envs", id);

let savedPath: string | undefined;
let fakeBin: string;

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
	fakeBin = path.join(home, "fake-bin");
	touch(path.join(fakeBin, `python3${EXE}`));
	touch(path.join(fakeBin, `python${EXE}`));
});

afterEach(() => {
	process.env.PATH = savedPath;
	vi.unstubAllEnvs();
	for (const entry of ["pip-envs", "pip-tools", "fake-bin", "probe-cache.json"])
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

	it("removes the shared venv once every package in it has a per-tool copy", async () => {
		seedShared([CMAKE, JEDI]);
		const installer = await session();

		await installer.installTool(JEDI);
		// cmake is still only in the shared venv.
		expect(fs.existsSync(shared)).toBe(true);

		await installer.installTool(CMAKE);
		expect(fs.existsSync(shared)).toBe(false);
	});

	it.each([
		["a package added by hand", "dist-info"],
		["metadata it cannot name", "egg-info"],
		["no pyvenv.cfg, so not a venv the installer made", "no-cfg"],
	])("keeps the shared venv with %s", async (_label, kind) => {
		seedShared([JEDI]);
		if (kind === "no-cfg") fs.rmSync(path.join(shared, "pyvenv.cfg"));
		else
			fs.mkdirSync(path.join(sitePackages(shared), `mine-1.0.${kind}`), {
				recursive: true,
			});
		const installer = await session();

		await installer.installTool(JEDI);

		expect(fs.existsSync(shared)).toBe(true);
		// The new venv answers ahead of the shared one that stays.
		const next = await session();
		expect(await next.getToolPath(JEDI)).toBe(launcher(ownEnv(JEDI), JEDI));
	});
});
