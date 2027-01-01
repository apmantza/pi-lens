// flake-shape: real-process-spawn — #6168: what PATH a child receives is only observable from a real child.
/**
 * #6168: every child PATH is built by one function. Recurrence these rows
 * prevent: a copy of the rule that leaves an empty entry,
 * a duplicate or a padded entry in a child's PATH. A new file because no
 * existing one drives all the builders' callers.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getManagedToolEnvironment } from "../../clients/dispatch/runners/utils/runner-helpers.js";
import { getToolEnvironment } from "../../clients/installer/index.js";
import { launchLSP } from "../../clients/lsp/launch.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import { augmentPythonEnvironment } from "../../clients/python-environment.js";
import { safeSpawnAsync } from "../../clients/safe-spawn.js";
import { setupTestEnvironment } from "./test-utils.js";

const PRINT = "process.stdout.write(process.env.PATH ?? '<absent>')";
const d = path.delimiter;
let env: ReturnType<typeof setupTestEnvironment>;
let host: string;
let bin: string;

beforeEach(() => {
	env = setupTestEnvironment("child-search-path-");
	host = path.join(env.tmpDir, "host");
	bin = path.join(env.tmpDir, "venv", "bin");
	fs.mkdirSync(host, { recursive: true });
	setProjectTrustState("trusted");
});
afterEach(() => {
	resetProjectTrust();
	vi.unstubAllEnvs();
	env.cleanup();
});

/** The inherited values the copies disagreed on. */
const inherited = (): Array<[string, string]> => [
	["empty", ""],
	["duplicate and blanks", ` ${host} ${d}${d}${host}${d}`],
];

function expectClean(value: string | undefined): string[] {
	const entries = (value ?? "").split(d);
	expect(entries).toEqual(entries.map((entry) => entry.trim()).filter(Boolean));
	expect(new Set(entries).size).toBe(entries.length);
	return entries;
}

async function childPath(childEnv: NodeJS.ProcessEnv): Promise<string> {
	const run = await safeSpawnAsync(process.execPath, ["-e", PRINT], {
		cwd: env.tmpDir,
		env: childEnv,
	});
	return run.stdout;
}

describe.each(inherited())("a child's PATH from an %s PATH", (_name, value) => {
	beforeEach(() => vi.stubEnv("PATH", value));

	it("managed tools: a real child gets no empty, padded or repeated entry", async () => {
		expectClean(await childPath(await getToolEnvironment()));
	});

	it("managed tools in a project: its bin folder is first", async () => {
		const entries = expectClean(
			(await getManagedToolEnvironment("knip", env.tmpDir)).PATH,
		);
		expect(entries[0]).toBe(path.join(env.tmpDir, "node_modules", ".bin"));
	});

	it("python environment: a real child gets the venv first", async () => {
		const childEnv = augmentPythonEnvironment(
			{ PATH: `${value}${value && d}${bin}` },
			{ root: path.dirname(bin), binDir: bin, source: "venv" } as never,
		);
		const entries = expectClean(await childPath(childEnv));
		expect(entries[0]).toBe(bin);
	});

	it("language server: the started child gets a clean PATH", async () => {
		const server = await launchLSP(
			process.execPath,
			[
				"-e",
				// Written after the listener below is attached.
				`setTimeout(()=>{${PRINT}},1000);setInterval(()=>{},1000)`,
			],
			{ cwd: env.tmpDir },
		);
		const printed = await new Promise<string>((resolve) =>
			server.stdout.once("data", (chunk) => resolve(String(chunk))),
		);
		server.process.kill();
		expectClean(printed);
	});
});

it("an untrusted project's bin folder stays out of a managed tool's PATH", async () => {
	setProjectTrustState("untrusted");
	const childEnv = await getManagedToolEnvironment("knip", env.tmpDir);
	expect(childEnv.PATH).not.toContain(path.join(env.tmpDir, "node_modules"));
});

it("keeps a relative entry the user has, in its place", async () => {
	vi.stubEnv("PATH", `.${d}${host}`);
	const entries = ((await getToolEnvironment()).PATH ?? "").split(d);
	expect(entries.slice(-2)).toEqual([".", host]);
});
