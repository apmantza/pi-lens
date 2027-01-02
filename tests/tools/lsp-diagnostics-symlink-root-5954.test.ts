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
 * `rust-analyzer` shim on PATH through the production spawn. A decline is
 * read from the degradation ledger row the gate writes.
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
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import { normalizeMapKey } from "../../clients/path-utils.js";
import {
	cleanupTestEnvironmentsDrained,
	setupTestEnvironment,
} from "../clients/test-utils.js";
import { waitFor } from "../clients/interleaving-kit.js";

const fixture = (name: string): string =>
	fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
const env = setupTestEnvironment("pi-lens-5954-handler-");
const root = env.tmpDir;
const shimDir = path.join(root, "shim-bin");

function writeShim(name: string, server = "fake-lsp-server.mjs"): void {
	fs.mkdirSync(shimDir, { recursive: true });
	const shim = path.join(shimDir, name);
	fs.writeFileSync(
		shim,
		[
			"#!/usr/bin/env node",
			`import(${JSON.stringify(pathToFileURL(fixture(server)).href)});`,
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

/** The reasons of the decline gate's ledger rows (`recordOutsideRootDecline`). */
function declines(): string[] {
	return (
		getDegradationSummary()
			.find((group) => group.kind === "lsp-capability-skip")
			?.latestReasons.map((row) => row.reason) ?? []
	);
}

afterAll(() => cleanupTestEnvironmentsDrained("pi-lens-5954-handler-"));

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
		lsp.resetLSPService();
		service = lsp.getLSPService();
	});

	beforeEach(() => {
		resetDegradationLedger();
	});

	afterAll(async () => {
		resetProjectTrust();
		vi.unstubAllEnvs();
		await service?.shutdown();
	});

	it("reports the server's finding for a file in a session rooted at a link", async (ctx) => {
		const project = cargoProject("real-linked");
		const linkDir = link(project.dir, "link-session");
		if (linkDir === undefined) return ctx.skip("cannot create symlinks here");

		const text = await runTool(linkDir, path.join(linkDir, "lib.rs"));

		expect(text).toContain("Primary LSP (rust): 1 diagnostic.");
		expect(text).not.toContain("unconfirmed");
		expect(declines()).toEqual([]);
	});

	it("still declines a file in a project outside the session", async (ctx) => {
		const session = cargoProject("real-session");
		const sessionLink = link(session.dir, "link-session-2");
		const foreign = cargoProject("foreign-project");
		if (sessionLink === undefined)
			return ctx.skip("cannot create symlinks here");

		const text = await runTool(sessionLink, foreign.file);

		expect(text).not.toContain("1 diagnostic");
		// One row for the foreign root. The ledger appends a count and cuts a
		// long reason with an ellipsis (a deep TMPDIR reaches the cap), so the
		// row is compared as a prefix of the full reason.
		const reasons = declines();
		expect(reasons).toHaveLength(1);
		const shown = reasons[0].replace(/ \(count: \d+\)$/, "").replace(/…$/, "");
		const full = `declined LSP root outside session cwd: ${normalizeMapKey(foreign.dir)}`;
		expect(full.startsWith(shown), `${shown} is not a prefix of ${full}`).toBe(
			true,
		);
		expect(shown.length).toBeGreaterThan(
			"declined LSP root outside session cwd: ".length,
		);
	});
});

/**
 * #6529: a project folder deleted and made again at the same path (a re-added
 * git worktree, a fresh clone). The running server sits in the deleted folder;
 * sourcekit-lsp then answers every request with an empty full report, and the
 * broken file read clean for the rest of the session. The scripted server
 * below answers from its own working folder the same way.
 *
 * Not on Windows: a folder that is a running process's working folder cannot
 * be deleted there.
 */
