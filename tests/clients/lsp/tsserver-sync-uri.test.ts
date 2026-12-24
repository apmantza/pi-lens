import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
	attemptTsserverSyncDiagnostics,
	fetchTsserverProjectIdentity,
	probeTsserverProjectIdentity,
	TSSERVER_REQUEST_COMMAND,
	type TsserverFileRequestArgs,
} from "../../../clients/lsp/tsserver-sync.js";

describe("tsserver-sync file URI encoding (#5943)", () => {
	const winPath = "C:\\Users\\dev\\repo\\src\\app.ts";
	const expectedWinUri = "file:///C:/Users/dev/repo/src/app.ts";
	const posixPath = "/repo/src/app.ts";
	// #5943 CR1 (CodeRabbit PRRT_kwDORt8rec7Bnsi_): a POSIX-shaped path is NOT
	// windows-shaped, so `pathToUri` hands it to `pathToFileURL` with the host's
	// default semantics. On a win32 host that resolves the root-relative path
	// against the CURRENT DRIVE (`C:\work` + `/repo/src/app.ts` →
	// `C:\repo\src\app.ts` → `file:///C:/repo/src/app.ts`), so a hardcoded
	// POSIX literal would fail on Windows. Derive the expectation from Node's
	// own URL builder instead — the same seam the production branch reaches —
	// so the test pins "no mangling beyond the host's own answer" on both hosts.
	const expectedPosixUri = pathToFileURL(posixPath).href;

	it("attemptTsserverSyncDiagnostics sends a file:// URI for Windows-shaped and POSIX paths", async () => {
		const calls: Array<{
			file: string | undefined;
			cmd: string;
			args?: unknown[];
		}> = [];
		const svc = {
			getAdvertisedCommands: vi.fn(async () => [TSSERVER_REQUEST_COMMAND]),
			getHeldSend: () => ({ hash: "held", ordinal: 1 }),
			executeCommand: vi.fn(async (file, cmd, args) => {
				calls.push({ file, cmd, args });
				return { executed: true, result: { success: true, body: [] } };
			}),
		};

		const winResult = await attemptTsserverSyncDiagnostics(winPath, svc);
		expect(winResult).toEqual([]);
		expect(calls).toEqual([
			{
				file: winPath,
				cmd: TSSERVER_REQUEST_COMMAND,
				args: [
					"semanticDiagnosticsSync",
					{ file: expectedWinUri, includeLinePosition: true },
				],
			},
			{
				file: winPath,
				cmd: TSSERVER_REQUEST_COMMAND,
				args: [
					"syntacticDiagnosticsSync",
					{ file: expectedWinUri, includeLinePosition: true },
				],
			},
			{
				file: winPath,
				cmd: TSSERVER_REQUEST_COMMAND,
				args: [
					"suggestionDiagnosticsSync",
					{ file: expectedWinUri, includeLinePosition: true },
				],
			},
		]);

		calls.length = 0;
		const posixResult = await attemptTsserverSyncDiagnostics(posixPath, svc);
		expect(posixResult).toEqual([]);
		expect(
			calls.map((c) => (c.args?.[1] as { file?: string } | undefined)?.file),
		).toEqual([expectedPosixUri, expectedPosixUri, expectedPosixUri]);
	});

	it("fetchTsserverProjectIdentity sends a file:// URI for Windows-shaped paths", async () => {
		const executeReadOnlyCommandOnLiveClient = vi.fn(async () => ({
			executed: true,
			result: {
				success: true,
				body: { configFileName: "C:/Users/dev/repo/tsconfig.json" },
			},
		}));

		const identity = await fetchTsserverProjectIdentity(
			{ executeReadOnlyCommandOnLiveClient },
			winPath,
		);
		expect(identity?.projectKind).toBe("configured");
		expect(executeReadOnlyCommandOnLiveClient).toHaveBeenCalledWith(
			winPath,
			TSSERVER_REQUEST_COMMAND,
			["projectInfo", { file: expectedWinUri, needFileNameList: false }],
		);
	});

	it("probeTsserverProjectIdentity sends a file:// URI for Windows-shaped paths", async () => {
		const executeCommand = vi.fn(async () => ({
			executed: true,
			result: {
				success: true,
				body: { configFileName: "C:/Users/dev/repo/tsconfig.json" },
			},
		}));

		await probeTsserverProjectIdentity({
			serverId: "typescript",
			launchVariant: "classic",
			clientRoot: "C:\\Users\\dev\\repo",
			file: winPath,
			normalizedFile: "c:/users/dev/repo/src/app.ts",
			probedFiles: new Set(),
			commandChannel: { executeCommand },
		});
		expect(executeCommand).toHaveBeenCalledWith(TSSERVER_REQUEST_COMMAND, [
			"projectInfo",
			{ file: expectedWinUri, needFileNameList: false },
		]);
	});
});

/**
 * #5970: every Windows path shape reaches the three tsserverRequest builders
 * as a Windows file URI on Linux CI, and the `file` field refuses a raw path
 * at compile time (`TsserverFileRequestArgs`). Recurrence: #5943, where a raw
 * `C:\x\a.ts` in this field read as scheme `c` and only a Windows host saw it.
 */
describe("tsserverRequest file arguments for every Windows path shape (#5970)", () => {
	const shapes = [
		[
			"a UNC path",
			"\\\\server\\share\\repo\\app.ts",
			"file://server/share/repo/app.ts",
		],
		[
			"an 8.3 short name",
			"C:\\Users\\RUNNER~1\\repo\\app.ts",
			"file:///C:/Users/RUNNER%7E1/repo/app.ts",
		],
	] as const;

	it.each(shapes)(
		"sends %s as a Windows file URI through all three builders",
		async (_name, file, uri) => {
			const sent: unknown[] = [];
			const answer = async (...args: unknown[]) => {
				sent.push(args.at(-1));
				return { executed: true, result: { success: true, body: [] } };
			};
			await attemptTsserverSyncDiagnostics(file, {
				getAdvertisedCommands: async () => [TSSERVER_REQUEST_COMMAND],
				getHeldSend: () => ({ hash: "held", ordinal: 1 }),
				executeCommand: answer,
			});
			await fetchTsserverProjectIdentity(
				{ executeReadOnlyCommandOnLiveClient: answer },
				file,
			);
			await probeTsserverProjectIdentity({
				serverId: "typescript",
				launchVariant: "classic",
				clientRoot: "C:\\Users\\dev\\repo",
				file,
				normalizedFile: file,
				probedFiles: new Set(),
				commandChannel: { executeCommand: answer },
			});
			expect(
				sent.map((args) => (args as [string, { file: string }])[1].file),
			).toEqual([uri, uri, uri, uri, uri]);
		},
	);

	it("refuses a raw path in the file field at compile time", () => {
		const raw: TsserverFileRequestArgs = [
			"projectInfo",
			// @ts-expect-error a raw path is not a FileUri: only pathToUri builds one
			{ file: "C:\\Users\\dev\\repo\\app.ts" },
		];
		expect(raw[1].file).toBe("C:\\Users\\dev\\repo\\app.ts");
	});
});
