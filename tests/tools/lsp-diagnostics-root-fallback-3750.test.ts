/**
 * #3750: when a server's project root could not be resolved (no Cargo.toml for
 * rust-analyzer, no dune-project for ocamllsp, ...) pi-lens still launches the
 * server rooted at the file's own directory and records
 * `lsp:server-root-fallback` (`resolveLspServerCwd`). A server in that state
 * analyses nothing for a detached file: rust-analyzer answers an EMPTY result,
 * and `lsp_diagnostics` rendered "Primary LSP (rust): confirmed clean." for a
 * file with a type error.
 *
 * Recurrence guarded: an empty answer from a server that was never given a
 * project read as clean because the verdict chain only asked the server's
 * capability tier, never how its root was resolved.
 *
 * These cases drive the REAL `lsp_diagnostics` handler, the real LSPService and
 * the real registry entries over a real stdio JSON-RPC wire. The only fake is
 * the language-server binary itself (tests/fixtures/fake-lsp-server.mjs), the
 * host boundary: a `rust-analyzer`/`ocamllsp`/`gopls` shim on PATH is launched
 * through the production `spawn` of `RustServer`/`OCamlServer`/`GoServer`, so
 * the root function, the root fallback and the verdict code are all production.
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
	onTestFinished,
	vi,
} from "vitest";
import { truncateForLedger } from "../../clients/ledger-bounds.js";
import { toDisplayPath } from "../../clients/path-utils.js";
import { resetSafeSpawnWindowsCommandCache } from "../../clients/safe-spawn.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { getStrategy } from "../../clients/lsp/wait-policy/strategies.js";
import { scaledTestTimeout } from "../support/test-timeout-scale.js";
import {
	cleanupTestEnvironmentsDrained,
	setupTestEnvironment,
} from "../clients/test-utils.js";
import { startFastClock } from "../support/fast-clock.js";

let stopFastClock: () => void;
beforeEach(() => {
	stopFastClock = startFastClock(2);
	onTestFinished(stopFastClock);
});

const fakeServer = fileURLToPath(
	new URL("../fixtures/fake-lsp-server.mjs", import.meta.url),
);
// The fixture root goes through `setupTestEnvironment` so the tmp-fixture
// hygiene gate attributes and sweeps it; the spawned servers hold the
// workspaces past the last assertion, so removal is the drained cleanup below.
const env = setupTestEnvironment("pi-lens-3750-");
const root = env.tmpDir;
const shimDir = path.join(root, "shim-bin");
const originalPath = process.env.PATH;

/** A fake language server launched under `name` from PATH. */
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
	resetSafeSpawnWindowsCommandCache();
}

/** Remove both spellings a Windows shim writes; a stale .cmd would still resolve. */
function removeShim(name: string): void {
	fs.rmSync(path.join(shimDir, name), { force: true });
	fs.rmSync(path.join(shimDir, `${name}.cmd`), { force: true });
	resetSafeSpawnWindowsCommandCache();
}

/**
 * The server's pull answer for the next spawn: `empty` is an answering server
 * with nothing to report (the detached-file shape), `items` a real finding for
 * every file, `mixed` a finding except for a file whose text carries the fake
 * server's clean marker.
 */
function answerWith(pull: "empty" | "items" | "mixed"): void {
	if (pull === "mixed") delete process.env.FAKE_LSP_RESPOND_PULL_WITH;
	else process.env.FAKE_LSP_RESPOND_PULL_WITH = pull;
}

let counter = 0;
function workspace(markers: Record<string, string> = {}): string {
	const dir = path.join(root, `ws-${counter++}`);
	fs.mkdirSync(dir, { recursive: true });
	for (const [name, body] of Object.entries(markers)) {
		fs.writeFileSync(path.join(dir, name), body);
	}
	return dir;
}

function source(dir: string, name: string, body = "let x = 1\n"): string {
	const file = path.join(dir, name);
	fs.writeFileSync(file, body);
	return file;
}

type ToolOutput = { text: string; details: Record<string, unknown> };

// #6257: the caller's `waitMs` runs from the touch start. A rust-analyzer's
// empty answer is unsettled until its begin window (the strategy row's
// `progressBeginGraceMs`, 1500 ms) has passed since the bytes reached the
// server, and the touch waits that window out inside the same budget, so the
// cold spawn of the shim (a node start, `initialize`, `didOpen`) spends what
// the window leaves. The flat 3000 ms left 1500 ms for it. Measured cold spawn
// before the window starts, under 8 burners pinned to the lane's cores: up to
// 1.2 s on 4 cores, 1.5 to 2.1 s on 2 (24 of 25 runs of the Cargo cell read
// "check timed out" there). The spawn is CPU-bound, so the lane's own scale
// (3 on the CI unit legs) widens its share; the window is the product's. The
// Windows repeat probe (50339358590) still timed out with the 6000 ms budget,
// so the spawn share is 3000 ms before scaling.
const RUST_BEGIN_WINDOW_MS = getStrategy("rust").progressBeginGraceMs ?? 0;
const QUERY_WAIT_MS = RUST_BEGIN_WINDOW_MS + scaledTestTimeout(3000);
// The caller wait budget plus a cold shim spawn can exceed Vitest's 5 s
// default: repeat probe run 50335729911 timed out at 5000 ms on run 1 while
// QUERY_WAIT_MS was 6000 ms on the Windows lane's scale 3.
const WAIT_TEST_TIMEOUT_MS = QUERY_WAIT_MS + scaledTestTimeout(5_000);

