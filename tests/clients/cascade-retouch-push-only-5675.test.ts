// flake-shape: real-process-spawn — #5675: whether a push-only server is asked again about a dependent is decided on the wire (didChange frames and the publications they cause); only a spawned server speaking LSP over stdio shows it
/**
 * #5675: a push-only dependent whose only answer predates the edit is re-asked
 * once, and the answer it gives then is the cascade's observation.
 *
 * Recurrence this prevents: since #5046 a neighbour answer older than the run
 * reads unconfirmed, and nothing asked jdtls again. jdtls republishes ONE
 * importer shortly after the exporter edit (before the cascade starts) and
 * never the other, so the nightly java row only passed when a watcher
 * `Created` newer than the importer's last push (#4320) made the cascade's
 * touch re-send it: a coincidence of the fixture's birth time and the client's
 * start (88 ms idle, 107 ms under load against a 100 ms margin). A long-lived
 * production client never has that Created, so real jdtls importers stayed
 * unconfirmed every time.
 *
 * Production chain: the real `LSPService` and `createLSPClient` over a scripted
 * stdio server (`tests/fixtures/fake-lsp-server.mjs`, `FAKE_LSP_JDTLS_LIKE`),
 * the real review graph, and the real `computeCascadeForFile`. The fixture
 * files are older than the client by 250 ms, so no Created is ever recorded.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vitest";
import {
	neighbourShowsFinding,
	neighbourVerdict,
} from "../../scripts/lib/lsp-cascade-smoke.mjs";
import {
	_setServersForFileForTests,
	explainServersForFile,
	initLSPConfig,
} from "../../clients/lsp/config.js";
import { getLSPService, resetLSPService } from "../../clients/lsp/index.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { computeCascadeForFile } from "../../clients/dispatch/integration.js";
import { normalizeMapKey } from "../../clients/path-utils.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import {
	FAKE_LSP_SERVER_PATH,
	spawnFakeLspServer,
} from "../support/fake-lsp-server.js";
import { withEnv } from "../support/with-env.js";
import { waitFor } from "./interleaving-kit.js";
import { pinFixtureHome, setupTestEnvironment } from "./test-utils.js";
import { REAL_CHILD_SPEED, startFastClock } from "../support/fast-clock.js";

beforeEach(() => {
	onTestFinished(startFastClock(REAL_CHILD_SPEED));
});

const EXPORTER = "export function foo(x: number): number {\n\treturn x;\n}\n";
const EXPORTER_EDITED =
	"export function bar(x: number): number {\n\treturn x;\n}\n";
const IMPORTER = (name: string) =>
	`import { foo } from "./a";\nexport const ${name} = foo(1);\n`;
const FINDING = "no exported member";

let env: ReturnType<typeof setupTestEnvironment>;
let restoreEnv: () => void = () => {};
let restoreHome: () => void = () => {};
const pids = new Set<number>();
let caseSeq = 0;

type Shape = {
	/** The importer jdtls republishes on its own after the exporter edit. */
	early: string;
	/** `0`: the server never answers a re-ask. */
	revalidate: "0" | "1";
	/**
	 * Whether the server row declares `resendRecheck: "rechecks"` (#4782). A
	 * project `lsp.servers` row cannot declare it, so the declared case arms the
	 * test-only selection with the trait added; the default is declared, the
	 * server the cascade's re-send is for.
	 */
	rechecks?: boolean;
	/** The declared trait value; default "rechecks". */
	trait?: "rechecks" | "when-forced";
	/** #6708: the importer whose first re-send is dropped, or every one. */
	drop?: { once?: string; never?: string };
	/** The exporter's new bytes; default: the breaking edit. */
	edit?: string;
};

/**
 * One project, one client: warm all three files, edit the exporter on disk and
 * on the wire, let the server's own early republish land BEFORE the run starts
 * (cascadeStart is taken inside `computeCascadeForFile`), then run the cascade.
 */
