/**
 * Recurrence this guards: #6517. Under a PowerShell 7 parent, `Expand-Archive`
 * printed a non-terminating error, wrote nothing and exited 0, and the
 * installer read exit 0 as an unpacked archive.
 *
 * Through the production installer (`installTool`) on the GitHub zip route
 * (tflint) and the pinned archive route (powershell-editor-services), with the
 * platform set to win32. Doubled at true boundaries only: `node:https` and the
 * process spawn seam, which plays the extractor.
 */

import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { removeTempDirSync } from "../test-utils.js";

vi.unmock("../../../clients/installer/index.js");

const { httpsGetMock, extractor } = vi.hoisted(() => ({
	httpsGetMock: vi.fn(),
	extractor: {
		calls: [] as Array<{ command: string; args: string[] }>,
		status: 0,
		stderr: "",
		files: [] as string[],
		unavailable: false,
		folders: [] as string[],
		throws: false,
		readOnly: [] as string[],
		locked: [] as string[],
	},
}));

vi.mock("node:https", () => ({
	default: { get: httpsGetMock },
	get: httpsGetMock,
}));
vi.mock("../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../clients/safe-spawn.js")>()),
	safeSpawn: vi.fn(() => ({ stdout: "", stderr: "", status: 0 })),
	safeSpawnAsync: vi.fn(
		async (command: string, args: string[], options: { cwd?: string }) => {
			const at = args.indexOf("-C");
			if (at < 0) return { stdout: "1.0.0", stderr: "", status: 0 };
			extractor.calls.push({ command, args });
			if (extractor.throws) throw new Error("spawn seam threw");
			if (extractor.unavailable)
				return {
					stdout: "",
					stderr: "",
					status: null,
					error: new Error("spawn tar.exe ENOENT"),
					spawnFailure: { kind: "tool-not-found" },
				};
			const dest = path.resolve(options.cwd ?? "", args[at + 1] ?? "");
			for (const folder of extractor.folders)
				fs.mkdirSync(path.join(dest, folder), { recursive: true });
			for (const file of extractor.files) {
				const target = path.join(dest, file);
				fs.mkdirSync(path.dirname(target), { recursive: true });
				fs.writeFileSync(target, `new:${file}`);
			}
			for (const folder of extractor.readOnly) {
				const locked = path.join(dest, folder);
				fs.mkdirSync(locked, { recursive: true });
				fs.writeFileSync(path.join(locked, "member"), "x");
				fs.chmodSync(locked, 0o555);
				extractor.locked.push(locked);
			}
			return {
				stdout: "",
				stderr: extractor.stderr,
				status: extractor.status,
			};
		},
	),
}));

const BYTES = Buffer.from("FIXTURE-ZIP-6517\n");

httpsGetMock.mockImplementation(
	(url: string, _options: unknown, callback: (res: EventEmitter) => void) => {
		const request = new EventEmitter();
		queueMicrotask(() => {
			const res = new EventEmitter() as EventEmitter & {
				statusCode: number;
				headers: Record<string, string>;
				resume: () => void;
			};
			res.statusCode = 200;
			res.headers = {};
			res.resume = () => {};
			callback(res);
			queueMicrotask(() => {
				const body = String(url).startsWith("https://api.github.com/")
					? Buffer.from(
							JSON.stringify({
								tag_name: "v1.0.0",
								assets: [
									{
										name: "tflint_windows_amd64.zip",
										browser_download_url:
											"https://example.invalid/tflint_windows_amd64.zip",
									},
								],
							}),
						)
					: BYTES;
				res.emit("data", body);
				res.emit("end");
			});
		});
		return request;
	},
);

const roots: string[] = [];
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
	"PI_LENS_HOME",
	"PI_LENS_DISABLE_TOOL_INSTALL",
	"PI_LENS_TEST_PLATFORM",
	"SystemRoot",
];
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
let home = "";

beforeEach(() => {
	extractor.calls.length = 0;
	extractor.status = 0;
	extractor.stderr = "";
	extractor.files = [];
	extractor.unavailable = false;
	extractor.folders = [];
	extractor.throws = false;
	extractor.readOnly = [];
	for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
	delete process.env.PI_LENS_DISABLE_TOOL_INSTALL;
	process.env.PI_LENS_TEST_PLATFORM = "win32";
	process.env.SystemRoot = "Z:\\Windows";
	Object.defineProperty(process, "platform", {
		value: "win32",
		configurable: true,
	});
	// A space and a non-ASCII character in every path the unpack sees.
	home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-6517 é-"));
	roots.push(home);
	fs.mkdirSync(path.join(home, "bin"), { recursive: true });
	process.env.PI_LENS_HOME = home;
});

