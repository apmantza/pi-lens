// flake-shape: real-process-spawn — the driver's retained artifacts (matrix,
// JSONL, stdout, stderr, step summary) and its exception sanitization exist
// only across its CLI process boundary; no in-process call runs the driver.
/**
 * #6424: the conformance driver retains no server or exception text in any
 * artifact. The setup-failure run forces driver exception text (a fake
 * `dotnet` writes a sentinel to stderr), an unreadable previous matrix and a
 * failed step-summary write; the shutdown run drives a controlled fake server
 * whose shutdown error carries a sentinel through real wire capture.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mergeWindowsEnvironment } from "../../clients/safe-spawn.js";
import {
	carryNights,
	MATRIX_SCHEMA,
} from "../../scripts/lib/lsp-conformance.mjs";
import { requireBuiltDist } from "../support/require-built-dist.js";
import { spawnResult } from "../support/spawn-result.js";
import { scaledTestTimeout } from "../support/test-timeout-scale.js";

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);
const DRIVER = path.join(repoRoot, "scripts", "probe-lsp-conformance.mjs");
const SERVER = path.join(
	repoRoot,
	"tests",
	"fixtures",
	"lsp-conformance-error-server.mjs",
);
const tmpDirs: string[] = [];

beforeAll(() => {
	requireBuiltDist(repoRoot, "clients/lsp/index.js", "clients/lsp/client.js");
});

afterAll(() => {
	for (const dir of tmpDirs.splice(0))
		fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * #6475: the ocaml fixture's setup runs `dune build` and requires the merlin
 * config it leaves. These rows drive a scripted server, not OCaml.
 */
function writeFakeDune(bin: string): void {
	const script = path.join(bin, "fake-dune.cjs");
	fs.writeFileSync(
		script,
		`const fs = require("node:fs");
fs.mkdirSync("_build/default/.merlin-conf", { recursive: true });
fs.writeFileSync("_build/default/.merlin-conf/exe-main", "");
`,
	);
	if (process.platform === "win32") {
		fs.writeFileSync(
			path.join(bin, "dune.cmd"),
			`@echo off\r\n"${process.execPath}" "${script}" %*\r\n`,
		);
	} else {
		fs.writeFileSync(
			path.join(bin, "dune"),
			`#!/bin/sh\nexec "${process.execPath}" "${script}"\n`,
			{ mode: 0o755 },
		);
	}
}

function workspace(): {
	root: string;
	home: string;
	bin: string;
	tmp: string;
	out: string;
} {
	const root = fs.mkdtempSync(
		path.join(os.tmpdir(), "pi-lens-lsp-conf-error-"),
	);
	tmpDirs.push(root);
	const dirs = {
		root,
		home: path.join(root, "home"),
		bin: path.join(root, "bin"),
		tmp: path.join(root, "tmp"),
		out: path.join(root, "out"),
	};
	for (const dir of [dirs.home, dirs.bin, dirs.tmp, dirs.out])
		fs.mkdirSync(dir, { recursive: true });
	writeFakeDune(dirs.bin);
	return dirs;
}

function runDriver(
	dirs: ReturnType<typeof workspace>,
	args: string[],
	options: {
		sentinel?: string;
		summary?: string;
		emptySymbols?: boolean;
		preload?: string;
	} = {},
) {
	const env = mergeWindowsEnvironment(process.env, {
		PATH: [dirs.bin, process.env.PATH, "/usr/bin", "/bin"]
			.filter(Boolean)
			.join(path.delimiter),
		HOME: dirs.home,
		USERPROFILE: dirs.home,
		XDG_CONFIG_HOME: path.join(dirs.home, ".config"),
		XDG_CACHE_HOME: path.join(dirs.home, ".cache"),
		XDG_DATA_HOME: path.join(dirs.home, ".local", "share"),
		PI_LENS_HOME: dirs.home,
		PILENS_DATA_DIR: path.join(dirs.home, "data"),
		TMPDIR: dirs.tmp,
		TEMP: dirs.tmp,
		TMP: dirs.tmp,
		CONFORMANCE_TEST_SENTINEL: options.sentinel ?? "",
		CONFORMANCE_TEST_EMPTY_SYMBOLS: options.emptySymbols ? "1" : "",
		CONFORMANCE_TEST_TRACE: path.join(dirs.root, "probe-trace.jsonl"),
		GITHUB_STEP_SUMMARY: options.summary ?? "",
	});
	const preload = options.preload
		? ["--import", pathToFileURL(options.preload).href]
		: [];
	return spawnResult(process.execPath, [...preload, DRIVER, ...args], {
		cwd: repoRoot,
		env,
		timeout: 60_000,
	});
}

