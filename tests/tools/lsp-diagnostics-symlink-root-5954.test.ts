/**
 * #5954: a session rooted at a spelling other than its path identity (an 8.3
 * short name such as `C:\Users\RUNNER~1\...` on Windows, a symlink on POSIX)
 * got 0 diagnostics for every file in it. The session root was registered as
 * spelled, the `lsp_diagnostics` handler keys the file through
 * `normalizeMapKey` (the identity), and the #2052 foreign-root gate compared
 * the two spellings, found the file outside every session root and declined
 * it. The weekly Windows smoke under the 8.3 TEMP failed 21 of 22 clean-gate
 * rows that way (run 48246580399).
 *
 * Recurrence guarded: a session root and a file key compared in two forms.
 * The symlinked root is the Linux stand-in for the 8.3 spelling: the same
 * comparators, the same mismatch.
 *
 * These cases drive the REAL `lsp_diagnostics` handler, the real LSPService
 * and the real registry over a real stdio JSON-RPC wire. The only fake is the
 * language-server binary (tests/fixtures/fake-lsp-server.mjs), launched as a
 * `rust-analyzer` shim on PATH through the production spawn, and the
 * latency-log sink, read to find the decline record.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import { getSessionRootsForTelemetry } from "../../clients/lsp/session-roots.js";
import { normalizeMapKey } from "../../clients/path-utils.js";
import {
	cleanupTestEnvironmentsDrained,
	setupTestEnvironment,
} from "../clients/test-utils.js";

const logLatency = vi.hoisted(() => vi.fn());
vi.mock("../../clients/latency-logger.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/latency-logger.js")>()),
	logLatency,
}));

const fakeServer = fileURLToPath(
	new URL("../fixtures/fake-lsp-server.mjs", import.meta.url),
);
const env = setupTestEnvironment("pi-lens-5954-handler-");
const root = env.tmpDir;
const shimDir = path.join(root, "shim-bin");

function writeShim(name: string): void {
	fs.mkdirSync(shimDir, { recursive: true });
	const shim = path.join(shimDir, name);
	fs.writeFileSync(
		shim,
		[
			"#!/usr/bin/env node",
			`import(${JSON.stringify(pathToFileURL(fakeServer).href)});`,
			"",
		].join("\n"),
	);
	fs.chmodSync(shim, 0o755);
	if (process.platform === "win32") {
		fs.writeFileSync(`${shim}.cmd`, `@node "%~dp0${name}" %*\r\n`);
	}
}

/** A Cargo project at `<root>/<name>` holding one source file. */
function cargoProject(name: string): { dir: string; file: string } {
	const dir = path.join(root, name);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "Cargo.toml"), `[package]\nname = "x"\n`);
	const file = path.join(dir, "lib.rs");
	fs.writeFileSync(file, "let x = 1\n");
	return { dir, file };
}

/** `<root>/<name>` as a directory link to `target`, or undefined when the host refuses. */
function link(target: string, name: string): string | undefined {
	const at = path.join(root, name);
	try {
		fs.symlinkSync(target, at, "dir");
		return at;
	} catch {
		return undefined;
	}
}

async function runTool(cwd: string, file: string): Promise<string> {
	const config = await import("../../clients/lsp/config.js");
	await config.initLSPConfig(cwd);
	const { createLspDiagnosticsTool } =
		await import("../../tools/lsp-diagnostics.js");
	const result = (await createLspDiagnosticsTool().execute(
		"probe-5954",
		{ path: file, waitMs: 3000, serverScope: "primary" },
		undefined,
		null,
		{ cwd },
	)) as { content: Array<{ text?: string }> };
	return String(result.content[0]?.text);
}

type DeclineRecord = {
	filePath: string;
	metadata: { sessionRoots: string; nearestMarkerRoot: string };
};

function declineRecords(): DeclineRecord[] {
	return logLatency.mock.calls
		.map(([entry]) => entry as { phase?: string } & DeclineRecord)
		.filter((entry) => entry.phase === "lsp_capability_skip");
}

describe("#5954 a session rooted through a link", () => {
	let service: { shutdown: () => Promise<void> } | undefined;

	beforeAll(async () => {
		// Host-boundary stub: the fixture admits its project-code servers as a
		// trusted project.
		setProjectTrustState("trusted");
		writeShim("rust-analyzer");
		vi.stubEnv("PATH", `${shimDir}${path.delimiter}${process.env.PATH ?? ""}`);
		vi.stubEnv("FAKE_LSP_RESPOND_PULL_WITH", "items");
		const lsp = await import("../../clients/lsp/index.js");
		service = lsp.getLSPService();
	});

	beforeEach(() => {
		logLatency.mockClear();
	});

	afterAll(async () => {
		resetProjectTrust();
		vi.unstubAllEnvs();
		await cleanupTestEnvironmentsDrained("pi-lens-5954-handler-", {
			beforeDrain: async () => {
				await service?.shutdown();
			},
		});
	});

	it("reports the server's finding for a file in a session rooted at a link", async (ctx) => {
		const project = cargoProject("real-linked");
		const linkDir = link(project.dir, "link-session");
		if (linkDir === undefined) return ctx.skip("cannot create symlinks here");

		const text = await runTool(linkDir, path.join(linkDir, "lib.rs"));

		expect(text).toContain("Primary LSP (rust): 1 diagnostic.");
		expect(text).not.toContain("unconfirmed");
		expect(declineRecords()).toEqual([]);
	});

	it("still declines a file outside the session, and the record shows the roots the gate compared", async (ctx) => {
		const session = cargoProject("real-session");
		const sessionLink = link(session.dir, "link-session-2");
		const foreign = cargoProject("foreign-project");
		if (sessionLink === undefined)
			return ctx.skip("cannot create symlinks here");

		const text = await runTool(sessionLink, foreign.file);

		expect(text).not.toContain("1 diagnostic");
		const records = declineRecords();
		expect(records).toHaveLength(1);
		const [record] = records;
		// The roots exactly as the registry holds them, not re-normalised for
		// display; none of them holds the declined file.
		expect(record.metadata.sessionRoots).toBe(
			getSessionRootsForTelemetry().join(", "),
		);
		const key = normalizeMapKey(record.filePath);
		for (const sessionRoot of record.metadata.sessionRoots.split(", "))
			expect(key.startsWith(`${sessionRoot}/`)).toBe(false);
	});
});