async function runShape(shape: Shape) {
	caseSeq += 1;
	const proj = path.join(env.tmpDir, `p${caseSeq}`);
	const trace = path.join(env.tmpDir, `wire-${caseSeq}.log`);
	fs.mkdirSync(path.join(proj, "src"), { recursive: true });
	fs.writeFileSync(path.join(proj, "package.json"), "{}\n");
	fs.writeFileSync(
		path.join(proj, ".pi-lens.json"),
		`${JSON.stringify({
			lsp: {
				disabledServers: ["typescript", "deno"],
				servers: {
					"jdtls-like-5675": {
						command: process.execPath,
						args: [FAKE_LSP_SERVER_PATH],
						extensions: [".ts"],
						rootMarkers: ["package.json"],
						env: {
							FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
							FAKE_LSP_JDTLS_LIKE: "1",
							FAKE_LSP_JDTLS_EXPORTER: "a.ts",
							FAKE_LSP_JDTLS_EARLY: shape.early,
							FAKE_LSP_JDTLS_REVALIDATE: shape.revalidate,
							FAKE_LSP_TRACE_FILE: trace,
							...(shape.drop && {
								FAKE_LSP_JDTLS_DROP: shape.drop.once ?? "none",
								FAKE_LSP_JDTLS_NEVER: shape.drop.never ?? "",
							}),
						},
					},
				},
			},
		})}\n`,
	);
	const a = path.join(proj, "src", "a.ts");
	const b = path.join(proj, "src", "b.ts");
	const c = path.join(proj, "src", "c.ts");
	fs.writeFileSync(a, EXPORTER);
	fs.writeFileSync(b, IMPORTER("b"));
	fs.writeFileSync(c, IMPORTER("c"));
	// The client must start more than the watcher's birth margin (100 ms) after
	// these files were born, or the watcher records a Created and the cascade's
	// touch re-sends the importer by the #4320 accident this file is about.
	await waitFor(
		() => Date.now() - fs.statSync(c).birthtimeMs,
		(ageMs) => ageMs > 150,
	);

	await initLSPConfig(proj);
	if (shape.rechecks !== false)
		_setServersForFileForTests((filePath) =>
			explainServersForFile(filePath)
				.filter((entry) => entry.selected)
				.map((entry) => ({
					...entry.server,
					resendRecheck: shape.trait ?? ("rechecks" as const),
				})),
		);
	const service = getLSPService();
	for (const file of [a, b, c]) {
		await service.touchFile(file, fs.readFileSync(file, "utf8"), {
			diagnostics: "document",
			collectDiagnostics: true,
			maxClientWaitMs: 15_000,
		});
	}
	const spawned = await service.getClientForFile(b);
	const pid = spawned?.client.getProcessPid?.();
	if (pid) pids.add(pid);

	const edited = shape.edit ?? EXPORTER_EDITED;
	fs.writeFileSync(a, edited);
	await service.touchFile(a, edited, {
		diagnostics: "document",
		collectDiagnostics: true,
	});
	// The server's own republish of the early importer lands here, before the
	// run starts, so its answer predates cascadeStart (#5046). The warm-up
	// answer was clean; the republish carries the finding.
	if (shape.early !== "") {
		const earlyPath = path.join(proj, "src", shape.early);
		const client = spawned?.client;
		await waitFor(
			() => client?.getDiagnostics(earlyPath).length ?? 0,
			(count) => count > 0,
		);
	}

	const run = await computeCascadeForFile(a, proj, {
		turnSeq: 1,
		writeSeq: 1,
		projectRoot: proj,
	});
	const wire = fs.existsSync(trace)
		? fs.readFileSync(trace, "utf8").split("\n").filter(Boolean)
		: [];
	const changes = (file: string) =>
		wire.filter(
			(line) =>
				line === `recv textDocument/didChange ${pathToFileURL(file).href}`,
		).length;
	return {
		proj,
		run,
		serverId: spawned?.client.serverId,
		/** The importer's answer the server holds after the run. */
		heldFindingsOnB: spawned?.client.getDiagnostics(b).length ?? 0,
		bChanges: changes(b),
		cChanges: changes(c),
		verdict: (rel: string) => neighbourVerdict(run, proj, rel),
		shows: (rel: string) => neighbourShowsFinding(run, rel, FINDING),
	};
}