/** `carryNights` for a previous matrix captured the day before tonight's. */
function carryNextDay(
	servers: Parameters<typeof carryNights>[0],
	previous: Parameters<typeof carryNights>[1],
) {
	return carryNights(
		servers,
		previous && { date: "2026-12-20T07:00:00.000Z", ...previous },
		"2026-12-21T07:00:00.000Z",
	);
}

describe.concurrent(
	"lsp conformance driver artifact text (#6424)",
	{ timeout: 60_000 },
	() => {
		it("omits setup exception text, previous-read errors and summary-write errors", async () => {
			const dirs = workspace();
			const sentinel = "EXCEPTION_SENTINEL_SETUP_6424";
			if (process.platform === "win32") {
				fs.writeFileSync(
					path.join(dirs.bin, "dotnet.cmd"),
					`@echo off\r\necho ${sentinel} 1>&2\r\nexit /b 1\r\n`,
				);
			} else {
				fs.writeFileSync(
					path.join(dirs.bin, "dotnet"),
					`#!/bin/sh\necho "${sentinel}" >&2\nexit 1\n`,
					{ mode: 0o755 },
				);
			}
			const previousDir = path.join(dirs.root, "previous");
			fs.mkdirSync(previousDir, { recursive: true });
			fs.writeFileSync(
				path.join(previousDir, "lsp-conformance-matrix.json"),
				`{ "schema": 21, "bad": "${sentinel}" `,
			);
			const summaryDir = path.join(dirs.root, `summary-${sentinel}`);
			fs.mkdirSync(summaryDir, { recursive: true });
			const result = await runDriver(
				dirs,
				[
					"csharp",
					"--out-dir",
					dirs.out,
					"--previous",
					previousDir,
					"--budget-seconds",
					"20",
					"--per-server-seconds",
					"15",
					"--wait-ms",
					"500",
					"--drain-ms",
					"0",
				],
				{ summary: summaryDir },
			);
			expect(result.signal).toBeNull();
			const matrixText = fs.readFileSync(
				path.join(dirs.out, "lsp-conformance-matrix.json"),
				"utf8",
			);
			const matrix = JSON.parse(matrixText);
			expect(matrix.schema).toBe(24);
			expect(matrix.previous.status).toBe("unreadable");
			expect(matrix.servers.csharp.detail).toBe("setup failed");
			expect(result.stderr).toContain("setup failed");
			expect(result.stderr).toContain(
				"probe-lsp-conformance: step summary not written",
			);
			expect(result.stderr).not.toContain("dotnet restore");
			expect(result.stderr).not.toContain(sentinel);
			expect(result.stdout).not.toContain(sentinel);
			expect(matrixText).not.toContain(sentinel);
		});

		it(
			"drops a server error message from JSONL, matrix, stdout and stderr",
			{ timeout: scaledTestTimeout(15_000) },
			async () => {
				const dirs = workspace();
				const sentinel = "SERVER_TEXT_SENTINEL_6424";
				if (process.platform === "win32") {
					fs.writeFileSync(
						path.join(dirs.bin, "ocamllsp.cmd"),
						`@echo off\r\n"${process.execPath}" "${SERVER}" %*\r\n`,
					);
				} else {
					fs.writeFileSync(
						path.join(dirs.bin, "ocamllsp"),
						`#!/bin/sh\nexec "${process.execPath}" "${SERVER}"\n`,
						{ mode: 0o755 },
					);
				}
				const summary = path.join(dirs.root, "step-summary.md");
				const result = await runDriver(
					dirs,
					[
						"ocaml",
						"--out-dir",
						dirs.out,
						"--budget-seconds",
						"30",
						"--per-server-seconds",
						"25",
						"--wait-ms",
						"500",
						"--drain-ms",
						"0",
					],
					{ sentinel, summary },
				);
				expect(result.signal).toBeNull();
				const matrixText = fs.readFileSync(
					path.join(dirs.out, "lsp-conformance-matrix.json"),
					"utf8",
				);
				const matrix = JSON.parse(matrixText);
				expect(matrix.schema).toBe(24);
				expect(matrix.servers.ocaml.rows.RENAME_RESULT).toMatchObject({
					cell: "n/a",
					raw: { reason: "prepareRename returned null" },
				});
				const jsonlText = fs.readFileSync(
					path.join(dirs.out, "ocaml.jsonl"),
					"utf8",
				);
				const rows = jsonlText
					.split("\n")
					.filter(Boolean)
					.map((line) => JSON.parse(line));
				const errorRow = rows.find(
					(row) => row.kind === "response" && row.errorCode === -32603,
				);
				expect(errorRow).toMatchObject({
					errorCode: -32603,
					errorMessageLength: `server refused shutdown ${sentinel}`.length,
					reason: "unrecognized",
				});
				const traceRows = fs
					.readFileSync(path.join(dirs.root, "probe-trace.jsonl"), "utf8")
					.trim()
					.split("\n")
					.filter(Boolean)
					.map((line) => JSON.parse(line));
				expect(traceRows.length).toBeGreaterThan(0);
				for (const row of traceRows)
					expect(row).toEqual({
						method: "textDocument/definition",
						position: { line: 0, character: 1 },
					});
				expect("errorMessage" in (errorRow ?? {})).toBe(false);
				const summaryText = fs.readFileSync(summary, "utf8");
				for (const text of [
					jsonlText,
					matrixText,
					summaryText,
					result.stdout,
					result.stderr,
				]) {
					expect(text, "retained artifact leaks server text").not.toContain(
						sentinel,
					);
				}
			},
		);

		it(
			"records an empty documentSymbol reply as a fallback probe position",
			{ timeout: scaledTestTimeout(15_000) },
			async () => {
				const dirs = workspace();
				if (process.platform === "win32") {
					fs.writeFileSync(
						path.join(dirs.bin, "ocamllsp.cmd"),
						`@echo off\r\n"${process.execPath}" "${SERVER}" %*\r\n`,
					);
				} else {
					fs.writeFileSync(
						path.join(dirs.bin, "ocamllsp"),
						`#!/bin/sh\nexec "${process.execPath}" "${SERVER}"\n`,
						{ mode: 0o755 },
					);
				}
				const result = await runDriver(
					dirs,
					[
						"ocaml",
						"--out-dir",
						dirs.out,
						"--budget-seconds",
						"30",
						"--per-server-seconds",
						"25",
						"--wait-ms",
						"500",
						"--drain-ms",
						"0",
					],
					{ emptySymbols: true },
				);
				expect(result.signal).toBeNull();
				const matrix = JSON.parse(
					fs.readFileSync(
						path.join(dirs.out, "lsp-conformance-matrix.json"),
						"utf8",
					),
				);
				expect(matrix.servers.ocaml.rows.RENAME_RESULT).toMatchObject({
					cell: "inconclusive",
					raw: {
						reason: "prepareRename returned null at a fallback probe position",
					},
				});
			},
		);

		it("keeps a crash in the resend window inconclusive and never reproduces it", async () => {
			const dirs = workspace();
			const server = path.join(
				repoRoot,
				"tests",
				"fixtures",
				"lsp-conformance-resend-crash-server.mjs",
			);
			if (process.platform === "win32") {
				fs.writeFileSync(
					path.join(dirs.bin, "ocamllsp.cmd"),
					`@echo off\r\n"${process.execPath}" "${server}" %*\r\n`,
				);
			} else {
				fs.writeFileSync(
					path.join(dirs.bin, "ocamllsp"),
					`#!/bin/sh\nexec "${process.execPath}" "${server}"\n`,
					{ mode: 0o755 },
				);
			}
			const result = await runDriver(dirs, [
				"ocaml",
				"--out-dir",
				dirs.out,
				"--budget-seconds",
				"60",
				"--per-server-seconds",
				"45",
				"--wait-ms",
				"500",
				"--drain-ms",
				"500",
			]);
			expect(result.signal).toBeNull();
			const matrix = JSON.parse(
				fs.readFileSync(
					path.join(dirs.out, "lsp-conformance-matrix.json"),
					"utf8",
				),
			);
			const crashed = matrix.servers.ocaml;
			expect(crashed.status).toBe("crash");
			expect(crashed.detail).toBe("probe rejected");
			const row = crashed.rows.RESEND_IDENTICAL_ANSWERED;
			expect(row).toMatchObject({
				cell: "inconclusive",
				nights: 1,
				reproduced: null,
			});
			expect(crashed.rows.INITIALIZE_RAW.cell).toBe("yes");
			const flag = matrix.flags.find(
				(entry: { flag: string }) => entry.flag === "resendRecheck",
			);
			expect(flag.rules.RESEND_IDENTICAL_ANSWERED).toMatchObject({
				conforms: [],
				contradicts: [],
				policyUnmet: [],
				notExercised: ["ocaml"],
			});
			// A second crash night neither adds to nor resets the earlier count.
			const second = structuredClone(crashed);
			carryNextDay({ ocaml: second }, matrix);
			expect(second.rows.RESEND_IDENTICAL_ANSWERED).toMatchObject({
				cell: "inconclusive",
				nights: 1,
				reproduced: null,
			});
		});

		it("keeps a crash on the resend step's own pull inconclusive and adds no night", async () => {
			const dirs = workspace();
			const server = path.join(
				repoRoot,
				"tests",
				"fixtures",
				"lsp-conformance-pull-resend-crash-server.mjs",
			);
			if (process.platform === "win32") {
				fs.writeFileSync(
					path.join(dirs.bin, "ocamllsp.cmd"),
					`@echo off\r\n"${process.execPath}" "${server}" %*\r\n`,
				);
			} else {
				fs.writeFileSync(
					path.join(dirs.bin, "ocamllsp"),
					`#!/bin/sh\nexec "${process.execPath}" "${server}"\n`,
					{ mode: 0o755 },
				);
			}
			const result = await runDriver(dirs, [
				"ocaml",
				"--out-dir",
				dirs.out,
				"--budget-seconds",
				"60",
				"--per-server-seconds",
				"45",
				"--wait-ms",
				"500",
				"--drain-ms",
				"500",
			]);
			expect(result.signal).toBeNull();
			const matrix = JSON.parse(
				fs.readFileSync(
					path.join(dirs.out, "lsp-conformance-matrix.json"),
					"utf8",
				),
			);
			const crashed = matrix.servers.ocaml;
			expect(crashed.status).toBe("crash");
			expect(crashed.detail).toBe("probe rejected");
			const row = crashed.rows.RESEND_IDENTICAL_ANSWERED;
			expect(row).toMatchObject({
				cell: "inconclusive",
				nights: 1,
				reproduced: null,
			});
			expect(crashed.rows.INITIALIZE_RAW.cell).toBe("yes");
			const flag = matrix.flags.find(
				(entry: { flag: string }) => entry.flag === "resendRecheck",
			);
			expect(flag.rules.RESEND_IDENTICAL_ANSWERED).toMatchObject({
				conforms: [],
				contradicts: [],
				policyUnmet: [],
				notExercised: ["ocaml"],
			});
			const second = structuredClone(crashed);
			carryNextDay({ ocaml: second }, matrix);
			expect(second.rows.RESEND_IDENTICAL_ANSWERED).toMatchObject({
				cell: "inconclusive",
				nights: 1,
				reproduced: null,
			});
		});

		it.skipIf(process.platform === "win32")(
			"stamps the launched package version and keeps the count on a crash night",
			async () => {
				const dirs = workspace();
				const pkg = path.join(dirs.root, "node_modules", "fake-pull-ls");
				fs.mkdirSync(pkg, { recursive: true });
				fs.writeFileSync(
					path.join(pkg, "package.json"),
					JSON.stringify({ name: "fake-pull-ls", version: "9.9.9" }),
				);
				const script = path.join(pkg, "server.mjs");
				fs.writeFileSync(
					script,
					`#!/usr/bin/env node\n${fs.readFileSync(
						path.join(
							repoRoot,
							"tests",
							"fixtures",
							"lsp-conformance-pull-resend-crash-server.mjs",
						),
						"utf8",
					)}`,
					{ mode: 0o755 },
				);
				fs.symlinkSync(script, path.join(dirs.bin, "ocamllsp"));
				const previousDir = path.join(dirs.root, "previous");
				fs.mkdirSync(previousDir, { recursive: true });
				fs.writeFileSync(
					path.join(previousDir, "lsp-conformance-matrix.json"),
					JSON.stringify({
						schema: MATRIX_SCHEMA,
						date: new Date().toISOString(),
						servers: {
							ocaml: {
								status: "measured",
								serverInfo: { name: "pull-resend-crash" },
								serverVersion: {
									source: "package",
									package: "fake-pull-ls",
									version: "9.9.9",
								},
								rows: {
									RESEND_IDENTICAL_ANSWERED: {
										probe: "resend-identical",
										cell: "yes",
										nights: 2,
									},
								},
							},
						},
					}),
				);
				const result = await runDriver(dirs, [
					"ocaml",
					"--out-dir",
					dirs.out,
					"--previous",
					previousDir,
					"--budget-seconds",
					"60",
					"--per-server-seconds",
					"45",
					"--wait-ms",
					"500",
					"--drain-ms",
					"500",
				]);
				expect(result.signal).toBeNull();
				const matrix = JSON.parse(
					fs.readFileSync(
						path.join(dirs.out, "lsp-conformance-matrix.json"),
						"utf8",
					),
				);
				const crashed = matrix.servers.ocaml;
				expect(crashed.status).toBe("crash");
				expect(crashed.serverVersion).toEqual({
					source: "package",
					package: "fake-pull-ls",
					version: "9.9.9",
				});
				expect(crashed.rows.RESEND_IDENTICAL_ANSWERED).toMatchObject({
					cell: "inconclusive",
					reproduced: null,
					nights: 2,
				});
			},
		);

		// Recurrence (#6247): the driver must stamp what it launched; a lost
		// client seam or spread leaves every unversioned server "unversioned".
		it.skipIf(process.platform === "win32")(
			"records the launched package version for a server that reports none",
			async () => {
				const dirs = workspace();
				const pkg = path.join(dirs.root, "node_modules", "fake-ocaml-ls");
				fs.mkdirSync(pkg, { recursive: true });
				fs.writeFileSync(
					path.join(pkg, "package.json"),
					JSON.stringify({ name: "fake-ocaml-ls", version: "9.9.9" }),
				);
				const script = path.join(pkg, "server.mjs");
				fs.writeFileSync(
					script,
					`#!/usr/bin/env node\n${fs
						.readFileSync(SERVER, "utf8")
						.replace('version: "1.0.0"', "")}`,
					{ mode: 0o755 },
				);
				fs.symlinkSync(script, path.join(dirs.bin, "ocamllsp"));
				const result = await runDriver(dirs, [
					"ocaml",
					"--out-dir",
					dirs.out,
					"--budget-seconds",
					"30",
					"--per-server-seconds",
					"25",
					"--wait-ms",
					"500",
					"--drain-ms",
					"0",
				]);
				expect(result.signal).toBeNull();
				const matrix = JSON.parse(
					fs.readFileSync(
						path.join(dirs.out, "lsp-conformance-matrix.json"),
						"utf8",
					),
				);
				expect(matrix.servers.ocaml.serverVersion).toEqual({
					source: "package",
					package: "fake-ocaml-ls",
					version: "9.9.9",
				});
			},
		);

		// Recurrence (#6247): the driver counted runs, so two runs on one day
		// advanced `nights`, and a run after a missing day kept the old count.
		it(
			"counts capture days, not driver runs",
			async ({ expect }) => {
				const dirs = workspace();
				const server = path.join(
					repoRoot,
					"tests",
					"fixtures",
					"lsp-conformance-pull-resend-crash-server.mjs",
				);
				if (process.platform === "win32") {
					fs.writeFileSync(
						path.join(dirs.bin, "ocamllsp.cmd"),
						`@echo off\r\n"${process.execPath}" "${server}" %*\r\n`,
					);
				} else {
					fs.writeFileSync(
						path.join(dirs.bin, "ocamllsp"),
						`#!/bin/sh\nexec "${process.execPath}" "${server}"\n`,
						{ mode: 0o755 },
					);
				}
				const run = async (out: string, previous?: string) => {
					const result = await runDriver(dirs, [
						"ocaml",
						"--out-dir",
						path.join(dirs.root, out),
						...(previous ? ["--previous", path.join(dirs.root, previous)] : []),
						"--budget-seconds",
						"60",
						"--per-server-seconds",
						"45",
						"--wait-ms",
						"500",
						"--drain-ms",
						"500",
					]);
					expect(result.signal).toBeNull();
					const file = path.join(dirs.root, out, "lsp-conformance-matrix.json");
					const matrix = JSON.parse(fs.readFileSync(file, "utf8"));
					return {
						file,
						matrix,
						row: matrix.servers.ocaml.rows.INITIALIZE_RAW,
					};
				};
				const day = (date: string) => Math.floor(Date.parse(date) / 86_400_000);

				const first = await run("first");
				const second = await run("second", "first");
				expect(second.row.reproduced).toBe(true);
				// 1 on one day; 2 only if UTC midnight fell between the two runs.
				expect
					.soft(second.row.nights)
					.toBe(1 + day(second.matrix.date) - day(first.matrix.date));

				second.matrix.date = new Date(
					Date.now() - 3 * 86_400_000,
				).toISOString();
				second.row.nights = 3;
				fs.writeFileSync(second.file, JSON.stringify(second.matrix));
				expect((await run("third", "second")).row).toMatchObject({
					reproduced: true,
					nights: 1,
				});
			},
			scaledTestTimeout(120_000),
		);

		// Recurrence (#6463 review): each checkpoint was dated at its write, so a
		// run crossing UTC midnight counted an earlier row for a second day.
		it("dates every checkpoint with the day the run started", async ({
			expect,
		}) => {
			const dirs = workspace();
			const server = path.join(
				repoRoot,
				"tests",
				"fixtures",
				"lsp-conformance-pull-resend-crash-server.mjs",
			);
			// The child's calendar turns over when the server is launched.
			const launched = path.join(dirs.root, "launched");
			if (process.platform === "win32") {
				fs.writeFileSync(
					path.join(dirs.bin, "ocamllsp.cmd"),
					`@echo off\r\ntype nul > "${launched}"\r\n"${process.execPath}" "${server}" %*\r\n`,
				);
			} else {
				fs.writeFileSync(
					path.join(dirs.bin, "ocamllsp"),
					`#!/bin/sh\n: > "${launched}"\nexec "${process.execPath}" "${server}"\n`,
					{ mode: 0o755 },
				);
			}
			const clock = path.join(dirs.root, "clock.mjs");
			fs.writeFileSync(
				clock,
				[
					'import { existsSync } from "node:fs";',
					"const Real = Date;",
					"globalThis.Date = class extends Real {",
					"  constructor(...args) {",
					"    if (args.length > 0) super(...args);",
					`    else super(existsSync(${JSON.stringify(launched)}) ?"2026-03-02T00:00:01.000Z" : "2026-03-01T23:59:59.000Z");`,
					"  }",
					"};",
				].join("\n"),
			);
			const previousDir = path.join(dirs.root, "previous");
			fs.mkdirSync(previousDir);
			fs.writeFileSync(
				path.join(previousDir, "lsp-conformance-matrix.json"),
				JSON.stringify({
					schema: MATRIX_SCHEMA,
					date: "2026-03-01T06:00:00.000Z",
					servers: {
						ocaml: {
							status: "measured",
							serverInfo: { name: "pull-resend-crash" },
							rows: {
								INITIALIZE_RAW: {
									probe: "initialize-raw",
									cell: "yes",
									nights: 2,
								},
							},
						},
					},
				}),
			);
			const result = await runDriver(
				dirs,
				[
					"ocaml",
					"--out-dir",
					dirs.out,
					"--previous",
					previousDir,
					"--budget-seconds",
					"60",
					"--per-server-seconds",
					"45",
					"--wait-ms",
					"500",
					"--drain-ms",
					"500",
				],
				{ preload: clock },
			);
			expect(result.signal).toBeNull();
			expect(fs.existsSync(launched)).toBe(true);
			const matrix = JSON.parse(
				fs.readFileSync(
					path.join(dirs.out, "lsp-conformance-matrix.json"),
					"utf8",
				),
			);
			expect.soft(matrix.date).toBe("2026-03-01T23:59:59.000Z");
			expect(matrix.servers.ocaml.rows.INITIALIZE_RAW).toMatchObject({
				reproduced: true,
				nights: 2,
			});
		});

		it("records the probe-rejected fixed literal with no exception text", async () => {
			const dirs = workspace();
			const dieServer = path.join(dirs.root, "die-after-initialize.mjs");
			fs.writeFileSync(
				dieServer,
				[
					"const send = (m) => {",
					"  const j = JSON.stringify(m);",
					'  process.stdout.write("Content-Length: " + Buffer.byteLength(j, "utf8") + "\\r\\n\\r\\n" + j);',
					"};",
					"let buf = Buffer.alloc(0);",
					'process.stdin.on("data", (chunk) => {',
					"  buf = Buffer.concat([buf, chunk]);",
					"  for (;;) {",
					'    const end = buf.indexOf("\\r\\n\\r\\n");',
					"    if (end === -1) return;",
					'    const header = buf.subarray(0, end).toString("utf8");',
					"    const length = Number(/Content-Length:\\s*(\\d+)/i.exec(header)?.[1] ?? 0);",
					"    const start = end + 4;",
					"    if (buf.length < start + length) return;",
					'    const msg = JSON.parse(buf.subarray(start, start + length).toString("utf8"));',
					"    buf = buf.subarray(start + length);",
					'    if (msg.method === "initialize") {',
					'      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { textDocumentSync: 1 }, serverInfo: { name: "die-after-init", version: "1.0.0" } } });',
					"      setTimeout(() => process.exit(0), 50);",
					"      return;",
					"    }",
					"  }",
					"});",
				].join("\n"),
			);
			if (process.platform === "win32") {
				fs.writeFileSync(
					path.join(dirs.bin, "ocamllsp.cmd"),
					`@echo off\r\n"${process.execPath}" "${dieServer}" %*\r\n`,
				);
			} else {
				fs.writeFileSync(
					path.join(dirs.bin, "ocamllsp"),
					`#!/bin/sh\nexec "${process.execPath}" "${dieServer}"\n`,
					{ mode: 0o755 },
				);
			}
			const result = await runDriver(dirs, [
				"ocaml",
				"--out-dir",
				dirs.out,
				"--budget-seconds",
				"30",
				"--per-server-seconds",
				"25",
				"--wait-ms",
				"500",
				"--drain-ms",
				"0",
			]);
			expect(result.signal).toBeNull();
			const matrixText = fs.readFileSync(
				path.join(dirs.out, "lsp-conformance-matrix.json"),
				"utf8",
			);
			const matrix = JSON.parse(matrixText);
			expect(matrix.schema).toBe(24);
			expect(matrix.servers.ocaml.status).toBe("crash");
			expect(matrix.servers.ocaml.detail).toBe("probe rejected");
			// The initialize reply arrived before the exit, so its cell stays; the
			// rules whose evidence would come after the exit stay inconclusive.
			expect(matrix.servers.ocaml.rows.INITIALIZE_RAW.cell).toBe("yes");
			expect(matrix.servers.ocaml.rows.REPUBLISH_ON_CHANGE.cell).toBe(
				"inconclusive",
			);
			for (const text of [matrixText, result.stdout, result.stderr]) {
				expect(text, "retained artifact leaks exception text").not.toContain(
					"Connection is disposed",
				);
				expect(text, "retained artifact leaks exception text").not.toContain(
					"error:",
				);
			}
		});
	},
);