async function runTool(
	cwd: string,
	params: Record<string, unknown>,
): Promise<ToolOutput> {
	const config = await import("../../clients/lsp/config.js");
	await config.initLSPConfig(cwd);
	const { createLspDiagnosticsTool } =
		await import("../../tools/lsp-diagnostics.js");
	const result = (await createLspDiagnosticsTool().execute(
		"probe-3750",
		{ waitMs: QUERY_WAIT_MS, serverScope: "primary", ...params },
		undefined,
		null,
		{ cwd },
	)) as {
		content: Array<{ text?: string }>;
		details?: Record<string, unknown>;
	};
	return {
		text: String(result.content[0]?.text),
		details: result.details ?? {},
	};
}

describe("#3750 an empty result under a server-root fallback", () => {
	let service: { shutdown: () => Promise<void> } | undefined;

	beforeAll(async () => {
		// Host-boundary stub: this fixture exercises the real LSP service and
		// admits its project-code servers as a trusted project.
		setProjectTrustState("trusted");
		for (const name of [
			"rust-analyzer",
			"csharp-ls",
			"lua-language-server",
			"ocamllsp",
			"gopls",
		])
			writeShim(name);
		process.env.PATH = `${shimDir}${path.delimiter}${originalPath ?? ""}`;
		const lsp = await import("../../clients/lsp/index.js");
		service = lsp.getLSPService();
	});

	// #4397: the ledger keeps the first ENTRIES_PER_KIND rows of a kind. Every
	// sibling case records a `tool-cwd-resolution` row, so the case reading the
	// row for its own file saw it dropped once enough siblings had run first.
	beforeEach(() => {
		resetDegradationLedger();
	});

	afterAll(async () => {
		resetProjectTrust();
		process.env.PATH = originalPath;
		delete process.env.FAKE_LSP_RESPOND_PULL_WITH;
		await cleanupTestEnvironmentsDrained("pi-lens-3750-", {
			beforeDrain: async () => {
				await service?.shutdown();
			},
		});
	});

	it(
		"reports a rust file with no Cargo.toml as unconfirmed, naming the missing project",
		async () => {
			answerWith("empty");
			const dir = workspace();
			const file = source(dir, "orphan.rs");

			const { text, details } = await runTool(dir, { path: file });

			expect(text).toContain(
				"Primary LSP (rust): unconfirmed — rust-analyzer: no project root found for this file (looked for Cargo.toml / Cargo.lock)",
			);
			expect(text).toContain("NOT the same as 0 diagnostics");
			expect(text).toContain(
				"check the file from inside its project and re-run.",
			);
			expect(text).not.toContain("confirmed clean");
			expect(details.unconfirmed).toBe(true);
			expect(String(details.rootFallbackReason)).toContain("rust-analyzer");
			// The signal and the degradation row come from the one place.
			expect(
				getDegradationSummary()
					.find((group) => group.kind === "tool-cwd-resolution")
					?.latestReasons.map((row) => row.reason),
			).toContain(
				truncateForLedger(`lsp:server-root-fallback:${toDisplayPath(file)}`),
			);
		},
		WAIT_TEST_TIMEOUT_MS,
	);

	it(
		"stays unconfirmed on the second check of the same file (the once-only degradation row does not gate the verdict)",
		async () => {
			answerWith("empty");
			const dir = workspace();
			const file = source(dir, "twice.rs");

			const first = await runTool(dir, { path: file });
			const second = await runTool(dir, { path: file });

			expect(first.text).toContain("Primary LSP (rust): unconfirmed");
			expect(second.text).toContain("Primary LSP (rust): unconfirmed");
			expect(second.text).not.toContain("confirmed clean");
		},
		WAIT_TEST_TIMEOUT_MS,
	);

	it("reaches the pilens_diagnostics / lens_diagnostics source=lsp route unchanged", async () => {
		// The reported entry point folds into the same probe (tools/lens-diagnostics.ts).
		answerWith("empty");
		const dir = workspace();
		const file = source(dir, "viaLens.rs");
		const config = await import("../../clients/lsp/config.js");
		await config.initLSPConfig(dir);
		const { createLensDiagnosticsTool } =
			await import("../../tools/lens-diagnostics.js");
		const lens = createLensDiagnosticsTool({} as never, () => dir);

		const result = (await lens.execute(
			"probe-3750-lens",
			{ source: "lsp", scope: "paths", paths: [file], serverScope: "primary" },
			undefined,
			null,
			{ cwd: dir },
		)) as { content: Array<{ text?: string }> };

		const text = String(result.content[0]?.text);
		expect(text).toContain("rust-analyzer: no project root found");
		expect(text).toContain("0 files confirmed clean, 1 unconfirmed");
		expect(text).not.toContain("No diagnostics found");
	});

	// Recurrence guarded (#6758 B1): the workspace sweep behind mode=full asked
	// the same server and never asked how its root resolved, so it counted the
	// rootless file proven.
	async function runFull(cwd: string, params: Record<string, unknown> = {}) {
		const config = await import("../../clients/lsp/config.js");
		await config.initLSPConfig(cwd);
		const { createLensDiagnosticsTool } =
			await import("../../tools/lens-diagnostics.js");
		const result = (await createLensDiagnosticsTool(
			{} as never,
			() => cwd,
		).execute(
			"probe-6758",
			{ mode: "full", refreshRunners: false, ...params },
			undefined,
			null,
			{ cwd },
		)) as {
			content: Array<{ text?: string }>;
			details: Record<string, unknown>;
		};
		return {
			text: String(result.content[0]?.text),
			details: result.details,
		};
	}

	it(
		"mode=full reports the rootless rust file unconfirmed, and does not cache it as clean",
		async () => {
			answerWith("empty");
			const dir = workspace();
			const file = source(dir, "orphan.rs");
			// Start the server first: the sweep's touch has no cold-spawn budget.
			stopFastClock();
			await runTool(dir, { path: file });

			for (const attempt of [1, 2]) {
				const { text, details } = await runFull(dir, { paths: [file] });

				expect(text, `sweep ${attempt}`).toContain(
					"rust-analyzer: no project root found for this file (looked for Cargo.toml / Cargo.lock); the server was started at the file's directory and may not have analysed it",
				);
				expect(details.provenFiles, `sweep ${attempt}`).toBe(0);
				expect(details.lspFilesUnconfirmed, `sweep ${attempt}`).toBe(1);
				expect(details.clean, `sweep ${attempt}`).not.toBe(true);
				// #6758 recurrence: advised a re-run that cannot add a project.
				expect(text, `sweep ${attempt}`).not.toContain("re-run mode=full");
				expect(text, `sweep ${attempt}`).toContain(
					"check these files from inside their project",
				);
			}
		},
		WAIT_TEST_TIMEOUT_MS,
	);

	// #6758 recurrence: a lookup that threw was told to change folders, though a
	// re-run may answer.
	it("keeps the re-run advice when the root lookup failed", async () => {
		const { retryAdvice } = await import("../../tools/unconfirmed-reasons.js");
		const answered = (cause: "failed" | "none") => ({
			rootFallback: {
				serverId: "rust",
				serverName: "rust-analyzer",
				rootMarkers: ["Cargo.toml"],
				requiresProjectRoot: true,
				cause,
			},
		});
		const tally = new Map([["root", 1]]);

		expect(retryAdvice([answered("failed")], tally)).toContain("re-run");
		expect(retryAdvice([answered("none")], tally)).not.toContain("re-run");
	});

	it(
		"mode=full keeps a Cargo project's file proven beside a rootless one, and clears once Cargo.toml appears",
		async () => {
			stopFastClock();
			answerWith("empty");
			const dir = workspace();
			fs.mkdirSync(path.join(dir, ".pi-lens"));
			fs.writeFileSync(
				path.join(dir, ".pi-lens", "lsp.json"),
				JSON.stringify({ disabledServers: ["ast-grep", "typos"] }),
			);
			fs.mkdirSync(path.join(dir, "proj"));
			fs.writeFileSync(
				path.join(dir, "proj", "Cargo.toml"),
				'[package]\nname = "x"\n',
			);
			const lib = source(path.join(dir, "proj"), "lib.rs");
			const loose = source(dir, "loose.rs");
			const only = { paths: [lib, loose] };
			// Start both rust clients: the sweep's touch has no cold-spawn budget.
			await runTool(dir, { path: lib });
			await runTool(dir, { path: loose });

			const first = await runFull(dir, only);

			expect(first.details.provenFiles).toBe(1);
			expect(first.details.lspFilesUnconfirmed).toBe(1);
			expect(first.text).toContain("rust-analyzer: no project root found");

			fs.writeFileSync(path.join(dir, "Cargo.toml"), '[package]\nname = "y"\n');
			await runTool(dir, { path: loose });
			const second = await runFull(dir, only);

			expect(second.details.provenFiles).toBe(2);
			expect(second.details.lspFilesUnconfirmed).toBe(0);
		},
		WAIT_TEST_TIMEOUT_MS,
	);

	// Recurrence guarded (#6758): an auxiliary's rows are no answer of the
	// primary's, so beside them a rootless file is still unconfirmed.
	// Recurrence guarded (#6758): a read that is already unconfirmed named a
	// stale look as its cause.
	it("names no stale risk for a read that is already unconfirmed", async () => {
		const { judgeAnswer } = await import("../../clients/lsp/answer-verdict.js");
		const dir = workspace({ "Cargo.toml": "[package]\n" });
		const verdict = await judgeAnswer(source(dir, "s.rs"), dir, {
			confirmation: "unconfirmed",
			rows: [],
			mayBeStale: true,
		});
		expect(verdict.staleRisk).toBe(false);
	});

	it("judges a rootless file by the primary's rows alone", async () => {
		const { judgeAnswer } = await import("../../clients/lsp/answer-verdict.js");
		const dir = workspace();
		const file = source(dir, "aux.rs");
		const judge = (serverId: string) =>
			judgeAnswer(file, dir, { confirmation: undefined, rows: [{ serverId }] });
		expect((await judge("typos")).confirmation).toBe("unconfirmed");
		expect((await judge("rust")).confirmation).toBeUndefined();
	});

	it("keeps confirmed clean for a rust file inside a Cargo project", async () => {
		answerWith("empty");
		const dir = workspace({ "Cargo.toml": '[package]\nname = "x"\n' });
		const file = source(dir, "lib.rs");

		const { text, details } = await runTool(dir, { path: file });

		expect(text).toContain("Primary LSP (rust): confirmed clean.");
		expect(text).not.toContain("unconfirmed");
		expect(details.unconfirmed).toBe(false);
		expect(details.rootFallbackReason).toBeUndefined();
	});

	it("still reports the findings a fallback-rooted server does publish", async () => {
		answerWith("items");
		const dir = workspace();
		const file = source(dir, "found.rs");

		const { text, details } = await runTool(dir, { path: file });

		expect(text).toContain("Primary LSP (rust): 1 diagnostic.");
		expect(text).not.toContain("unconfirmed");
		expect(details.primaryDiagnosticsCount).toBe(1);
	});

	it("applies to every server that requires a project, not only rust (csharp-ls)", async () => {
		answerWith("empty");
		// A project one level BELOW the file's directory: csharp-ls searches its
		// cwd recursively, so pi-lens starts it at the fallback root (#4806 F4)
		// and the #3750 demotion applies to its empty answer.
		const dir = workspace();
		fs.mkdirSync(path.join(dir, "sub"));
		fs.writeFileSync(path.join(dir, "sub", "App.csproj"), "<Project />\n");
		const file = source(dir, "Orphan.cs");

		const { text } = await runTool(dir, { path: file });

		expect(text).toContain(
			"Primary LSP (csharp): unconfirmed — csharp-ls: no project root found for this file",
		);
		// A hosted server was not declined by the bounded search (#4806 N3).
		expect(text).not.toContain("bounded search");
		expect(text).not.toContain("confirmed clean");
	});

	// Recurrence guarded (#4806 N3): a project deeper than the 128-directory search
	// bound declines, and the sentence "no project root found" then asserted an
	// absence the bounded search could not support; the declined reason names the
	// bound (on this path only: the rust case above must not carry it).
	// Recurrence guarded (#4806 F1): csharp-ls aborts without a project file, so
	// the registry declines the spawn at a project-less fallback root. No client
	// then answers, and the primary line said only "could not be started, or was
	// still starting" (a transient start problem) while the #3750 root verdict
	// that names the durable cause never reached the model.
	it("names the missing project when csharp-ls is declined at a project-less root", async () => {
		answerWith("empty");
		const dir = workspace();
		const file = source(dir, "Orphan.cs");

		const { text, details } = await runTool(dir, { path: file });

		expect(text).toMatch(
			/Primary LSP \(csharp[^)]*\): not available — no primary language server answered for this file/,
		);
		expect(text).toContain(
			"csharp-ls: no project root found for this file (looked for *.csproj / *.sln / *.slnx, including a bounded search of 128 directories below it).",
		);
		expect(text).not.toContain("confirmed clean");
		expect(text).not.toContain("started at the file's directory");
		expect(details.unconfirmed).toBe(true);
		expect(details.rootFallbackReason).toBe(
			"csharp-ls: no project root found for this file (looked for *.csproj / *.sln / *.slnx, including a bounded search of 128 directories below it)",
		);
		// The decline is the registry's policy record, not a spawn failure.
		const declined = getDegradationSummary().find(
			(group) => group.kind === "lsp-root-declined",
		);
		expect(declined?.latestReasons[0]?.subject).toContain("csharp:");
	});

	// Recurrence guarded (#4806 N2): the root verdict on an unavailable primary
	// was wired for every `requiresProjectRoot` server but pinned only for
	// csharp-ls, so narrowing either arm of the widening to csharp stayed green.
	// Here rust-analyzer's command is a path that does not exist (no client ever
	// runs), and the file has no Cargo.toml: the model must read the durable cause
	// (no project), not only the transient "could not be started".
	it("names the missing project when a rust-analyzer that cannot start is asked about a project-less file (single file and batch)", async () => {
		answerWith("empty");
		const savedInstall = process.env.PI_LENS_DISABLE_LSP_INSTALL;
		process.env.PI_LENS_DISABLE_LSP_INSTALL = "1";
		try {
			const dir = workspace();
			fs.mkdirSync(path.join(dir, ".pi-lens"));
			fs.writeFileSync(
				path.join(dir, ".pi-lens", "lsp.json"),
				JSON.stringify({
					serverOverrides: {
						rust: { command: [path.join(dir, "missing", "rust-analyzer")] },
					},
				}),
			);
			const first = source(dir, "one.rs");
			const second = source(dir, "two.rs");

			const single = await runTool(dir, { path: first });

			expect(single.text).toMatch(
				/Primary LSP \(rust\): not available — no primary language server answered for this file/,
			);
			expect(single.text).toContain(
				"rust-analyzer: no project root found for this file (looked for Cargo.toml / Cargo.lock).",
			);
			expect(single.text).not.toContain("started at the file's directory");
			// The bounded csharp-ls search is not rust-analyzer's decision.
			expect(single.text).not.toContain("bounded search");
			expect(single.details.unconfirmed).toBe(true);
			expect(single.details.rootFallbackReason).toBe(
				"rust-analyzer: no project root found for this file (looked for Cargo.toml / Cargo.lock)",
			);

			const batch = await runTool(dir, { paths: [first, second] });

			expect(batch.text).toContain("0 files confirmed clean, 2 unconfirmed");
			expect(batch.text).toContain(
				"2 with no primary language server answer (it could not be started, or was still starting): rust-analyzer: no project root found for this file (looked for Cargo.toml / Cargo.lock). NOT the same as 0 diagnostics.",
			);
			expect(batch.text).not.toContain("bounded search");
		} finally {
			if (savedInstall === undefined)
				delete process.env.PI_LENS_DISABLE_LSP_INSTALL;
			else process.env.PI_LENS_DISABLE_LSP_INSTALL = savedInstall;
		}
	}, 30_000);

	// Recurrence guarded: #3750 round 1 demoted all 11 undefined-root servers, so a
	// healthy Lua repo (`.luarc.json` is optional; lua-language-server analyses
	// standalone files) could never read confirmed clean.
	it("keeps confirmed clean for a server whose root markers are optional (lua-language-server)", async () => {
		answerWith("empty");
		const dir = workspace();
		const file = source(dir, "main.lua");

		const { text, details } = await runTool(dir, { path: file });

		expect(text).toContain("Primary LSP (lua): confirmed clean.");
		expect(details.unconfirmed).toBe(false);
		expect(details.rootFallbackReason).toBeUndefined();
	});

	it("keeps confirmed clean for a second server whose markers are optional (ocamllsp)", async () => {
		answerWith("empty");
		const dir = workspace();
		const file = source(dir, "orphan.ml");

		const { text } = await runTool(dir, { path: file });

		expect(text).toContain("Primary LSP (ocaml): confirmed clean.");
	});

	// Recurrence guarded: the round-1 text said "no project root found (looked for
	// Cargo.toml / Cargo.lock)" while a Cargo.toml sat right there, because
	// NearestRoot refuses fixture and ignored directories.
	it("uses neutral wording when a marker exists but the directory is excluded as a root", async () => {
		answerWith("empty");
		const dir = workspace();
		const crate = path.join(dir, "__fixtures__", "crate");
		fs.mkdirSync(path.join(crate, "src"), { recursive: true });
		fs.writeFileSync(path.join(crate, "Cargo.toml"), '[package]\nname = "z"\n');
		const file = source(path.join(crate, "src"), "lib.rs");

		const { text } = await runTool(dir, { path: file });

		expect(text).toContain(
			"Primary LSP (rust): unconfirmed — rust-analyzer: found Cargo.toml for this file but pi-lens did not select it as the project root",
		);
		expect(text).not.toContain("no project root found");
	});

	// Recurrence guarded (F4, round 2 verify): a rust file with no Cargo.toml
	// inside a real git repo read "found .git ... did not select it as the project
	// root", because the wording probe's own `.git` fallback marker is not one of
	// rust's rootMarkers. Nothing was refused; no project root was found.
	it("names the missing project, not a refused .git, for a rust file in a git repo with no Cargo.toml", async () => {
		answerWith("empty");
		const repo = workspace();
		// A repository as `isRealGitMarker` reads one (a `.git` directory with a
		// HEAD, clients/path-utils.ts); a real `git init` spawn is not needed.
		fs.mkdirSync(path.join(repo, ".git"));
		fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
		const file = source(repo, "orphan.rs");

		for (const sessionCwd of [repo, path.dirname(repo)]) {
			const { text } = await runTool(sessionCwd, { path: file });

			expect(text).toContain(
				"Primary LSP (rust): unconfirmed — rust-analyzer: no project root found for this file (looked for Cargo.toml / Cargo.lock)",
			);
			expect(text).not.toContain("did not select");
			expect(text).not.toContain("found .git");
		}
	});

	it("keeps confirmed clean for a server whose root falls back to the file directory by design (gopls)", async () => {
		answerWith("empty");
		const dir = workspace();
		const file = source(dir, "main.go");

		const { text } = await runTool(dir, { path: file });

		expect(text).toContain("Primary LSP (go): confirmed clean.");
	});

	it("names the fallback in an explicit batch and keeps the in-project file confirmed clean", async () => {
		answerWith("empty");
		const bare = source(workspace(), "orphan.rs");
		const projectDir = workspace({ "Cargo.toml": '[package]\nname = "y"\n' });
		const inProject = source(projectDir, "lib.rs");

		const { text, details } = await runTool(root, {
			paths: [bare, inProject],
		});

		expect(text).toContain("1 file confirmed clean, 1 unconfirmed");
		expect(text).toContain(
			"rust-analyzer: no project root found for this file (looked for Cargo.toml / Cargo.lock)",
		);
		expect(text).not.toContain("silent-on-clean");
		expect(details.filesChecked).toBe(2);
	});

	it("joins the distinct reasons of different servers in one batch", async () => {
		answerWith("empty");
		const dir = workspace();
		const rust = source(dir, "orphan.rs");
		const csharp = source(dir, "Orphan.cs");

		const { text } = await runTool(root, { paths: [rust, csharp] });

		expect(text).toContain("0 files confirmed clean, 2 unconfirmed");
		// The declined csharp-ls file names its root verdict with the files no
		// server answered; the rust file keeps the hosted-server wording.
		expect(text).toContain(
			"1 with no primary language server answer (it could not be started, or was still starting): csharp-ls: no project root found for this file (looked for *.csproj / *.sln / *.slnx, including a bounded search of 128 directories below it); the other 1: rust-analyzer: no project root found for this file (looked for Cargo.toml / Cargo.lock); the server was started at the file's directory and may not have analysed it",
		);
		expect(text).toContain("NOT the same as 0 diagnostics.");
	});

	it("counts a fallback-rooted file that published findings as findings in a batch, and only its empty sibling as unconfirmed", async () => {
		answerWith("mixed");
		const dir = workspace();
		const empty = source(dir, "orphan.rs", "// fake-lsp-clean\n");
		const found = source(dir, "found.rs");

		const { text } = await runTool(root, { paths: [empty, found] });

		expect(text).toContain("findings=1");
		expect(text).toContain("inconclusive=1");
		expect(text).toContain("0 files confirmed clean, 1 unconfirmed");
	});

	it("names the fallback in a directory scan that also found diagnostics", async () => {
		answerWith("mixed");
		const dir = workspace();
		source(dir, "orphan.rs", "// fake-lsp-clean\n");
		source(dir, "found.rs");

		const { text } = await runTool(dir, { path: dir });

		expect(text).toContain("Total diagnostics: 1");
		expect(text).toContain("1 unconfirmed");
		expect(text).toContain(
			"rust-analyzer: no project root found for this file (looked for Cargo.toml / Cargo.lock)",
		);
		expect(text).not.toContain("silent-on-clean");
	});

	it("names the fallback in a directory scan", async () => {
		answerWith("empty");
		const dir = workspace();
		source(dir, "orphan.rs");

		const { text } = await runTool(dir, { path: dir });

		expect(text).toContain("1 unconfirmed");
		expect(text).toContain(
			"(1 unconfirmed in all). NOT the same as 0 diagnostics.",
		);
		expect(text).toContain(
			"rust-analyzer: no project root found for this file (looked for Cargo.toml / Cargo.lock)",
		);
		expect(text).not.toContain("silent-on-clean");
	});
	// Recurrence guarded (#6051): fsautocomplete absent at every candidate path
	// read as "no project root found (looked for *.fsproj / *.sln)", so the
	// reader went looking for a project file when the missing thing was the
	// binary. The launcher's typed `tool-not-found` never reached the report.
	describe("#6051 a server whose every launch path came back tool-not-found", () => {
		// Recurrence guarded (#6051 F1): with installs enabled, a host that has a
		// .NET SDK runs a real `dotnet tool install fsautocomplete`, launches the
		// real server and reds the "binary absent" cases (CI, run 48585478895).
		// These cases state an absent binary, so no installer may run.
		let savedInstallKillSwitch: string | undefined;
		beforeAll(() => {
			savedInstallKillSwitch = process.env.PI_LENS_DISABLE_LSP_INSTALL;
			process.env.PI_LENS_DISABLE_LSP_INSTALL = "1";
		});
		afterAll(() => {
			if (savedInstallKillSwitch === undefined)
				delete process.env.PI_LENS_DISABLE_LSP_INSTALL;
			else process.env.PI_LENS_DISABLE_LSP_INSTALL = savedInstallKillSwitch;
		});

		async function triedPaths(): Promise<string[]> {
			const launch = await import("../../clients/lsp/server-launch.js");
			return launch.dotnetToolCandidates("fsautocomplete");
		}

		it("names the missing binary and the paths tried, not a missing project root (single file)", async () => {
			answerWith("empty");
			const dir = workspace();
			const file = source(dir, "Program.fs");

			const { text, details } = await runTool(dir, { path: file });

			expect(text).toMatch(
				/Primary LSP \(fsharp\): not available — no primary language server answered for this file/,
			);
			expect(text).toContain("FSAutocomplete was not found at any launch path");
			for (const tried of await triedPaths()) expect(text).toContain(tried);
			expect(text).not.toContain("no project root found");
			expect(text).not.toContain("*.fsproj");
			expect(text).not.toContain("started at the file's directory");
			expect(details.unconfirmed).toBe(true);
		}, 30_000);

		it("names the binary where a project root exists too (no root sentence is involved)", async () => {
			answerWith("empty");
			const dir = workspace({ "App.fsproj": "<Project />\n" });
			const file = source(dir, "Program.fs");

			const { text } = await runTool(dir, { path: file });

			expect(text).toContain("FSAutocomplete was not found at any launch path");
			expect(text).not.toContain("no project root found");
		}, 30_000);

		it("names the binary in a batch tally, for a project-less file and one under a project root", async () => {
			answerWith("empty");
			const one = source(workspace(), "One.fs");
			const two = source(
				workspace({ "App.fsproj": "<Project />\n" }),
				"Two.fs",
			);

			const { text } = await runTool(root, { paths: [one, two] });

			expect(text).toContain("0 files confirmed clean, 2 unconfirmed");
			expect(text).toContain(
				"2 with no primary language server answer (it could not be started, or was still starting): FSAutocomplete was not found at any launch path",
			);
			expect(text).not.toContain("no project root found");
		}, 30_000);

		// Recurrence guarded (#6051): the all-candidates rule. One candidate that
		// failed for another reason (here a script that exits 1) means the binary
		// is not shown absent, so no not-found record may be made.
		it("collects the candidates only when every one came back tool-not-found", async () => {
			const launch = await import("../../clients/lsp/server-launch.js");
			const dir = workspace();
			const missing = path.join(dir, "no-such-server");
			const second = path.join(dir, "no-such-server-2");
			const unlaunchable = path.join(
				dir,
				process.platform === "win32" ? "fail.cmd" : "fail.sh",
			);
			fs.writeFileSync(
				unlaunchable,
				process.platform === "win32" ? "@exit /b 1\r\n" : "#!/bin/sh\nexit 1\n",
			);
			fs.chmodSync(unlaunchable, 0o755);
			const spec = (candidates: string[], toolNotFound: string[]) => ({
				candidates,
				args: [],
				cwd: dir,
				toolNotFound,
			});

			const allMissing: string[] = [];
			await expect(
				launch.resolveAndLaunch(spec([missing, second], allMissing), false),
			).resolves.toBeUndefined();
			expect(allMissing).toEqual([missing, second]);

			const mixed: string[] = [];
			await launch
				.resolveAndLaunch(spec([missing, unlaunchable], mixed), false)
				.catch(() => undefined);
			expect(mixed).toEqual([]);
		}, 30_000);

		it("records an interactive server's command too (lean, the other project-requiring family)", async () => {
			const launch = await import("../../clients/lsp/server-launch.js");
			const { LeanServer } = await import("../../clients/lsp/server.js");
			launch.resetDirectLspCommandAvailability();
			const dir = workspace();
			const savedPath = process.env.PATH;
			// Only the shim directory: `lake` is absent whatever the host installs.
			process.env.PATH = shimDir;
			try {
				expect(await LeanServer.spawn(dir)).toBeUndefined();
				expect(launch.getLspLaunchNotFound("lean")).toEqual({
					serverName: "Lean 4 Language Server",
					tried: ["lake"],
				});
			} finally {
				process.env.PATH = savedPath;
				launch.resetDirectLspCommandAvailability();
			}
		}, 30_000);

		// Recurrence guarded (#6051): the fix must not retire the root sentence for
		// a server that DID run at a directory it cannot analyse; this one is
		// hosted (a client answered empty), so the binary was found.
		it("keeps the root sentence for a fsautocomplete that ran at a project-less directory", async () => {
			writeShim("fsautocomplete");
			try {
				answerWith("empty");
				const dir = workspace();
				const file = source(dir, "Hosted.fs");

				const { text } = await runTool(dir, { path: file });

				expect(text).toContain(
					"FSAutocomplete: no project root found for this file (looked for *.fsproj / *.sln / *.slnx); the server was started at the file's directory and may not have analysed it",
				);
				expect(text).not.toContain("was not found at any launch path");
			} finally {
				removeShim("fsautocomplete");
			}
		}, 30_000);

		it("clears the record when a later launch succeeds, and at the session re-arm", async () => {
			const launch = await import("../../clients/lsp/server-launch.js");
			const { FSharpServer } = await import("../../clients/lsp/server.js");
			const dir = workspace();

			expect(await FSharpServer.spawn(dir)).toBeUndefined();
			expect(launch.getLspLaunchNotFound("fsharp")?.tried).toEqual(
				await triedPaths(),
			);

			launch.resetDirectLspCommandAvailability();
			expect(launch.getLspLaunchNotFound("fsharp")).toBeUndefined();

			expect(await FSharpServer.spawn(dir)).toBeUndefined();
			writeShim("fsautocomplete");
			try {
				const launched = await FSharpServer.spawn(dir);
				expect(launched?.process).toBeDefined();
				launched?.process.process.kill();
				expect(launch.getLspLaunchNotFound("fsharp")).toBeUndefined();
			} finally {
				removeShim("fsautocomplete");
			}
		}, 30_000);

		// Recurrence guarded (#6051 F2/F10): a launch in flight when the service
		// re-arms (`resetLSPService` bumps the generation and clears the record)
		// published its paths afterwards, so the stale record stood until the
		// server's next spawn attempt. The fsharp launch is held inside the real
		// `dotnet tool install` stage by a `dotnet` shim, the host boundary.
		it("does not publish a record from a launch that was in flight at the session re-arm", async () => {
			const launch = await import("../../clients/lsp/server-launch.js");
			const { FSharpServer } = await import("../../clients/lsp/server.js");
			const dir = workspace();
			const started = path.join(dir, "dotnet-started");
			const release = path.join(dir, "dotnet-release");
			const gate = path.join(shimDir, "dotnet");
			fs.mkdirSync(shimDir, { recursive: true });
			fs.writeFileSync(
				gate,
				[
					"#!/usr/bin/env node",
					'const fs = process.getBuiltinModule("node:fs");',
					"fs.writeFileSync(" + JSON.stringify(started) + ', "1");',
					"const wait = new Int32Array(new SharedArrayBuffer(4));",
					"while (!fs.existsSync(" +
						JSON.stringify(release) +
						")) Atomics.wait(wait, 0, 0, 20);",
					"process.exit(1);",
					"",
				].join("\n"),
			);
			fs.chmodSync(gate, 0o755);
			if (process.platform === "win32")
				fs.writeFileSync(gate + ".cmd", '@node "%~dp0dotnet" %*\r\n');
			delete process.env.PI_LENS_DISABLE_LSP_INSTALL;
			try {
				// Event-driven, no polling: the watcher is armed before the spawn.
				const installRunning = new Promise<void>((resolve) => {
					const watcher = fs.watch(dir, (_event, name) => {
						if (name !== "dotnet-started") return;
						watcher.close();
						resolve();
					});
				});
				const inFlight = FSharpServer.spawn(dir);
				await installRunning;
				// The service retires while the install stage is running.
				launch.resetLspLaunchAvailabilityGeneration();
				launch.resetDirectLspCommandAvailability();
				fs.writeFileSync(release, "1");

				expect(await inFlight).toBeUndefined();
				expect(launch.getLspLaunchNotFound("fsharp")).toBeUndefined();
			} finally {
				fs.writeFileSync(release, "1");
				process.env.PI_LENS_DISABLE_LSP_INSTALL = "1";
				fs.rmSync(gate, { force: true });
				fs.rmSync(gate + ".cmd", { force: true });
				launch.resetDirectLspCommandAvailability();
			}
		}, 60_000);

		// Recurrence guarded (#6051 F2/F10): the same stale publication from the
		// interactive spawn, whose record is made after the launch settles.
		it("does not publish an interactive server's record after the session re-arm", async () => {
			const launch = await import("../../clients/lsp/server-launch.js");
			const { LeanServer } = await import("../../clients/lsp/server.js");
			launch.resetDirectLspCommandAvailability();
			const dir = workspace();
			const savedPath = process.env.PATH;
			process.env.PATH = shimDir;
			try {
				// The launch is started, not yet settled, when the service re-arms.
				const inFlight = LeanServer.spawn(dir);
				launch.resetLspLaunchAvailabilityGeneration();
				launch.resetDirectLspCommandAvailability();

				expect(await inFlight).toBeUndefined();
				expect(launch.getLspLaunchNotFound("lean")).toBeUndefined();
			} finally {
				process.env.PATH = savedPath;
				launch.resetDirectLspCommandAvailability();
			}
		}, 30_000);

		// Recurrence guarded (#6051 F4): an interactive launch that succeeds after
		// an earlier not-found attempt must clear that attempt's record; only the
		// attempt-start clear does it (the success return does not). The negative
		// cache skips a retry for ten minutes, so the clock moves past it.
		it("clears an interactive server's record when a later attempt launches", async () => {
			const launch = await import("../../clients/lsp/server-launch.js");
			const { LeanServer } = await import("../../clients/lsp/server.js");
			launch.resetDirectLspCommandAvailability();
			const dir = workspace();
			const savedPath = process.env.PATH;
			process.env.PATH = shimDir;
			try {
				expect(await LeanServer.spawn(dir)).toBeUndefined();
				expect(launch.getLspLaunchNotFound("lean")?.tried).toEqual(["lake"]);

				writeShim("lake");
				stopFastClock();
				vi.useFakeTimers({ toFake: ["Date"] });
				vi.setSystemTime(Date.now() + 60 * 60_000);
				const launched = await LeanServer.spawn(dir);
				launched?.process.process.kill();

				expect(launched?.process).toBeDefined();
				expect(launch.getLspLaunchNotFound("lean")).toBeUndefined();
			} finally {
				vi.useRealTimers();
				removeShim("lake");
				process.env.PATH = savedPath;
				launch.resetDirectLspCommandAvailability();
			}
		}, 30_000);
	});
});
