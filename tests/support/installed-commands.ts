/**
 * Run every command an installed pi-lens lists in its `bin`, outside pi.
 * `npm-commands-6480.test.ts` calls it over a packed install; the per-environment
 * install job (#6481) is the next caller.
 */
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { scratchEnv } from "../../scripts/release-qa.mjs";

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);

/**
 * The environment a command runs in: a home inside `scratch`, and the suite's
 * temp dir rather than the host's shared one.
 */
export function commandEnv(scratch: string): NodeJS.ProcessEnv {
	const scannerTmp = path.join(scratch, "scanner-tmp");
	fs.mkdirSync(scannerTmp, { recursive: true });
	return {
		...process.env,
		...scratchEnv(scratch),
		PI_LENS_DISABLE_LSP_INSTALL: "1",
		TMPDIR: os.tmpdir(),
		TEMP: os.tmpdir(),
		TMP: os.tmpdir(),
		PI_LENS_TEST_SCANNER_TMPDIR: scannerTmp,
		PI_LENS_TEST_SCANNER_HARNESS: "1",
	};
}

type Json = Record<string, unknown>;

/** Run one shipped command to its end, outside pi, with a pinned home. */
function run(
	script: string,
	args: string[],
	env: NodeJS.ProcessEnv,
	cwd: string,
): string {
	return execFileSync(process.execPath, [script, ...args], {
		cwd,
		env,
		encoding: "utf8",
		input: "",
		timeout: 60_000,
		stdio: ["pipe", "pipe", "pipe"],
	});
}

/** `initialize`, `tools/list`, then each call, over one stdio server. */
async function askServer(
	script: string,
	env: NodeJS.ProcessEnv,
	cwd: string,
	calls: Json[] = [],
): Promise<Json[]> {
	const child = spawn(process.execPath, [script, "--cwd=" + cwd], {
		cwd,
		env,
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stderr = "";
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	const lines = readline.createInterface({ input: child.stdout });
	const replies = lines[Symbol.asyncIterator]();
	const requests: Json[] = [
		{
			method: "initialize",
			params: {
				protocolVersion: "2024-11-05",
				capabilities: {},
				clientInfo: { name: "npm-commands", version: "0" },
			},
		},
		{ method: "tools/list", params: {} },
		...calls.map((params) => ({ method: "tools/call", params })),
	];
	const results: Json[] = [];
	try {
		for (const [index, request] of requests.entries()) {
			const id = index + 1;
			child.stdin.write(
				`${JSON.stringify({ jsonrpc: "2.0", id, ...request })}\n`,
			);
			for (;;) {
				const next = await replies.next();
				if (next.done) throw new Error("server exited: " + stderr);
				const message = JSON.parse(next.value) as Json;
				if (message.id !== id) continue;
				results.push(message.result as Json);
				break;
			}
		}
	} finally {
		child.stdin.end();
		child.kill();
	}
	return results;
}

/**
 * One real use of each command, over a small project made in `scratch`. The
 * MCP server's tool list must equal the checkout server's, and a `fresh`
 * analysis is what makes it run `worker.js`. A `bin` entry with no use listed
 * here fails: a new command cannot ship unrun.
 */
export async function runInstalledCommands(
	packageDir: string,
	scratch: string,
): Promise<void> {
	const project = path.join(scratch, "project");
	fs.mkdirSync(project, { recursive: true });
	fs.writeFileSync(path.join(project, "package.json"), "{}\n");
	fs.writeFileSync(
		path.join(project, "a.js"),
		"export function a(x) {\n\tdebugger;\n\treturn x;\n}\n",
	);
	const env = commandEnv(scratch);
	const uses: Record<string, (script: string) => Promise<void> | void> = {
		"pi-lens": (script) => {
			expect(run(script, ["build-graph"], env, project)).toContain(
				"pi-lens build-graph: files=1",
			);
		},
		"pi-lens-analyze": (script) => {
			expect(run(script, ["--file=a.js"], env, project)).toContain(
				"pi-lens: a.js",
			);
		},
		"pi-lens-mcp": async (script) => {
			const [, checkout] = await askServer(
				path.join(repoRoot, "mcp", "server.js"),
				env,
				project,
			);
			const [initialized, listed, fresh] = await askServer(
				script,
				env,
				project,
				[
					{
						name: "pilens_analyze",
						arguments: { file: "a.js", cwd: project, mode: "fresh" },
					},
				],
			);
			expect(initialized?.serverInfo).toMatchObject({ name: "pi-lens-mcp" });
			// An install has no source to rebuild, so the server hides this one
			// there (mcp/server.ts, `resolveRebuildScript`).
			expect(listed?.tools).toEqual(
				((checkout?.tools ?? []) as Json[]).filter(
					(t) => t.name !== "pilens_rebuild",
				),
			);
			expect(JSON.stringify(fresh)).not.toContain("fresh analyze failed");
			expect(JSON.stringify(fresh)).toContain("a.js");
		},
	};
	const { bin } = JSON.parse(
		fs.readFileSync(path.join(packageDir, "package.json"), "utf8"),
	) as { bin: Record<string, string> };
	expect(Object.keys(bin).sort()).toEqual(Object.keys(uses).sort());
	for (const [name, file] of Object.entries(bin))
		await uses[name]?.(path.join(packageDir, file));
}
