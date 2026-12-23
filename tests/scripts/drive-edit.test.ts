// Recurrence: #6469/#6472 (#6475 slice 3): a nightly cell kept its own copy of
// the edit and left out the disk write, then the save, so it measured something
// no edit does. These pin what the one driver adds around the production calls;
// `smoke-tools-self-test` runs it against a real server process.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const specifier = "../../scripts/lib/drive-edit.mjs";
const { createEditDriver, latencyRows } = (await import(specifier)) as {
	latencyRows: (latency: unknown) => {
		mark(): Promise<number>;
		since(mark: number, file: string): Promise<unknown[]>;
	};
	createEditDriver: (seams: unknown) => ((
		file: string,
		content: string,
		opts: Record<string, unknown>,
	) => Promise<{
		touched: unknown;
		options: Record<string, unknown> | undefined;
		timing: { primaryMs: number | null; auxArrivalMs?: Record<string, number> };
	}>) & {
		warmAuxiliaries: (...args: unknown[]) => Promise<{ value: unknown }>;
	};
};

const PROFILES = [
	{ serverId: "default-on", killSwitchFlag: "no-default-on" },
	{ serverId: "asked", optInFlag: "asked-flag" },
	{ serverId: "not-asked", optInFlag: "not-asked-flag" },
];
const FLAGS = ["no-default-on", "asked-flag", "not-asked-flag", "no-lsp"];

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		fs.rmSync(dir, { recursive: true, force: true });
});

function setup(
	opts: {
		runnerThrows?: boolean;
		ownMethod?: boolean;
		rows?: unknown;
		lsp?: Record<string, unknown>;
	} = {},
) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-drive-edit-"));
	dirs.push(dir);
	const file = path.join(dir, "a.ts");
	const calls: Array<{ source?: string; disk: string }> = [];
	const flags: Record<string, unknown> = {};
	const touch = async (
		f: string,
		_content: string,
		options: { source: string },
	) => {
		calls.push({ source: options.source, disk: fs.readFileSync(f, "utf8") });
		return { answered: options.source };
	};
	// `ownMethod: false` mirrors the real service, whose method is inherited.
	const lsp: { touchFile: typeof touch } = opts.ownMethod
		? { touchFile: touch }
		: Object.create({ touchFile: touch });
	Object.assign(lsp, opts.lsp);
	const driveEdit = createEditDriver({
		lsp,
		resyncLspFile: async (f: string, content: string) => {
			await lsp.touchFile(f, content, { source: "lsp_sync" });
		},
		createDispatchContext: (
			filePath: string,
			_cwd: string,
			pi: { getFlag: (flag: string) => unknown },
		) => ({ filePath, pi }),
		lspRunner: {
			run: async (ctx: {
				filePath: string;
				pi: { getFlag: (flag: string) => unknown };
			}) => {
				for (const flag of FLAGS) flags[flag] = ctx.pi.getFlag(flag);
				await lsp.touchFile(ctx.filePath, "", {
					source: "dispatch-lsp-runner",
				});
				if (opts.runnerThrows) throw new Error("runner failed");
				return { status: "succeeded" };
			},
		},
		FactStore: class {},
		profiles: PROFILES,
		rows: opts.rows ?? { mark: async () => 0, since: async () => [] },
	});
	return { driveEdit, file, dir, calls, flags, lsp, touch };
}

describe("the nightly edit driver (#6475)", () => {
	it("writes the file, then syncs, then runs the runner, and keeps the runner's answer", async () => {
		const { driveEdit, file, dir, calls } = setup();
		const driven = await driveEdit(file, "new text", { cwd: dir });
		expect(calls).toEqual([
			{ source: "lsp_sync", disk: "new text" },
			{ source: "dispatch-lsp-runner", disk: "new text" },
		]);
		expect(driven.touched).toEqual({ answered: "dispatch-lsp-runner" });
		expect(driven.options?.source).toBe("dispatch-lsp-runner");
	});

	it("renames only the runner's touch for the trace", async () => {
		const { driveEdit, file, dir, calls } = setup();
		await driveEdit(file, "x", { cwd: dir, traceSource: "traced:1" });
		expect(calls.map((call) => call.source)).toEqual(["lsp_sync", "traced:1"]);
	});

	// A cell's auxiliaries are what the operator's flags allow, never a list the
	// driver sends on its own.
	it.each([
		[false, [false, true, false, undefined]],
		[true, [true, false, false, undefined]],
	])("answers the flags with primaryOnly=%s", async (primaryOnly, expected) => {
		const { driveEdit, file, dir, flags } = setup();
		await driveEdit(file, "x", {
			cwd: dir,
			primaryOnly,
			auxiliaryServerIds: ["asked"],
		});
		expect(FLAGS.map((flag) => flags[flag])).toEqual(expected);
	});

	// A wrapper left on the service would capture the next cell's touch.
	it.each([true, false])(
		"restores touchFile after a runner that throws (own method: %s)",
		async (ownMethod) => {
			const { driveEdit, file, dir, lsp, touch } = setup({
				runnerThrows: true,
				ownMethod,
			});
			await expect(driveEdit(file, "x", { cwd: dir })).rejects.toThrow(
				"runner failed",
			);
			expect(lsp.touchFile).toBe(touch);
			expect(Object.hasOwn(lsp, "touchFile")).toBe(ownMethod);
		},
	);
});

