/**
 * Recurrence this guards: CI job 164545730601 (2027-01-01, actionlint 1.7.12,
 * Windows). A scanner held the freshly unpacked file for a moment, the one
 * `rename` answered EBUSY and the install was lost; the stage folder's removal
 * then threw too and became the reported reason.
 *
 * Through the production installer (`installTool`). Doubled at true host
 * boundaries only: `node:https`, the process spawn seam (the extractor),
 * `fs.rename`/`fs.rm` (the held file) and the global timer behind the waits.
 */
// flake-shape: in-process-mock — `logSessionStart` writes nothing in test mode,
// and the log line naming the file and the tries is under test.

import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import fsp from "node:fs/promises";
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

const { httpsGetMock, waits, logged, extractor } = vi.hoisted(() => ({
	httpsGetMock: vi.fn(),
	waits: [] as number[],
	logged: [] as string[],
	extractor: { files: [] as string[] },
}));

vi.mock("node:https", () => ({
	default: { get: httpsGetMock },
	get: httpsGetMock,
}));
vi.mock("../../../clients/sessionstart-logger.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../clients/sessionstart-logger.js")
	>()),
	logSessionStart: vi.fn((line: string) => {
		logged.push(line);
	}),
}));
vi.mock("../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../clients/safe-spawn.js")>()),
	safeSpawn: vi.fn(() => ({ stdout: "", stderr: "", status: 0 })),
	safeSpawnAsync: vi.fn(
		async (_command: string, args: string[], options: { cwd?: string }) => {
			const at = args.indexOf("-C");
			if (at >= 0) {
				const dest = path.resolve(options.cwd ?? "", args[at + 1] ?? "");
				for (const file of extractor.files) {
					const target = path.join(dest, file);
					fs.mkdirSync(path.dirname(target), { recursive: true });
					fs.writeFileSync(target, `new:${file}`);
				}
			}
			return { stdout: "1.0.0", stderr: "", status: 0 };
		},
	),
}));

const BYTES = Buffer.from("FIXTURE-HELD-4835\n");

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
									"tflint_windows_amd64.zip",
									"opengrep_linux_x86",
									"opengrep_linux_aarch64",
									"opengrep_osx_x86",
									"opengrep_osx_arm64",
									"shellcheck-v0.11.0.linux.x86_64.tar.xz",
								].map((name) => ({
									name,
									browser_download_url: `https://example.invalid/${name}`,
								})),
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

const ENV_KEYS = [
	"PI_LENS_HOME",
	"PI_LENS_DISABLE_TOOL_INSTALL",
	"PI_LENS_TEST_PLATFORM",
	"SystemRoot",
];
const savedEnv: Record<string, string | undefined> = {};
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
const roots: string[] = [];
let home = "";

function asPlatform(platform: "win32" | "linux"): void {
	process.env.PI_LENS_TEST_PLATFORM = platform;
	Object.defineProperty(process, "platform", {
		value: platform,
		configurable: true,
	});
}

/** The owner's waits, run at once so no case sleeps. */
const HOLD_WAITS = new Set([100, 200, 400, 800, 1600]);

beforeEach(() => {
	const realSetTimeout = globalThis.setTimeout;
	vi.spyOn(globalThis, "setTimeout").mockImplementation(((
		fn: () => void,
		ms?: number,
	) => {
		if (!HOLD_WAITS.has(ms ?? 0)) return realSetTimeout(fn, ms);
		waits.push(ms as number);
		return realSetTimeout(fn, 0);
	}) as typeof setTimeout);
	waits.length = 0;
	logged.length = 0;
	extractor.files = [];
	for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
	delete process.env.PI_LENS_DISABLE_TOOL_INSTALL;
	process.env.SystemRoot = "Z:\\Windows";
	home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-4835-held-"));
	roots.push(home);
	fs.mkdirSync(path.join(home, "bin"), { recursive: true });
	process.env.PI_LENS_HOME = home;
});

