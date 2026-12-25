// flake-shape: real-process-spawn — the server's clear of one file must arrive on the wire because another file was sent; a stub client cannot show which send it answered
/**
 * #6524: groovy-language-server compiles the whole project on every change and
 * publishes `[]` for each other file that had an error, fixed or not. A broken
 * file then read "confirmed clean" after a sibling was checked.
 *
 * The rule (`unsentClearVerdict`, clients/lsp/diagnostic-evidence.ts): for a
 * server that declares this, an empty version-less publish counts only as the
 * first publication after a send of that file. The file's next check sends it
 * again, so an error a dependency's fix removed does not stay.
 *
 * Only the server process is simulated: the production Groovy row, the real
 * `LSPService` and client run against `tests/fixtures/fake-lsp-server.mjs` in
 * its `FAKE_LSP_RECOMPILE_SIBLINGS` shape, recorded from the real server.
 */
import { REAL_CHILD_SPEED, startFastClock } from "../../support/fast-clock.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	afterAll,
	beforeAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import { _setServersForFileForTests } from "../../../clients/lsp/config.js";
import { LSPService } from "../../../clients/lsp/index.js";
import { GroovyServer } from "../../../clients/lsp/servers/jvm.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../clients/project-trust.js";
import { spawnFakeLspServer } from "../../support/fake-lsp-server.js";
import { removeTempDirSync } from "../test-utils.js";

const BROKEN = "class A { Foo f }\n";
const FIXED = "class A { }\n";
const ERROR_CODE = "P5131";

let stopClock = (): void => {};
beforeAll(() => {
	stopClock = startFastClock(REAL_CHILD_SPEED);
});
afterAll(() => stopClock());