// Recurrence: #6475, verify of #6493. A log that could not be read rejected the
// edit, so the phase grid and cascade lost their own checks to a timing number.
describe("a latency log that cannot be read (#6475)", () => {
	it.each(["mark", "since"])(
		"keeps the edit when %s throws, and says so once",
		async (failing) => {
			const said = vi.spyOn(console, "error").mockImplementation(() => {});
			const rows = {
				mark: async () => 0,
				since: async () => [],
				[failing]: async () => {
					throw new Error("EIO");
				},
			};
			const { driveEdit, file, dir } = setup({ rows });
			for (const text of ["a", "b"]) {
				const driven = await driveEdit(file, text, { cwd: dir });
				expect(driven.touched).toEqual({ answered: "dispatch-lsp-runner" });
				expect(driven.timing).toMatchObject({
					primaryMs: null,
					unreadable: "latency log read failed: EIO",
				});
			}
			const warm = await driveEdit.warmAuxiliaries(
				file,
				"warm",
				[],
				async () => "sent",
			);
			expect(warm.value).toBe("sent");
			expect(said).toHaveBeenCalledTimes(1);
			said.mockRestore();
		},
	);
});

// Recurrence: #6475, verify of #6493. Production's auxiliary wait starts after
// the primary decided, so an early answer read as the primary's time.
describe("an auxiliary's own answer time (#6475)", () => {
	// The acquiring call restarts a server that died, which hides the death from
	// the cells after this one.
	it.each([
		["is measured from the write, not from the primary's answer", 1_040, true],
		["is not a publication from before the write", 990, false],
	])("%s, and starts no server", async (_name, publishedAt, early) => {
		const acquire = vi.fn(async () => []);
		const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
		const touchRow = {
			phase: "lsp_touch_file",
			durationMs: 900,
			metadata: {
				source: "dispatch-lsp-runner",
				clientScope: "with-auxiliary",
				serverIds: ["asked"],
			},
		};
		const waitRow = {
			phase: "lsp_aux_wait_outcome",
			durationMs: 100,
			metadata: {
				waitShape: "aux_grace",
				outcomes: [{ serverId: "asked", elapsedMs: 0 }],
			},
		};
		const { driveEdit, file, dir } = setup({
			rows: { mark: async () => 0, since: async () => [touchRow, waitRow] },
			lsp: {
				getAuxiliaryClientsForFile: acquire,
				readCachedDiagnosticsForServers: async () =>
					new Map([["asked", { diags: [], publishedAt }]]),
			},
		});
		const driven = await driveEdit(file, "x", { cwd: dir });
		expect(driven.timing.primaryMs).toBeGreaterThanOrEqual(800);
		expect(driven.timing.auxArrivalMs).toEqual({
			asked: early ? 40 : driven.timing.primaryMs,
		});
		expect(acquire).not.toHaveBeenCalled();
		clock.mockRestore();
	});
});

// Recurrence: #6475. The latency log is shared and rotates: a row another
// process wrote, or a mark past a rotated file, would time the wrong edit.
describe("the rows an edit reads (#6475)", () => {
	it("takes this process's rows for the file, and reads a rotated log whole", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-rows-"));
		dirs.push(dir);
		const log = path.join(dir, "latency.log");
		const row = (pid: number, filePath: string) =>
			`${JSON.stringify({ pid, filePath })}\n`;
		const rows = latencyRows({
			flushLatencyLog: async () => {},
			getLatencyLogPath: () => log,
			normalizeLoggedPath: (file: string) => file,
		});
		fs.writeFileSync(log, row(process.pid, "old").repeat(5));
		const mark = await rows.mark();
		fs.writeFileSync(
			log,
			row(process.pid, "a") + row(process.pid + 1, "a") + row(process.pid, "b"),
		);
		expect(await rows.since(mark, "a")).toEqual([
			{ pid: process.pid, filePath: "a" },
		]);
	});
});
