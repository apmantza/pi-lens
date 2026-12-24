// flake-shape: real-process-spawn — the order of the empty pull and the server's refresh request comes from a real server over stdio
// flake-shape: elapsed-time-assertion — the hold's bound is wall-clock: a server that never refreshes must stop costing a wait once it has passed
/**
 * #6503: `lsp_diagnostics` read "confirmed clean" on a broken Swift file right
 * after sourcekit-lsp started.
 *
 * Recurrence this file prevents: sourcekit-lsp answers `textDocument/diagnostic`
 * with an empty report while it prepares the package (60 of 60 first calls),
 * then sends `workspace/diagnostic/refresh`. The same holds after a Created
 * Swift file (4 of 10). pi-lens read that report as a clean file.
 *
 * The real `LSPService` runs over the fixture server
 * (`FAKE_LSP_REFRESH_GATE_MS`), registered under the `swift` id so it reads
 * that strategy row.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vitest";
import { resetBoundedTelemetry } from "../../../clients/bounded-telemetry.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import { _setServersForFileForTests } from "../../../clients/lsp/config.js";
import { LSPService } from "../../../clients/lsp/index.js";
import { spawnFakeLspServer } from "../../support/fake-lsp-server.js";
import { removeTempDirSync } from "../test-utils.js";
import { REAL_CHILD_SPEED, startFastClock } from "../../support/fast-clock.js";

let stopFastClock: () => void;
beforeEach(() => {
	stopFastClock = startFastClock(REAL_CHILD_SPEED);
	onTestFinished(stopFastClock);
});

const { getServersForFileWithConfig } = vi.hoisted(() => ({
	getServersForFileWithConfig: vi.fn(),
}));

const DIRTY = 'let gateSeed: Int = "x"\n';
const CLEAN = "// fake-lsp-clean\n";

describe("an empty pull before the server's refresh is not a clean file (#6503)", () => {
	let tmp: string;
	let service: LSPService;

	beforeEach(() => {
		_setServersForFileForTests(getServersForFileWithConfig);
		tmp = fs.realpathSync(
			fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-refresh-6503-")),
		);
		fs.writeFileSync(path.join(tmp, "Package.swift"), "// package\n");
		resetDegradationLedger();
		resetBoundedTelemetry();
		service = new LSPService();
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await service.shutdown();
		removeTempDirSync(tmp);
	});

	function register(gate: string): void {
		const server = {
			id: "swift",
			name: "swift",
			extensions: [".swift"],
			idleEviction: "resident",
			root: async () => tmp,
			spawn: async () => ({
				process: await spawnFakeLspServer({
					cwd: tmp,
					env: { ...process.env, FAKE_LSP_REFRESH_GATE_MS: gate },
				}),
				source: "test",
			}),
		};
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".swift") ? [server] : [],
		);
	}

	const touch = (name: string, content: string, waitMs?: number) => {
		const filePath = path.join(tmp, name);
		fs.writeFileSync(filePath, content);
		return service.touchFile(filePath, content, {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			source: "dispatch",
			...(waitMs !== undefined && { maxDiagnosticsWaitMs: waitMs }),
		});
	};
	const finding = [expect.objectContaining({ code: "FAKE1001" })];

	it("reports the finding the server gives after its refresh", async () => {
		register("500");
		const result = await touch("main.swift", DIRTY);

		expect(result?.diags).toEqual(finding);
		expect(result?.confirmation).toBe("confirmed");
	}, 30_000);

	it("confirms a clean file once the refresh arrived, and does not hold it again", async () => {
		register("500");
		const cold = await touch("main.swift", CLEAN);
		expect(cold?.confirmation).toBe("confirmed");

		const warm = await touch("main.swift", CLEAN.concat("// edit\n"), 400);
		expect(warm?.confirmation).toBe("confirmed");
	}, 30_000);

	it("settles a finding at once, before any refresh", async () => {
		register("never");
		const result = await touch(
			"main.swift",
			"// fake-lsp-early-finding\n",
			5000,
		);

		expect(result?.diags).toEqual([
			expect.objectContaining({ code: "EARLY1" }),
		]);
		expect(result?.confirmation).toBe("confirmed");
	}, 30_000);

	it("holds an empty answer again after a new file, until the next refresh", async () => {
		register("500");
		await touch("main.swift", CLEAN);
		const result = await touch("Added.swift", DIRTY);

		expect(result?.diags).toEqual(finding);
	}, 30_000);

	/** The turn-end path (`clients/actionable-warnings.ts`): open, then read. */
	const openAndRead = async (name: string, content: string) => {
		const filePath = path.join(tmp, name);
		fs.writeFileSync(filePath, content);
		await service.openFile(filePath, content);
		return service.getDiagnostics(filePath);
	};

	it("holds a new file from its open, before the watch batch names it", async () => {
		register("500");
		await touch("main.swift", CLEAN);

		// Recurrence: the empty pull came back before the 100 ms batch that
		// armed the hold, and was read as a clean file.
		expect(await openAndRead("Added.swift", DIRTY)).toEqual(finding);
	}, 30_000);

	it("keeps holding a new file when a refresh about another file lands first", async () => {
		register("500");
		await touch("main.swift", CLEAN);

		// The refresh leaves at the open, before the batch that names the file.
		const content = DIRTY.concat("// fake-lsp-foreign-refresh\n");
		expect(await openAndRead("Added.swift", content)).toEqual(finding);
	}, 30_000);

	it("waits for a file created after the start-up hold ran out", async () => {
		register("300");
		// No target, so no refresh ever ends the start-up hold.
		await touch("Outside.swift", CLEAN, 600);
		const realNow = Date.now.bind(Date);
		vi.spyOn(Date, "now").mockImplementation(() => realNow() + 11_000);

		const result = await touch("Added.swift", DIRTY, 5000);
		expect(result?.diags).toEqual(finding);
	}, 30_000);

	const clientOf = async () =>
		(await service.getClientForFile(path.join(tmp, "main.swift")))?.client;
	const announce = async (names: string[]) => {
		const client = await clientOf();
		client?.notify.announceCreated(
			names.map((name) => {
				const filePath = path.join(tmp, name);
				fs.writeFileSync(filePath, CLEAN);
				return { filePath, stat: fs.statSync(filePath) };
			}),
		);
		// The announcement is queued in microtasks (no server file filter).
		await new Promise((resolve) => setImmediate(resolve));
		client?.notify.flushWatched?.();
	};

	it("keeps the other files' verdicts when a new file gets no refresh", async () => {
		register("200");
		await touch("main.swift", CLEAN);
		const added = await touch("Outside.swift", CLEAN, 600);
		expect(added?.confirmation).not.toBe("confirmed");
		expect(added?.inconclusiveReason).toBe("server-loading");

		const other = await touch("main.swift", CLEAN.concat("// edit\n"), 400);
		expect(other?.confirmation).toBe("confirmed");
	}, 30_000);

	it("ends the wait of a new file when the file is deleted", async () => {
		register("200");
		await touch("main.swift", CLEAN);
		const gated = () =>
			getDegradationSummary()
				.filter((row) => row.kind === "lsp-server-loading-gated")
				.reduce((sum, row) => sum + row.count, 0);
		const before = gated();
		const held = touch("Outside.swift", CLEAN, 8000);
		// Refused once at receipt and once more as the wait starts.
		while (gated() < before + 2)
			await new Promise((resolve) => setImmediate(resolve));

		const filePath = path.join(tmp, "Outside.swift");
		fs.rmSync(filePath);
		await service.notifyExternalFileChange(filePath, 3);
		expect((await held)?.inconclusiveReason).toBeUndefined();
	}, 30_000);

	it("holds the whole server once more than 256 created files wait", async () => {
		register("200");
		await touch("main.swift", CLEAN);
		await touch("Outside.swift", CLEAN, 600);
		let edits = 0;
		const verdict = async () =>
			(await touch("Outside.swift", CLEAN.concat("// " + ++edits + "\n"), 400))
				?.confirmation;

		// Another language's file takes no place.
		await announce(Array.from({ length: 256 }, (_, i) => "n" + i + ".md"));
		expect(await verdict()).not.toBe("confirmed");

		// A deleted file gives its place back.
		await announce(
			Array.from({ length: 255 }, (_, i) => "Outside" + i + ".swift"),
		);
		(await clientOf())?.notify.watchedFileChange(
			path.join(tmp, "Outside7.swift"),
			3,
		);
		await announce(["Outside255.swift"]);
		expect(await verdict()).not.toBe("confirmed");
		const other = async (n: number) =>
			(await touch("main.swift", CLEAN.concat("// m" + n + "\n"), 400))
				?.confirmation;
		expect(await other(1)).toBe("confirmed");

		// The oldest entry goes, and no file reads clean for it.
		await announce(["Outside256.swift"]);
		expect(await verdict()).not.toBe("confirmed");
		expect(await other(2)).not.toBe("confirmed");

		// The next refresh ends the fallback.
		expect((await touch("Added.swift", DIRTY))?.diags).toEqual(finding);
		expect(await other(3)).toBe("confirmed");
	}, 60_000);

	it("reads unconfirmed, never clean, when no refresh comes, and stops waiting after the bound", async () => {
		stopFastClock();
		register("never");
		const first = await touch("main.swift", CLEAN, 600);
		expect(first?.inconclusive).toBe(true);
		expect(first?.inconclusiveReason).toBe("server-loading");
		expect(first?.confirmation).not.toBe("confirmed");

		// Past the bound: only the clock the hold reads moves.
		const realNow = Date.now.bind(Date);
		vi.spyOn(Date, "now").mockImplementation(() => realNow() + 11_000);
		const startedAt = performance.now();
		const later = await touch("main.swift", CLEAN.concat("// edit\n"), 8000);
		expect(later?.confirmation).not.toBe("confirmed");
		expect(later?.inconclusive).toBe(true);
		expect(performance.now() - startedAt).toBeLessThan(1000);
	}, 60_000);

	it("holds again after the server is restarted", async () => {
		register("500");
		await touch("main.swift", CLEAN);
		await service.shutdown();
		service = new LSPService();

		const result = await touch("main.swift", DIRTY);
		expect(result?.diags).toEqual(finding);
	}, 30_000);

	it("does not hold outside a package: a lone file is checked at once", async () => {
		fs.rmSync(path.join(tmp, "Package.swift"));
		register("never");
		const result = await touch("main.swift", CLEAN, 600);

		expect(result?.confirmation).toBe("confirmed");
	}, 30_000);
});