describe("push-only dependent whose only answer predates the edit (#5675)", () => {
	beforeAll(() => {
		env = setupTestEnvironment("pi-lens-retouch-5675-");
		restoreEnv = withEnv({
			PI_LENS_TEST_MODE: "0",
			PI_LENS_DISABLE_TOOL_INSTALL: "1",
			PI_LENS_DISABLE_LSP_INSTALL: "1",
		});
	});

	beforeEach(() => {
		resetDegradationLedger();
		restoreHome = pinFixtureHome("retouch-5675").restore;
		setProjectTrustState("trusted");
	});

	afterEach(async () => {
		await getLSPService().shutdown({ fast: true, reason: "test" });
		resetLSPService();
		resetProjectTrust();
		_setServersForFileForTests(undefined);
		restoreHome();
	});

	afterAll(() => {
		for (const pid of pids) {
			try {
				process.kill(pid, 0);
				process.kill(pid, "SIGKILL");
			} catch {
				/* already exited */
			}
		}
		restoreEnv();
		env.cleanup();
	});

	it("concludes both importers when one republished early and the other stayed silent", async () => {
		const r = await runShape({ early: "b.ts", revalidate: "1" });
		expect({
			b: r.verdict("src/b.ts"),
			c: r.verdict("src/c.ts"),
			bShows: r.shows("src/b.ts"),
			cShows: r.shows("src/c.ts"),
		}).toEqual({ b: "findings", c: "findings", bShows: true, cShows: true });
		expect(r.run.result?.formatted).not.toContain("inconclusive");
		// At most one re-touch per neighbour, never a loop: B's re-sent document
		// makes the server republish C inside C's own first wait, so C may need
		// none.
		expect(r.bChanges).toBe(1);
		expect(r.cChanges).toBeLessThanOrEqual(1);
	}, 90_000);

	it("concludes importers no server republished at all", async () => {
		const r = await runShape({ early: "", revalidate: "1" });
		expect({
			b: r.verdict("src/b.ts"),
			c: r.verdict("src/c.ts"),
		}).toEqual({ b: "findings", c: "findings" });
		expect(r.run.result?.formatted).not.toContain("inconclusive");
		// Each neighbour is re-asked at most once; whichever re-send the server
		// answers first republishes the other.
		expect(r.bChanges).toBeLessThanOrEqual(1);
		expect(r.cChanges).toBeLessThanOrEqual(1);
		expect(r.bChanges + r.cChanges).toBeGreaterThanOrEqual(1);
	}, 90_000);

	it("leaves the importers unconfirmed, never clean, when the re-ask is not answered", async () => {
		const r = await runShape({ early: "b.ts", revalidate: "0" });
		expect({
			b: r.verdict("src/b.ts"),
			c: r.verdict("src/c.ts"),
		}).toEqual({ b: "unconfirmed", c: "unconfirmed" });
		// One re-touch each, even though the first touch's wait expired.
		expect([r.bChanges, r.cChanges]).toEqual([1, 1]);
		expect(r.run.result?.formatted).toContain("no clean result was confirmed");
		const record = getDegradationSummary().find(
			(group) => group.kind === "cascade-pre-edit-answer",
		);
		expect(
			record?.latestReasons.map((entry) => entry.reason).join("\n"),
		).toContain("re-touched");
		// #5675 r2 F3: the record is keyed per server and path, so two silent
		// neighbours are two subjects, never one `:` subject with a count of two.
		const didNotConclude = getDegradationSummary()
			.filter((group) => group.kind === "cascade-pre-edit-answer")
			.flatMap((group) => group.latestReasons)
			.filter((entry) => entry.reason.includes("did not conclude"))
			.map((entry) => entry.subject)
			.sort();
		expect(didNotConclude).toEqual(
			[
				`${r.serverId}:${normalizeMapKey(path.join(r.proj, "src", "b.ts"))}`,
				`${r.serverId}:${normalizeMapKey(path.join(r.proj, "src", "c.ts"))}`,
			].sort(),
		);
	}, 90_000);

	// #5675 r2 F1: #4782's `resendRecheck` trait. A server not declared to
	// re-check unchanged bytes may publish nothing for them (clangd 22.1.0 does
	// not), and a re-send empties the client's answer with none coming, so the
	// importer's held finding is lost. Recurrence: the r1 head re-sent to every
	// push server (probe: didChange frames 1 -> 31 with 30 neighbours, the
	// importer's held finding 1 -> 0, latency 1617 -> 3151 ms).
	it("sends nothing to a server not declared to re-check unchanged bytes", async () => {
		const r = await runShape({
			early: "b.ts",
			revalidate: "0",
			rechecks: false,
		});
		expect([r.bChanges, r.cChanges]).toEqual([0, 0]);
		// The answer the server published before the run is still the one held.
		expect(r.heldFindingsOnB).toBe(1);
		expect({
			b: r.verdict("src/b.ts"),
			c: r.verdict("src/c.ts"),
		}).toEqual({ b: "unconfirmed", c: "unconfirmed" });
		// The #5040 outcome, unchanged: never clean, no cascade result to read.
		expect(r.run.skipReason).toBe("indeterminate");
		expect(r.run.result).toBeUndefined();
		// Still counted as the pre-edit answer it is, and never as a re-touch.
		const reasons = getDegradationSummary()
			.filter((group) => group.kind === "cascade-pre-edit-answer")
			.flatMap((group) => group.latestReasons)
			.map((entry) => entry.reason)
			.join("\n");
		expect(reasons).toContain("no publication for this dependent");
		expect(reasons).not.toContain("re-touched");
	}, 90_000);
	// #6708: clangd (`when-forced`) publishes a repaired dependent clean before
	// the check starts, and the cascade never asked it again, so every such
	// repair read indeterminate.
	it("sends one forced re-send to a when-forced server and reads it clean", async () => {
		const r = await runShape({
			early: "",
			revalidate: "1",
			trait: "when-forced",
			edit: EXPORTER + "// repaired\n",
		});
		expect({
			b: r.verdict("src/b.ts"),
			c: r.verdict("src/c.ts"),
		}).toEqual({ b: "clean", c: "clean" });
		expect(r.bChanges).toBeLessThanOrEqual(1);
		expect(r.cChanges).toBeLessThanOrEqual(1);
		expect(r.bChanges + r.cChanges).toBeGreaterThanOrEqual(1);
	}, 90_000);

	// #6708: jdtls 1.63.0 cancels its validation job on a later didChange and
	// forgets the files it had taken off its queue, so the cascade's burst of
	// re-sends left some importers without any publish (java row 4/10 red).
	it("asks the unanswered importer once more and reads both", async () => {
		// The fast clock runs the graph build past the settle window.
		vi.stubEnv("PI_LENS_CASCADE_SETTLE_WAIT_MS", "600000");
		onTestFinished(() => {
			vi.unstubAllEnvs();
		});
		const r = await runShape({
			early: "",
			revalidate: "1",
			drop: { once: "b.ts" },
		});
		expect({
			b: r.verdict("src/b.ts"),
			c: r.verdict("src/c.ts"),
		}).toEqual({ b: "findings", c: "findings" });
		// c answered its first re-send; b only the second.
		expect([r.bChanges, r.cChanges]).toEqual([2, 1]);
	}, 90_000);

	it("leaves an importer unanswered twice unconfirmed, never clean", async () => {
		// The fast clock runs the graph build past the settle window.
		vi.stubEnv("PI_LENS_CASCADE_SETTLE_WAIT_MS", "600000");
		onTestFinished(() => {
			vi.unstubAllEnvs();
		});
		const r = await runShape({
			early: "",
			revalidate: "1",
			drop: { never: "b.ts" },
		});
		expect({
			b: r.verdict("src/b.ts"),
			c: r.verdict("src/c.ts"),
		}).toEqual({ b: "unconfirmed", c: "findings" });
		expect([r.bChanges, r.cChanges]).toEqual([2, 1]);
	}, 90_000);
});

