// flake-shape: real-process-spawn — which creation tsserver swallows, and what makes it forget the miss, exists only in the real server
// flake-shape: ungoverned-wait-for — the real server's publication has no client event a test can await; vi.waitFor ends on the stored diagnostic, under the serialized lane
/**
 * #5835: a module created in-session kept a false TS2307 on its importer for
 * the life of the classic TypeScript server.
 *
 * `typescript-language-server` ignores watched-files events here, so tsserver
 * hears of a new file only from its own directory watcher, which skips a file
 * that is already open. pi-lens opens a written module before that watcher
 * fires. The rows are the issue's test matrix over the real wrapper, real
 * tsserver, real service and real client, with the compiler and wrapper
 * installed in the fixture project as a user's would be.
 *
 * Opt-in like the other live TypeScript suites: it runs only with
 * `PI_LENS_INTEGRATION=1` and a classic compiler named by
 * `PI_LENS_CLASSIC_TSC` (a `tsc` whose package still ships
 * `lib/tsserver.js`; measured on TypeScript 5.9.3 only, and the repo's own
 * devDependency is TypeScript 7). Without either it skips and says why. CI
 * runs the fake-server twin, `created-module-project-refresh-5835.test.ts`.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	flushLatencyLog,
	getLatencyLogPath,
} from "../../../clients/latency-logger.js";
import { getLSPService, resetLSPService } from "../../../clients/lsp/index.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../clients/project-trust.js";
import {
	registerSessionRoot,
	resetSessionRootsForTests,
} from "../../../clients/lsp/session-roots.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { readNdjsonRows } from "../../support/ndjson-rows.js";
import { withEnv } from "../../support/with-env.js";
import { pinFixtureHome, removeTempDirSync } from "../test-utils.js";

/** The `typescript` package directory the named classic compiler belongs to. */
function classicPackage(): string | undefined {
	const tsc = process.env.PI_LENS_CLASSIC_TSC;
	if (!tsc || !fs.existsSync(tsc)) return undefined;
	const pkg = path.resolve(path.dirname(fs.realpathSync(tsc)), "..");
	return fs.existsSync(path.join(pkg, "lib", "tsserver.js")) ? pkg : undefined;
}

const LIVE = process.env.PI_LENS_INTEGRATION === "1";
const PACKAGE = LIVE ? classicPackage() : undefined;
const SKIP_REASON = !LIVE
	? "PI_LENS_INTEGRATION is not 1"
	: !PACKAGE
		? "PI_LENS_CLASSIC_TSC names no classic compiler (lib/tsserver.js)"
		: "";

const MODULE = "export function roster(): number {\n\treturn 1;\n}\n";
const importing = (name: string) =>
	`import { roster } from "./${name}.ts";\nexport const n: number = roster();\n`;
const COLLECT = {
	diagnostics: "document",
	collectDiagnostics: true,
} as const;