describe.skipIf(process.platform === "win32")(
	"#6529 a project folder that was replaced",
	() => {
		let service: import("../../clients/lsp/index.js").LSPService;
		const control = path.join(root, "6529-control.json");

		const script = (extra: Record<string, unknown> = {}) =>
			fs.writeFileSync(
				control,
				JSON.stringify({
					items: [{ severity: 1, message: "broken" }],
					cwdFile: "Cargo.toml",
					...extra,
				}),
			);

		/** Delete the folder and make it again with the same two files. */
		function replace(name: string): void {
			fs.rmSync(path.join(root, name), { recursive: true });
			cargoProject(name);
		}

		const rows = (kind: string) =>
			getDegradationSummary().find((group) => group.kind === kind)?.count ?? 0;

		beforeAll(async () => {
			setProjectTrustState("trusted");
			writeShim("rust-analyzer", "scripted-lsp-server.mjs");
			vi.stubEnv(
				"PATH",
				`${shimDir}${path.delimiter}${process.env.PATH ?? ""}`,
			);
			vi.stubEnv("SCRIPTED_LSP_CONTROL", control);
			const lsp = await import("../../clients/lsp/index.js");
			lsp.resetLSPService();
			service = lsp.getLSPService();
		});

		beforeEach(() => {
			script();
			resetDegradationLedger();
		});

		afterAll(async () => {
			await service.shutdown();
			resetProjectTrust();
			vi.unstubAllEnvs();
		});

		it("starts one new server per replacement, and the broken file never reads clean", async () => {
			const { dir, file } = cargoProject("replaced");
			expect(await runTool(dir, file)).toContain("1 diagnostic.");
			const first = await service.getWarmClientForFile(file);

			for (const round of [1, 2]) {
				replace("replaced");
				expect(await runTool(dir, file)).toContain("1 diagnostic.");
				expect(rows("lsp-root-replaced")).toBe(round);
			}

			const last = await service.getWarmClientForFile(file);
			expect(first?.client.isAlive()).toBe(false);
			// A later check, and new files in the folder, reuse that server.
			fs.writeFileSync(path.join(dir, "other.rs"), "let y = 2\n");
			expect(await runTool(dir, file)).toContain("1 diagnostic.");
			expect((await service.getWarmClientForFile(file))?.client).toBe(
				last?.client,
			);
			expect(rows("lsp-root-replaced")).toBe(2);
		});

		it("serves no answer stored before the replacement", async () => {
			const { dir, file } = cargoProject("stored");
			await runTool(dir, file);
			const stored = () =>
				service.readCachedDiagnosticsForServers(file, new Set(["rust"]));
			expect((await stored()).get("rust")?.diags).toHaveLength(1);

			replace("stored");

			expect((await stored()).has("rust")).toBe(false);
			expect(await service.getWarmClientForFile(file)).toBeUndefined();
		});

		it("does not read clean when the folder is replaced while a request waits", async () => {
			const { dir, file } = cargoProject("in-flight");
			await runTool(dir, file);
			script({ silent: true });
			fs.writeFileSync(file, "let x = 2\n");
			const waiting = runTool(dir, file);
			await waitFor(
				() => fs.existsSync(`${control}.asked`),
				(asked) => asked,
			);
			replace("in-flight");
			script();

			const next = await runTool(dir, file);
			const before = await waiting;

			expect(next).toContain("1 diagnostic.");
			expect(before).not.toMatch(/confirmed clean/);
			expect(rows("lsp-root-replaced")).toBe(1);
		});

		it("answers from the new target when a project link is moved", async (ctx) => {
			const a = cargoProject("target-a");
			const b = cargoProject("target-b");
			const at = link(a.dir, "moved-link");
			if (at === undefined) return ctx.skip("cannot create symlinks here");
			const file = path.join(at, "lib.rs");
			expect(await runTool(at, file)).toContain("1 diagnostic.");

			fs.unlinkSync(at);
			link(b.dir, "moved-link");

			expect(await runTool(at, file)).toContain("1 diagnostic.");
			expect((await service.getWarmClientForFile(file))?.client.root).toBe(
				normalizeMapKey(b.dir),
			);
			expect(rows("lsp-root-replaced")).toBe(0);
		});
	},
);