afterEach(() => {
	// A red run leaves them read-only, and nothing could delete the fixture.
	for (const locked of extractor.locked.splice(0))
		if (fs.existsSync(locked)) fs.chmodSync(locked, 0o755);
	if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

afterAll(() => {
	for (const root of roots) removeTempDirSync(root);
});

async function load() {
	vi.resetModules();
	const installer = await import("../../../clients/installer/index.js");
	const ledger = await import("../../../clients/degradation-ledger.js");
	const spec = installer.TOOLS.find(
		(tool) => tool.id === "powershell-editor-services",
	)?.archive;
	if (!spec?.sha256 || typeof spec.url !== "string")
		throw new Error("archive spec changed shape");
	spec.sha256[spec.url] = createHash("sha256").update(BYTES).digest("hex");
	const unpackRows = () =>
		ledger
			.getDegradationSummary()
			.filter((group) => group.kind === "managed-tool-install");
	return { installer, unpackRows };
}

const ROUTES = [
	{
		route: "GitHub zip",
		tool: "tflint",
		subject: "tflint:zip",
		member: "tflint.exe",
		installed: ["bin", "tflint.exe"],
		archive: ["bin", "_tmp_tflint_windows_amd64.zip"],
	},
	{
		route: "pinned archive",
		tool: "powershell-editor-services",
		subject: "powershell-editor-services:zip",
		archive: ["tools", "powershell-editor-services.download.zip"],
		member: "PowerShellEditorServices/Start-EditorServices.ps1",
		installed: [
			"tools",
			"powershell-editor-services",
			"PowerShellEditorServices",
			"Start-EditorServices.ps1",
		],
	},
];

function plantOldCopy(parts: string[]): string {
	const file = path.join(home, ...parts);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "old");
	return file;
}

describe.each(ROUTES)("$route on Windows (#6517)", (row) => {
	it("unpacks with System32 tar.exe", async () => {
		extractor.files = [row.member];
		const { installer } = await load();

		expect(await installer.installTool(row.tool)).toBe(true);
		expect(extractor.calls).toHaveLength(1);
		expect(extractor.calls[0]?.command).toBe("Z:\\Windows\\System32\\tar.exe");
		expect(extractor.calls[0]?.args[0]).toBe("-xf");
	});

	it("exit 0 with no file is one failed extraction with the program's text, and the old copy stays", async () => {
		extractor.stderr = 'Cannot find an overload for "ExtractToDirectory"';
		const old = plantOldCopy(row.installed);
		const { installer, unpackRows } = await load();

		expect(await installer.installTool(row.tool)).toBe(false);
		expect(await installer.installTool(row.tool)).toBe(false);

		expect(fs.readFileSync(old, "utf8")).toBe("old");
		const rows = unpackRows();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.count).toBe(1);
		expect(JSON.stringify(rows)).toContain(
			"archive extraction extractor-empty: Cannot find an overload",
		);
		expect(installer.getInstallFailureReason(row.tool)).toContain(
			"Cannot find an overload",
		);
	});

	it("a non-zero exit is a failed extraction with the program's text, and the old copy stays", async () => {
		extractor.status = 1;
		extractor.stderr = "tar.exe: Error opening archive";
		extractor.files = [row.member];
		const old = plantOldCopy(row.installed);
		const { installer, unpackRows } = await load();

		expect(await installer.installTool(row.tool)).toBe(false);
		expect(fs.readFileSync(old, "utf8")).toBe("old");
		expect(JSON.stringify(unpackRows())).toContain(
			"archive extraction extractor-exit: tar.exe: Error opening archive",
		);
	});
});

describe("a leftover unpack folder (#6517)", () => {
	it("does not count as the output of an extractor that wrote nothing", async () => {
		const stale = path.join(home, "bin", "_tmp_extract_tflint");
		fs.mkdirSync(stale, { recursive: true });
		fs.writeFileSync(path.join(stale, "tflint.exe"), "stale");
		const { installer } = await load();

		expect(await installer.installTool("tflint")).toBe(false);
		expect(fs.existsSync(path.join(home, "bin", "tflint.exe"))).toBe(false);
	});

	// An archive of folders only leaves no file either.
	it("an unpack that leaves only empty folders is a failed extraction", async () => {
		extractor.folders = ["a/b"];
		const { installer, unpackRows } = await load();

		expect(await installer.installTool("tflint")).toBe(false);
		expect(JSON.stringify(unpackRows())).toContain(
			"archive extraction extractor-empty: no error output",
		);
	});

	// Windows before 1803 has no System32 tar.exe: that reads as a missing
	// extractor, never as a bad archive.
	it("a missing extractor is reported as unavailable", async () => {
		extractor.unavailable = true;
		const { installer, unpackRows } = await load();

		expect(await installer.installTool("tflint")).toBe(false);
		expect(JSON.stringify(unpackRows())).toContain(
			"archive extraction extractor-unavailable: spawn tar.exe ENOENT",
		);
	});
});

describe.each(ROUTES)("$route: a failed unpack (#6509)", (row) => {
	// Recurrence: a throw left the downloaded archive and recorded nothing.
	it("that throws removes the archive and records one failure", async () => {
		extractor.throws = true;
		const { installer, unpackRows } = await load();

		expect(await installer.installTool(row.tool)).toBe(false);

		expect(fs.existsSync(path.join(home, ...row.archive))).toBe(false);
		expect(unpackRows()[0]?.count).toBe(1);
		expect(JSON.stringify(unpackRows())).toContain(
			"archive extraction extractor-error: spawn seam threw",
		);
	});

	// Recurrence: a multi-line extractor error reached the log and the record.
	it("puts the program's text on one line", async () => {
		extractor.status = 1;
		extractor.stderr = "tar.exe: first\r\n  second\u001b\nthird";
		const { installer } = await load();

		expect(await installer.installTool(row.tool)).toBe(false);

		expect(installer.getInstallFailureReason(row.tool)).toBe(
			"archive extraction extractor-exit: tar.exe: first second third",
		);
	});

	// Recurrence: a read-only folder in a bad release made the scratch folder
	// undeletable, so the next good release failed too.
	it.skipIf(process.platform === "win32")(
		"that leaves a read-only folder does not block the next release",
		async () => {
			extractor.status = 1;
			extractor.readOnly = ["locked"];
			const { installer } = await load();
			expect(await installer.installTool(row.tool)).toBe(false);

			extractor.status = 0;
			extractor.readOnly = [];
			extractor.files = [row.member];
			expect(await installer.installTool(row.tool)).toBe(true);
		},
	);
});