describe("#6524 a clear for a file nobody sent is no clean answer", () => {
	let tmp: string;
	let trace: string;
	let service: LSPService | undefined;

	beforeEach(() => {
		resetDegradationLedger();
		// The row runs project code (a Gradle import): trusted project only.
		setProjectTrustState("trusted");
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6524-"));
		trace = path.join(tmp, "trace.log");
		fs.writeFileSync(trace, "");
		vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", "1000");
	});
	afterEach(async () => {
		await service?.shutdown();
		service = undefined;
		_setServersForFileForTests(undefined);
		resetProjectTrust();
		vi.unstubAllEnvs();
		removeTempDirSync(tmp);
	});

	const start = (row: Partial<typeof GroovyServer> = {}, compileMs = 0) => {
		const server = {
			...GroovyServer,
			...row,
			root: async () => tmp,
			spawn: async () => ({
				process: await spawnFakeLspServer({
					cwd: tmp,
					env: {
						...process.env,
						FAKE_LSP_TRACE_FILE: trace,
						FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
						FAKE_LSP_RECOMPILE_CLEARS_MS: String(compileMs),
						FAKE_LSP_RECOMPILE_SIBLINGS: "1",
					},
				}),
				source: "direct" as const,
			}),
		};
		_setServersForFileForTests((file: string) =>
			file.endsWith(".groovy") ? [server] : [],
		);
		service = new LSPService();
		return service;
	};

	const check = async (name: string, content: string) => {
		const file = path.join(tmp, name);
		fs.writeFileSync(file, content);
		const result = await service!.touchFile(file, content, {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			source: "dispatch",
		});
		return {
			codes: (result?.diags ?? []).map((d) => (d as { code?: unknown }).code),
			clean: result?.confirmation === "confirmed" && result.diags.length === 0,
		};
	};
	const ERROR = { codes: [ERROR_CODE], clean: false };
	const NO_ANSWER = { codes: [], clean: false };

	const held = () =>
		getDegradationSummary().find(
			(group) => group.kind === "lsp-unsent-clear-held",
		)?.count;

	const sends = (name: string) =>
		fs
			.readFileSync(trace, "utf8")
			.split("\n")
			.filter((line) => /didOpen|didChange /.test(line) && line.endsWith(name))
			.length;

	/** The watched-files changes the server received, as "<file> <type>". */
	const watched = () =>
		fs
			.readFileSync(trace, "utf8")
			.split("\n")
			.filter((line) => line.startsWith("watched "))
			.map((line) => line.slice(line.lastIndexOf("/") + 1));

	it("keeps the error of an unchanged file after a sibling is opened and edited", async () => {
		start();
		expect(await check("A.groovy", BROKEN)).toEqual(ERROR);
		await check("B.groovy", "class B { }\n");
		expect(await check("A.groovy", BROKEN)).toEqual(ERROR);
		await check("B.groovy", "class B { int n }\n");
		expect(await check("A.groovy", BROKEN)).toEqual(ERROR);
		expect(held()).toBe(2);
		// The second send settled what the clear left open: no send per check.
		const sent = sends("A.groovy");
		expect(await check("A.groovy", BROKEN)).toEqual(ERROR);
		expect(sends("A.groovy")).toBe(sent);
	}, 30_000);

	it("keeps the error when both files are checked at once", async () => {
		start();
		const [broken] = await Promise.all([
			check("A.groovy", BROKEN),
			check("B.groovy", "class B { }\n"),
		]);
		expect(broken).toEqual(ERROR);
	}, 30_000);

	it("drops an error a dependency's fix removed at the file's next check", async () => {
		const lsp = start();
		// Opened first: a NEW sibling makes the next check re-send A anyway.
		await check("Foo.groovy", "class B { }\n");
		expect(await check("A.groovy", BROKEN)).toEqual(ERROR);
		await check("Foo.groovy", "class Foo { }\n");
		expect(await check("A.groovy", BROKEN)).toEqual(NO_ANSWER);
		const listed = [...(await lsp.getAllDiagnostics()).values()];
		expect(listed.flatMap((entry) => entry.diags)).toEqual([]);
	}, 30_000);

	it("reads the clear that answers the file's own fix as clean", async () => {
		start();
		expect(await check("A.groovy", BROKEN)).toEqual(ERROR);
		expect(await check("A.groovy", FIXED)).toEqual({ codes: [], clean: true });
		expect(held()).toBeUndefined();
	}, 30_000);

	it("does not read a clear as clean while an older send went unanswered", async () => {
		// Recurrence: the server says nothing after a clean edit, so the count of
		// owed sends stays one too high and the clear looked like that answer.
		start();
		await check("B.groovy", "class B { }\n");
		expect(await check("A.groovy", FIXED)).toEqual(NO_ANSWER);
		expect(await check("A.groovy", BROKEN)).toEqual(ERROR);
		await check("B.groovy", "class B { int n }\n");
		expect(await check("A.groovy", BROKEN)).toEqual(ERROR);
	}, 30_000);

	it("keeps no error of old bytes when a fix is sent before the first answer", async () => {
		const lsp = start({}, 400);
		const file = path.join(tmp, "A.groovy");
		fs.writeFileSync(file, BROKEN);
		await lsp.touchFile(file, BROKEN, {
			diagnostics: "none",
			clientScope: "primary",
			source: "dispatch",
		});
		expect(await check("A.groovy", FIXED)).toEqual(NO_ANSWER);
	}, 30_000);

	it("takes the same clear as the answer from a server that declares nothing", async () => {
		// Recurrence: jdtls and gopls clear an unsent file only when it is fixed.
		start({ deviations: undefined });
		await check("Foo.groovy", "class B { }\n");
		expect(await check("A.groovy", BROKEN)).toEqual(ERROR);
		await check("Foo.groovy", "class Foo { }\n");
		expect(await check("A.groovy", BROKEN)).toEqual({ codes: [], clean: true });
	}, 30_000);

	it("does not tell the built-in row of its own open", async () => {
		start();
		expect(await check("A.groovy", BROKEN)).toEqual(ERROR);
		// A file created under a running server is still announced (#4320), and
		// the recompile that causes must not clear the new file's own error.
		expect(await check("C.groovy", BROKEN)).toEqual(ERROR);
		expect(await check("C.groovy", BROKEN)).toEqual(ERROR);
		expect(watched().filter((line) => line.startsWith("A."))).toEqual([]);
	}, 30_000);
});
