/**
 * #6794: on a standalone pi with no `node`, an npm tool cannot be found,
 * verified or installed, so the runner never reaches its Node child. Recurrence
 * these rows prevent: that skip read "not installed" (or "rejected its probe")
 * and named neither Node nor what to do. The runners, the resolver and the
 * installer's registry are real; the host binary is a stub.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import markdownlintRunner from "../../../../clients/dispatch/runners/markdownlint.js";
import {
	resolveToolCommandWithInstallFallback,
	toolAbsentSkip,
} from "../../../../clients/dispatch/runners/utils/runner-helpers.js";
import {
	resetUserNotifier,
	wireUserNotifier,
} from "../../../../clients/user-notify.js";
import { resetDegradationLedger } from "../../../../clients/degradation-ledger.js";
import { getGlobalPiLensDir } from "../../../../clients/file-utils.js";
import { NO_NODE_MESSAGE } from "../../../../clients/node-runtime.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../../clients/project-trust.js";
import { makeRunnerCtx } from "../../../support/runner-ctx.js";
import { setupTestEnvironment } from "../../test-utils.js";

const realExecPath = process.execPath;
let env: ReturnType<typeof setupTestEnvironment>;
const notices: string[] = [];
let planted: string[] = [];

function writeExecutable(file: string, body: string): string {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, body, { mode: 0o755 });
	return file;
}

/** What an npm install leaves: a script that asks `env` for `node`. */
function installShim(root: string, command: string): void {
	planted.push(
		writeExecutable(
			path.join(root, "node_modules", ".bin", command),
			"#!/usr/bin/env node\nconsole.log('1.0.0');\n",
		),
	);
}

async function runMarkdownlint(): Promise<string | undefined> {
	const file = path.join(env.tmpDir, "doc.md");
	fs.writeFileSync(file, "# Title\n\n\n\nbody\n");
	const ctx = makeRunnerCtx(file, env.tmpDir, { kind: "markdown" });
	return (await markdownlintRunner.run(ctx as never)).skipReason;
}

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-skip-no-node-");
	const host = writeExecutable(
		path.join(env.tmpDir, "host", "pi"),
		"#!/bin/sh\nexit 0\n",
	);
	vi.stubEnv("PATH", path.dirname(host));
	// The real host installs; with no npm on PATH the install fails by itself.
	vi.stubEnv("PI_LENS_DISABLE_TOOL_INSTALL", "0");
	setProjectTrustState("trusted");
	resetDegradationLedger();
	notices.length = 0;
	planted = [];
	wireUserNotifier(() => (message) => {
		notices.push(message);
	});
	Object.defineProperty(process.versions, "bun", {
		value: "1.4.4",
		configurable: true,
	});
	process.execPath = host;
});

afterEach(() => {
	Reflect.deleteProperty(process.versions, "bun");
	process.execPath = realExecPath;
	resetProjectTrust();
	for (const file of planted) fs.rmSync(file, { force: true });
	resetUserNotifier();
	vi.unstubAllEnvs();
	env.cleanup();
});

describe.skipIf(process.platform === "win32")(
	"an npm tool on a standalone pi with no node",
	() => {
		it.each([
			["never installed", () => {}],
			["in the project", () => installShim(env.tmpDir, "markdownlint-cli2")],
			[
				"installed earlier by pi-lens",
				() =>
					installShim(
						path.join(getGlobalPiLensDir(), "tools"),
						"markdownlint-cli2",
					),
			],
		])("skips as runtime-missing when %s", async (_state, install) => {
			install();

			expect(await runMarkdownlint()).toBe("runtime-missing");
			expect(notices).toEqual(["pi-lens: " + NO_NODE_MESSAGE + "."]);
		});

		/** A tool found on PATH, outside the project and pi-lens's own tools. */
		function installOnPath(command: string, body: string): void {
			const bin = path.join(env.tmpDir, "global");
			planted.push(writeExecutable(path.join(bin, command), body));
			vi.stubEnv(
				"PATH",
				[bin, path.join(env.tmpDir, "host")].join(path.delimiter),
			);
		}

		it("skips as runtime-missing when the PATH shim cannot find node", async () => {
			installOnPath("markdownlint-cli2", "#!/usr/bin/env node\n");

			expect(await runMarkdownlint()).toBe("runtime-missing");
			expect(notices).toEqual(["pi-lens: " + NO_NODE_MESSAGE + "."]);
		});

		it("keeps a native binary that rejected its probe as probe-rejected", async () => {
			installOnPath("markdownlint-cli2", "#!/bin/sh\nexit 2\n");

			expect(await runMarkdownlint()).toBe("probe-rejected");
			expect(notices).toEqual([]);
		});

		it("keeps a probe that exited 127 as probe-rejected when PATH has node", async () => {
			installOnPath("markdownlint-cli2", "#!/bin/sh\nexit 127\n");
			vi.stubEnv(
				"PATH",
				[process.env.PATH, path.dirname(realExecPath)].join(path.delimiter),
			);

			expect(await runMarkdownlint()).toBe("probe-rejected");
			expect(notices).toEqual([]);
		});

		// #6798: the exception for 127 once covered every tool, so a present but
		// broken Java read as a missing runtime, which a commit may pass over.
		it("keeps a java that exited 127 as probe-rejected without node", async () => {
			installOnPath("java", "#!/bin/sh\nexit 127\n");

			expect(
				await resolveToolCommandWithInstallFallback(env.tmpDir, "java"),
			).toBeFalsy();
			expect(
				toolAbsentSkip(env.tmpDir, { id: "java", runtime: true }).skipReason,
			).toBe("probe-rejected");
			expect(notices).toEqual([]);
		});

		it("keeps an absent npm tool as not installed when PATH has node", () => {
			vi.stubEnv("PATH", path.dirname(realExecPath));
			expect(toolAbsentSkip(env.tmpDir, { id: "stylelint" }).skipReason).toBe(
				"not-installed",
			);
		});

		it("leaves a tool that npm does not install as not installed", () => {
			expect(toolAbsentSkip(env.tmpDir, { id: "shfmt" }).skipReason).toBe(
				"not-installed",
			);
			expect(notices).toEqual([]);
		});
	},
);
