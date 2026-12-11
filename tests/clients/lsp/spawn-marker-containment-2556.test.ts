// flake-shape: real-process-spawn — createLSPClient records the live child's pid and start in the instance registry, and the spawn marker is read from that real child's launch arguments; a stub process has no start to record and nothing to exit.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLSPClient } from "../../../clients/lsp/client.js";
import { settleRegistryWritesBeforeExit } from "../../../clients/instance-registry.js";
import { spawnFakeLspServer } from "../../support/fake-lsp-server.js";
import { removeTempDirSync, setupTestEnvironment } from "../test-utils.js";

// #2556: the spawn marker is a path under the temp directory. A sibling
// directory whose name starts with the temp directory's name is not inside it,
// and a prefix test called it inside: the registry row then carried a marker
// that no temp-file spawn owns. Recurrence this prevents: the prefix copy the
// #2556 sweep left in `extractSpawnMarker` after its siblings moved onto
// `relativeInside`.

beforeEach(() => {
	vi.stubEnv("PI_LENS_TEST_MODE", "0");
});
afterEach(() => {
	vi.unstubAllEnvs();
});

interface RegistryChild {
	pid: number;
	marker?: string;
}

/**
 * Spawn the fake server with `configPath` as its `--config` argument, create
 * the real client on it, and read back the registry row the client wrote for
 * that child. The row is read after the registry write settles, and the test
 * asserts the row exists before it reads the marker, so a missing row cannot
 * pass as "no marker".
 */
async function recordedChildFor(
	configPath: string,
): Promise<RegistryChild | undefined> {
	const fixture = setupTestEnvironment("pi-lens-spawn-marker-2556-");
	const home = fs.mkdtempSync(
		path.join(os.tmpdir(), "pi-lens-spawn-marker-home-"),
	);
	const previousHome = process.env.PI_LENS_HOME;
	process.env.PI_LENS_HOME = home;
	const proc = await spawnFakeLspServer({
		cwd: fixture.tmpDir,
		args: ["--config", configPath],
	});
	const client = await createLSPClient({
		serverId: "fake-spawn-marker-2556",
		process: proc,
		root: fixture.tmpDir,
	});
	try {
		await settleRegistryWritesBeforeExit();
		const file = JSON.parse(
			fs.readFileSync(path.join(home, "instances.json"), "utf8"),
		) as { instances: Array<{ lspChildren: RegistryChild[] }> };
		return file.instances
			.flatMap((instance) => instance.lspChildren)
			.find((child) => child.pid === proc.pid);
	} finally {
		await client.shutdown();
		if (previousHome === undefined) delete process.env.PI_LENS_HOME;
		else process.env.PI_LENS_HOME = previousHome;
		removeTempDirSync(home);
		fixture.cleanup();
	}
}

it("does not give a marker to a config in a sibling of the temp directory (#2556)", async () => {
	// `${os.tmpdir()}-sibling` shares the temp directory's string prefix and is
	// outside it. The path need not exist: the marker is decided lexically.
	const sibling = path.join(`${os.tmpdir()}-sibling`, "baseline.sgconfig.yml");
	const row = await recordedChildFor(sibling);
	expect(row, "the client wrote no registry row for its child").toBeDefined();
	expect(row?.marker).toBeUndefined();
}, 60_000);

it("keeps the marker for a config inside the temp directory (#2556)", async () => {
	// The true case: the shipped baseline lives under the temp directory, so the
	// fix must not drop the marker that the registry and reaper rely on.
	const inside = path.join(
		os.tmpdir(),
		"pi-lens-ast-grep",
		"baseline-4242-abc.sgconfig.yml",
	);
	const row = await recordedChildFor(inside);
	expect(row, "the client wrote no registry row for its child").toBeDefined();
	expect(row?.marker).toBe(inside);
}, 60_000);