describe.skipIf(SKIP_REASON !== "")(
	`a module created in-session over a real classic TypeScript server (#5835)${SKIP_REASON ? ` [skipped: ${SKIP_REASON}]` : ""}`,
	() => {
		let tmp = "";
		let restoreEnv: () => void = () => {};
		let restoreHome: () => void = () => {};
		let proj = "";

		const file = (name: string) => path.join(proj, "scripts", `${name}.ts`);
		const write = (name: string, text: string) => {
			fs.writeFileSync(file(name), text);
			return file(name);
		};

		/** The 2307 count the service answers for `target`'s bytes on disk. */
		const missing = async (target: string): Promise<number> => {
			const result = await getLSPService().touchFile(
				target,
				fs.readFileSync(target, "utf8"),
				COLLECT,
			);
			// A server that never answered would read as clean: `touchFile` may
			// return undefined, and every field check below passes on undefined.
			expect(result).toBeDefined();
			expect(result?.skipReason).toBeUndefined();
			expect(result?.inconclusive).toBeFalsy();
			return (result?.diags ?? []).filter((d) => String(d.code) === "2307")
				.length;
		};

		/**
		 * The server's publication for `target` has reached the client. The
		 * service may answer from tsserver's sync command before it does.
		 */
		const published = (target: string) =>
			vi.waitFor(
				async () => {
					const spawned = await getLSPService().getClientForFile(target);
					expect(
						spawned?.client
							.getAllDiagnostics()
							.get(normalizeMapKey(target))
							?.diags.some((d) => String(d.code) === "2307"),
					).toBe(true);
				},
				{ timeout: 20_000 },
			);

		const refreshedFiles = async (): Promise<string[]> => {
			await flushLatencyLog();
			return readNdjsonRows<{
				phase?: string;
				filePath?: string;
				metadata?: { ok?: boolean; files?: string[] };
			}>(getLatencyLogPath())
				.rows.filter(
					(row) =>
						row.phase === "lsp_project_refresh" &&
						normalizeMapKey(row.filePath ?? "") === normalizeMapKey(proj) &&
						row.metadata?.ok === true,
				)
				.flatMap((row) => row.metadata?.files ?? []);
		};

		beforeAll(() => {
			tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-5835-live-"));
			const childTmp = path.join(tmp, "os-temp");
			fs.mkdirSync(childTmp);
			restoreEnv = withEnv({
				TMPDIR: childTmp,
				TEMP: childTmp,
				TMP: childTmp,
				PI_LENS_HOME: path.join(tmp, "pi-lens-home"),
				PILENS_DATA_DIR: path.join(tmp, "data"),
				PI_LENS_TEST_MODE: "0",
				PI_LENS_DISABLE_TOOL_INSTALL: "1",
				PI_LENS_DISABLE_LSP_INSTALL: "1",
			});
			setProjectTrustState("trusted");
		});

		beforeEach(() => {
			restoreHome = pinFixtureHome("5835-live").restore;
			proj = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-5835-project-"));
			const modules = path.join(proj, "node_modules");
			fs.mkdirSync(path.join(modules, ".bin"), { recursive: true });
			fs.mkdirSync(path.join(proj, "scripts"));
			fs.symlinkSync(PACKAGE ?? "", path.join(modules, "typescript"));
			fs.symlinkSync(
				createRequire(import.meta.url).resolve(
					"typescript-language-server/lib/cli.mjs",
				),
				path.join(modules, ".bin", "typescript-language-server"),
			);
			fs.writeFileSync(path.join(proj, "package.json"), '{"type":"module"}\n');
			fs.writeFileSync(
				path.join(proj, "tsconfig.json"),
				JSON.stringify({
					compilerOptions: {
						strict: true,
						noEmit: true,
						module: "esnext",
						target: "es2022",
						moduleResolution: "bundler",
						allowImportingTsExtensions: true,
						types: [],
					},
					include: ["scripts/**/*.ts"],
				}),
			);
			write("seed", "export const seed = 1;\n");
			// As session_start does: an unregistered project is an adopted root,
			// which may not run a project-local server.
			registerSessionRoot(proj);
		});

		afterEach(async () => {
			await getLSPService().shutdown({ fast: false, reason: "test" });
			resetLSPService();
			resetSessionRootsForTests();
			restoreHome();
		});

		afterAll(() => {
			resetProjectTrust();
			restoreEnv();
			removeTempDirSync(tmp);
		});

		it("module created and synced while the importer holds the miss: no 2307 on the next check", async () => {
			expect(await missing(file("seed"))).toBe(0);
			const importer = write("sync-roster.test", importing("sync-roster"));
			expect(await missing(importer)).toBe(1);
			// The miss is on the client before the module exists, so the wait
			// cannot race the server's republication after the creation.
			await published(importer);

			// pi's write path: the module is synced as soon as it is on disk.
			const created = write("sync-roster", MODULE);
			expect(await missing(created)).toBe(0);

			expect(await missing(importer)).toBe(0);
			expect(await refreshedFiles()).toEqual([normalizeMapKey(created)]);
		}, 120_000);

		it("module created behind pi-lens, importer re-checked: no 2307", async () => {
			expect(await missing(file("seed"))).toBe(0);
			const importer = write("sync-roster.test", importing("sync-roster"));
			expect(await missing(importer)).toBe(1);
			await published(importer);

			const created = write("sync-roster", MODULE);
			// What the diagnostics batch does before it answers for an importer.
			getLSPService().announceCreatedFiles([], [created]);

			expect(await missing(importer)).toBe(0);
			expect(await refreshedFiles()).toEqual([normalizeMapKey(created)]);
		}, 120_000);

		it("module created, importer created after: no 2307 and no project reload", async () => {
			expect(await missing(file("seed"))).toBe(0);
			expect(await missing(write("sync-roster", MODULE))).toBe(0);

			const importer = write("sync-roster.test", importing("sync-roster"));

			expect(await missing(importer)).toBe(0);
			expect(await refreshedFiles()).toEqual([]);
		}, 120_000);

		it("module absent on disk: 2307, and an unrelated creation reloads nothing", async () => {
			expect(await missing(file("seed"))).toBe(0);
			const importer = write("orphan.test", importing("never-exists"));
			expect(await missing(importer)).toBe(1);
			await published(importer);

			expect(await missing(write("unrelated", MODULE))).toBe(0);

			expect(await missing(importer)).toBe(1);
			expect(await refreshedFiles()).toEqual([]);
		}, 120_000);

		it("never-opened importer existing before module creation and sync: first answer has no 2307", async () => {
			const importer = write("sync-roster.test", importing("sync-roster"));
			expect(await missing(file("seed"))).toBe(0);

			const created = write("sync-roster", MODULE);
			expect(await missing(created)).toBe(0);

			expect(await missing(importer)).toBe(0);
			expect(await refreshedFiles()).toEqual([normalizeMapKey(created)]);
		}, 120_000);

		it("never-opened importer existing before module creation behind pi-lens: first answer has no 2307", async () => {
			const importer = write("sync-roster.test", importing("sync-roster"));
			expect(await missing(file("seed"))).toBe(0);

			const created = write("sync-roster", MODULE);
			getLSPService().announceCreatedFiles([], [created]);

			expect(await missing(importer)).toBe(0);
			expect(await refreshedFiles()).toEqual([normalizeMapKey(created)]);
		}, 120_000);

		it("never-opened importer edited after the module was created: first answer has no 2307 and no project reload", async () => {
			// Recurrence (#5898 review F1): measured on TypeScript 5.9.3, this importer
			// resolves the module on its first open without a reload, so the
			// first-open reload (6.7 to 13.8 s on a large project) is not owed.
			const importer = write("sync-roster.test", "export const n = 1;\n");
			expect(await missing(file("seed"))).toBe(0);
			expect(await missing(write("sync-roster", MODULE))).toBe(0);
			fs.writeFileSync(importer, importing("sync-roster"));

			expect(await missing(importer)).toBe(0);
			expect(await refreshedFiles()).toEqual([]);
		}, 120_000);
	},
);