afterEach(() => {
	vi.restoreAllMocks();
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
	return { installer, ledger };
}

function errno(code: string, call: string): NodeJS.ErrnoException {
	return Object.assign(new Error(`${code}: held, ${call}`), { code });
}

/** The first `times` renames that `match` fail with `code`. */
function hold(
	match: (from: string, to: string) => boolean,
	code: string,
	times = Number.POSITIVE_INFINITY,
) {
	const real = fsp.rename;
	const seen = { count: 0 };
	vi.spyOn(fsp, "rename").mockImplementation(async (from, to) => {
		if (match(String(from), String(to)) && seen.count < times) {
			seen.count++;
			throw errno(code, "rename");
		}
		return real(from, to);
	});
	return seen;
}

const intoBin = (name: string) => (_from: string, to: string) =>
	to === path.join(home, "bin", name);

function installTflint() {
	asPlatform("win32");
	extractor.files = ["tflint.exe"];
}

describe("a new tool file that Windows still holds (refs #4835)", () => {
	it.each(["EBUSY", "EPERM", "EACCES"])(
		"installs once the %s hold ends, after short growing waits",
		async (code) => {
			installTflint();
			hold(intoBin("tflint.exe"), code, 3);
			const { installer } = await load();

			expect(await installer.installTool("tflint")).toBe(true);

			expect(
				fs.readFileSync(path.join(home, "bin", "tflint.exe"), "utf8"),
			).toBe("new:tflint.exe");
			expect(waits).toEqual([100, 200, 400]);
			expect(logged.join("\n")).toMatch(/rename .*tflint\.exe.* after 4 tries/);
		},
	);

	it("moves the freshly unpacked binary again when a scanner holds it", async () => {
		installTflint();
		const seen = hold(
			(from, to) =>
				from.includes("_tmp_extract_tflint") && to.includes(".stage-tflint-"),
			"EBUSY",
			2,
		);
		const { installer } = await load();

		expect(await installer.installTool("tflint")).toBe(true);

		expect(seen.count).toBe(2);
		expect(fs.readFileSync(path.join(home, "bin", "tflint.exe"), "utf8")).toBe(
			"new:tflint.exe",
		);
	});

	it("past the limit fails with the rename's error, names the file and the tries, and may be tried again", async () => {
		installTflint();
		const seen = hold(intoBin("tflint.exe"), "EBUSY");
		const { installer, ledger } = await load();

		expect(await installer.installTool("tflint")).toBe(false);

		expect(seen.count).toBe(6);
		expect(waits).toEqual([100, 200, 400, 800, 1600]);
		const text = logged.join("\n");
		expect(text).toMatch(/tflint\.exe.*still EBUSY after 6 tries/);
		expect(text).toContain("install failed: EBUSY: held, rename");
		expect(
			JSON.stringify(
				ledger
					.getDegradationSummary()
					.filter((group) => group.kind === "managed-tool-install"),
			),
		).toContain("tflint.exe:held");

		// No "cannot be installed" memory: the next call downloads and installs.
		vi.mocked(fsp.rename).mockRestore();
		expect(await installer.installTool("tflint")).toBe(true);
	});

	it("does not wait for an error that is not a hold", async () => {
		installTflint();
		const seen = hold(intoBin("tflint.exe"), "ENOSPC");
		const { installer } = await load();

		expect(await installer.installTool("tflint")).toBe(false);

		expect(seen.count).toBe(1);
		expect(waits).toEqual([]);
	});

	it("on Linux EACCES is the answer at once", async () => {
		asPlatform("linux");
		const seen = hold(intoBin("opengrep"), "EACCES");
		const { installer } = await load();

		expect(await installer.installTool("opengrep")).toBe(false);

		expect(seen.count).toBe(1);
		expect(waits).toEqual([]);
		expect(logged.join("\n")).toContain("install failed: EACCES: held, rename");
	});

	it("a clean-up that fails too does not replace the install's error", async () => {
		installTflint();
		hold(intoBin("tflint.exe"), "EBUSY");
		const realRm = fsp.rm;
		const removal = vi
			.spyOn(fsp, "rm")
			.mockImplementation(async (target, options) => {
				if (String(target).includes(".stage-")) throw errno("EBUSY", "unlink");
				return realRm(target, options);
			});
		const { installer } = await load();

		expect(await installer.installTool("tflint")).toBe(false);

		const text = logged.join("\n");
		expect(text).toContain("install failed: EBUSY: held, rename");
		expect(text).not.toContain("auto-install tflint: exception");
		expect(text).toMatch(
			/could not remove .*\.stage-tflint-.*EBUSY: held, unlink/,
		);
		// Windows holds a file being deleted too; Node's own retries wait it out.
		expect(removal).toHaveBeenCalledWith(
			expect.stringContaining(".stage-"),
			expect.objectContaining({ maxRetries: 5, retryDelay: 200 }),
		);
	});

	it("a held unpacked folder still replaces the installed tree", async () => {
		asPlatform("win32");
		extractor.files = ["PowerShellEditorServices/Start-EditorServices.ps1"];
		const tree = path.join(home, "tools", "powershell-editor-services");
		fs.mkdirSync(tree, { recursive: true });
		fs.writeFileSync(path.join(tree, "old"), "old");
		const seen = hold(
			(from, to) => from.endsWith(".refresh-tmp") && to === tree,
			"EPERM",
			2,
		);
		const { installer } = await load();
		const spec = installer.TOOLS.find(
			(tool) => tool.id === "powershell-editor-services",
		)?.archive;
		if (!spec?.sha256 || typeof spec.url !== "string")
			throw new Error("archive spec changed shape");
		spec.sha256[spec.url] = createHash("sha256").update(BYTES).digest("hex");

		expect(await installer.installTool("powershell-editor-services")).toBe(
			true,
		);

		expect(seen.count).toBe(2);
		expect(fs.existsSync(path.join(tree, "old"))).toBe(false);
		expect(fs.existsSync(`${tree}.rollback`)).toBe(false);
	});

	it("a failed swap puts the installed tree back through a hold on the way back", async () => {
		asPlatform("win32");
		const tree = path.join(home, "tree");
		fs.mkdirSync(tree, { recursive: true });
		fs.writeFileSync(path.join(tree, "old"), "old");
		const back = hold((from) => from === `${tree}.rollback`, "EBUSY", 1);
		const { installer } = await load();

		await expect(
			installer.swapExtractedDir("x", path.join(home, "absent"), tree),
		).rejects.toMatchObject({ code: "ENOENT" });

		expect(back.count).toBe(1);
		expect(fs.readFileSync(path.join(tree, "old"), "utf8")).toBe("old");
	});
});

describe("a leftover unpack folder from an earlier run (refs #4835)", () => {
	it("a leftover older binary in the unpack folder is not installed", async () => {
		asPlatform("linux");
		// The fresh archive holds no binary, so only the leftover could be found.
		extractor.files = ["README.md"];
		const leftover = path.join(
			home,
			"bin",
			"_tmp_extract_shellcheck",
			"shellcheck-v0.10.0",
			"shellcheck",
		);
		fs.mkdirSync(path.dirname(leftover), { recursive: true });
		fs.writeFileSync(leftover, "old");
		const { installer } = await load();

		expect(await installer.installTool("shellcheck")).toBe(false);

		expect(fs.existsSync(path.join(home, "bin", "shellcheck"))).toBe(false);
		expect(logged.join("\n")).toMatch(/shellcheck.*not found in tar/);
	});
});