// #6709: the first configured server cannot start, or declines a document, and
// a later one serves it. The capability snapshot must name the serving server,
// and its silence must not clear an error it still holds (#6055).
describe("a live alternate behind the first configured server (#6709)", () => {
	let tmp: ReturnType<typeof setupTestEnvironment>;
	beforeEach(async () => {
		tmp = setupTestEnvironment("pi-lens-alternate-6709-");
		// The cases above leave their project config loaded.
		await initLSPConfig(tmp.tmpDir);
		setProjectTrustState("trusted");
		resetDegradationLedger();
	});
	afterEach(async () => {
		await getLSPService().shutdown({ fast: true, reason: "test" });
		resetLSPService();
		resetProjectTrust();
		_setServersForFileForTests(undefined);
		tmp.cleanup();
	});

	function server(id: string, spawns: boolean, declines = "") {
		return {
			id,
			name: id,
			extensions: [".ts"],
			idleEviction: "resident" as const,
			root: async () => tmp.tmpDir,
			...(declines && {
				servesDocument: (file: string) => !file.endsWith(declines),
			}),
			role: "language" as const,
			spawn: async () =>
				spawns
					? {
							process: await spawnFakeLspServer({
								cwd: tmp.tmpDir,
								env: {
									...process.env,
									FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
									FAKE_LSP_PUBLISH_ON_CHANGE: "changes",
								},
							}),
							source: "direct" as const,
						}
					: undefined,
		};
	}

	it("never reads the silent alternate's importer clean while its error stands", async () => {
		const servers = [server("typescript", false), server("marksman", true)];
		_setServersForFileForTests(() => servers);
		const a = path.join(tmp.tmpDir, "a.ts");
		const b = path.join(tmp.tmpDir, "b.ts");
		fs.writeFileSync(path.join(tmp.tmpDir, "package.json"), "{}\n");
		fs.writeFileSync(a, EXPORTER);
		fs.writeFileSync(b, IMPORTER("b") + "// ERROR\n");
		const service = getLSPService();
		const touch = (file: string, content: string) =>
			service.touchFile(file, content, {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: "primary",
			});
		await touch(a, EXPORTER);
		await touch(b, fs.readFileSync(b, "utf8"));
		const client = (await service.getClientForFile(b))?.client;
		await waitFor(
			() => client?.getDiagnostics(b).length ?? 0,
			(count) => count > 0,
		);

		fs.writeFileSync(a, EXPORTER_EDITED);
		await touch(a, EXPORTER_EDITED);
		const run = await computeCascadeForFile(a, tmp.tmpDir, {
			turnSeq: 1,
			writeSeq: 1,
			projectRoot: tmp.tmpDir,
		});
		expect(neighbourVerdict(run, tmp.tmpDir, "b.ts")).not.toBe("clean");
		expect(run.observedNeighborPaths).toBeUndefined();

		// The collecting path, where the silent-clean confirm lives.
		await touch(b, IMPORTER("b") + "// ERROR again\n");
		expect(
			getDegradationSummary()
				.find((group) => group.kind === "lsp-silence-refused")
				?.latestReasons.map((entry) => entry.subject),
		).toContain("marksman:unwithdrawn");
	}, 90_000);

	it("leaves a live server that declines the document out of its snapshot", async () => {
		const servers = [
			server("typescript", true, "b.ts"),
			server("marksman", true),
		];
		_setServersForFileForTests(() => servers);
		const a = path.join(tmp.tmpDir, "a.ts");
		const b = path.join(tmp.tmpDir, "b.ts");
		fs.writeFileSync(a, EXPORTER);
		fs.writeFileSync(b, IMPORTER("b"));
		const service = getLSPService();
		await service.getClientForFile(a);
		await service.getClientForFile(b);

		const snapshots = await service.getCapabilitySnapshots(b);
		expect(snapshots.map((snapshot) => snapshot.serverId)).toEqual([
			"marksman",
		]);
	}, 90_000);
});
