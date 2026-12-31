/**
 * #6794: inside the standalone build of pi, `process.execPath` is pi, which
 * given a script path starts pi and hangs. Recurrence these rows prevent: a
 * pi-lens script started with the host binary. The host binary here is a stub
 * that ignores its arguments and answers nothing.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { readOnlyChildInvocation } from "../../clients/dispatch/runners/utils/read-only-check.js";
import { getToolEnvironment } from "../../clients/installer/index.js";
import { launchViaNode } from "../../clients/lsp/launch.js";
import { analyzeFileFresh } from "../../clients/mcp/review.js";
import {
	hostNodeDir,
	NO_NODE_MESSAGE,
	nodeProgram,
} from "../../clients/node-runtime.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import {
	resetUserNotifier,
	wireUserNotifier,
} from "../../clients/user-notify.js";
import { setupTestEnvironment } from "./test-utils.js";

const realExecPath = process.execPath;
const realNodeDir = path.dirname(realExecPath);
let env: ReturnType<typeof setupTestEnvironment>;
let hostBinary: string;
const notices: string[] = [];

function writeExecutable(file: string): string {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	return file;
}

/** What a Bun-compiled pi says of itself. */
function becomeStandalonePi(): void {
	Object.defineProperty(process.versions, "bun", {
		value: "1.4.4",
		configurable: true,
	});
	process.execPath = hostBinary;
}

function cssPackage(): string {
	const pkg = path.join(env.tmpDir, "node_modules", "stylelint");
	fs.mkdirSync(pkg, { recursive: true });
	fs.writeFileSync(
		path.join(pkg, "package.json"),
		JSON.stringify({ name: "stylelint", exports: "./index.mjs" }),
	);
	fs.writeFileSync(path.join(pkg, "index.mjs"), "export {};\n");
	return writeExecutable(
		path.join(env.tmpDir, "node_modules", ".bin", "stylelint"),
	);
}

const readOnly = () =>
	readOnlyChildInvocation({
		tool: "stylelint",
		command: cssPackage(),
		cwd: env.tmpDir,
		args: ["a.css"],
	});

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-node-runtime-");
	hostBinary = writeExecutable(path.join(env.tmpDir, "host", "pi"));
	vi.stubEnv("PATH", realNodeDir);
	resetDegradationLedger();
	notices.length = 0;
	wireUserNotifier(() => (message) => {
		notices.push(message);
	});
});

afterEach(() => {
	Reflect.deleteProperty(process.versions, "bun");
	process.execPath = realExecPath;
	resetProjectTrust();
	resetUserNotifier();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	env.cleanup();
});

describe.skipIf(process.platform === "win32")("on a standalone pi", () => {
	beforeEach(becomeStandalonePi);

	it("the read-only check child runs on the node from PATH", async () => {
		const result = await readOnly();
		expect(result).toMatchObject({
			kind: "spawn",
			command: path.join(realNodeDir, "node"),
		});
	});

	it("a language server launched through Node runs its script", async () => {
		const script = path.join(env.tmpDir, "server.mjs");
		// It stays up until its input ends, as a server does: an exit inside the
		// launcher's 50 ms startup window reads as a failed start (#6798).
		fs.writeFileSync(
			script,
			"process.stdout.write('server-ran');\nprocess.stdin.resume();\n",
		);
		const server = await launchViaNode(script, [], { cwd: env.tmpDir });
		let out = "";
		server.stdout.on("data", (chunk) => {
			out += chunk;
		});
		const closed = new Promise((resolve) =>
			server.process.once("close", resolve),
		);
		server.stdin.end();
		await closed;
		expect(out).toBe("server-ran");
	});

	it("the fresh MCP analysis runs its worker", async () => {
		const worker = path.join(env.tmpDir, "worker.mjs");
		fs.writeFileSync(worker, "process.stdout.write('{\"ok\":true}')\n");
		const outcome = await analyzeFileFresh(worker, "a.ts", env.tmpDir);
		expect(outcome).toEqual({ result: { ok: true } });
	});

	it("leaves pi's folder off a child's PATH", async () => {
		expect(hostNodeDir()).toBeUndefined();
		const tools = await getToolEnvironment();
		expect(tools.PATH?.split(path.delimiter)).not.toContain(
			path.dirname(hostBinary),
		);
	});

	it("refuses a node planted in a project pi has not trusted", () => {
		const bin = path.join(env.tmpDir, "node_modules", ".bin");
		writeExecutable(path.join(bin, "node"));
		vi.spyOn(process, "cwd").mockReturnValue(env.tmpDir);
		vi.stubEnv("PATH", [bin, realNodeDir].join(path.delimiter));
		setProjectTrustState("untrusted");

		expect(nodeProgram(env.tmpDir)).toBe(path.join(realNodeDir, "node"));
	});

	describe("with no node anywhere", () => {
		beforeEach(() => vi.stubEnv("PATH", path.join(env.tmpDir, "host")));

		it("starts nothing and tells the user once", async () => {
			expect(await readOnly()).toEqual({
				kind: "not-checked",
				noNode: true,
				reason: NO_NODE_MESSAGE,
			});
			await expect(launchViaNode("server.js")).rejects.toThrow(NO_NODE_MESSAGE);
			expect(await analyzeFileFresh("w.js", "a.ts", env.tmpDir)).toEqual({
				error: NO_NODE_MESSAGE,
			});
			expect(notices).toEqual(["pi-lens: " + NO_NODE_MESSAGE + "."]);
			expect(
				getDegradationSummary().filter((group) =>
					group.kind.startsWith("node-"),
				),
			).toMatchObject([{ kind: "node-runtime-missing" }]);
		});

		it("finds a node installed later in the same session", () => {
			expect(nodeProgram(env.tmpDir)).toBeUndefined();
			vi.stubEnv("PATH", realNodeDir);
			expect(nodeProgram(env.tmpDir)).toBe(path.join(realNodeDir, "node"));
		});
	});
});

describe("on a Node host", () => {
	it("is this process, with no PATH lookup", () => {
		vi.stubEnv("PATH", "");
		expect(nodeProgram(env.tmpDir)).toBe(realExecPath);
		expect(hostNodeDir()).toBe(realNodeDir);
	});

	it.each(["bun", "deno", "electron"])("is not one that says %s", (name) => {
		Object.defineProperty(process.versions, name, {
			value: "1.0.0",
			configurable: true,
		});
		try {
			expect(hostNodeDir()).toBeUndefined();
		} finally {
			Reflect.deleteProperty(process.versions, name);
		}
	});

	it("is not a single-executable application, or a runtime with another name", () => {
		const sea = vi
			.spyOn(process, "getBuiltinModule")
			.mockReturnValue({ isSea: () => true } as never);
		expect(hostNodeDir()).toBeUndefined();
		sea.mockRestore();
		vi.spyOn(process, "release", "get").mockReturnValue({ name: "other" });
		expect(hostNodeDir()).toBeUndefined();
	});

	it("records a missing node by name", () => {
		becomeStandalonePi();
		vi.stubEnv("PATH", "");
		expect(nodeProgram(env.tmpDir)).toBeUndefined();
		expect(getDegradationSummary().map((group) => group.kind)).toContain(
			"node-runtime-missing",
		);
	});
});
