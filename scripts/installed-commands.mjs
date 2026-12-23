#!/usr/bin/env node
/**
 * Run every command an installed pi-lens lists in its `bin`, outside pi.
 * Recurrence it covers (#6480): `pi-lens` and `pi-lens-mcp` crashed at launch
 * from every npm install through 4.7.0, because they import packages only pi
 * supplies, and every checkout of ours has them as dev dependencies. Callers:
 * `tests/real-harness/npm-commands-6480.test.ts` and `install-cell.mjs`, which
 * `post-publish-check.mjs` calls too (#6481).
 *
 * Usage (the tool list of this checkout's MCP server, after `npm run build`):
 *   node scripts/installed-commands.mjs --list-tools <out.json> <mcp/server.js>
 */
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { isMainModule } from "./lib/is-main-module.mjs";

const COMMAND_TIMEOUT_MS = 60_000;

/** Run one shipped command to its end. */
function run(script, args, env, cwd) {
	return execFileSync(process.execPath, [script, ...args], {
		cwd,
		env,
		encoding: "utf8",
		input: "",
		timeout: COMMAND_TIMEOUT_MS,
		stdio: ["pipe", "pipe", "pipe"],
	});
}

/** `initialize`, `tools/list`, then each call, over one stdio server. */
async function askServer(script, env, cwd, calls = []) {
	const child = spawn(process.execPath, [script, `--cwd=${cwd}`], {
		cwd,
		env,
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stderr = "";
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	child.on("error", (error) => {
		stderr += error.message;
	});
	child.stdin.on("error", () => {
		// a write to an exited server; the closed stdout reports it
	});
	const lines = readline.createInterface({ input: child.stdout });
	const replies = lines[Symbol.asyncIterator]();
	const requests = [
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
	const results = [];
	const timer = setTimeout(() => child.kill("SIGKILL"), COMMAND_TIMEOUT_MS);
	try {
		for (const [index, request] of requests.entries()) {
			const id = index + 1;
			child.stdin.write(
				`${JSON.stringify({ jsonrpc: "2.0", id, ...request })}\n`,
			);
			for (;;) {
				const next = await replies.next();
				if (next.done) throw new Error(`server exited: ${stderr}`);
				const message = JSON.parse(next.value);
				if (message.id !== id) continue;
				results.push(message.result);
				break;
			}
		}
	} finally {
		clearTimeout(timer);
		child.stdin.end();
		child.kill();
	}
	return results;
}

function expectText(text, part) {
	if (!text.includes(part))
		throw new Error(`no ${JSON.stringify(part)} in: ${text.slice(0, 500)}`);
}

/**
 * One real use of each command over a small project made in `scratch`; a
 * `fresh` analysis is what makes the MCP server run `worker.js`. Returns one
 * line per failure, so one broken command does not hide the next. A `bin` entry
 * with no use listed here fails: a new command cannot ship unrun.
 * `expectedTools` is the tool list of the checkout's MCP server, which the
 * installed one must equal; without it the list must hold `pilens_analyze`.
 */
export async function runInstalledCommands(
	packageDir,
	scratch,
	{ env, expectedTools },
) {
	const project = path.join(scratch, "project");
	fs.mkdirSync(project, { recursive: true });
	fs.writeFileSync(path.join(project, "package.json"), "{}\n");
	fs.writeFileSync(
		path.join(project, "a.js"),
		"export function a(x) {\n\tdebugger;\n\treturn x;\n}\n",
	);
	const uses = {
		"pi-lens": (script) =>
			expectText(
				run(script, ["build-graph"], env, project),
				"pi-lens build-graph: files=1",
			),
		"pi-lens-analyze": (script) =>
			expectText(run(script, ["--file=a.js"], env, project), "pi-lens: a.js"),
		"pi-lens-mcp": async (script) => {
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
			if (initialized?.serverInfo?.name !== "pi-lens-mcp")
				throw new Error(`initialize: ${JSON.stringify(initialized)}`);
			// An install has no source to rebuild, so the server hides this one
			// there (mcp/server.ts, `resolveRebuildScript`).
			const want = expectedTools?.filter((t) => t.name !== "pilens_rebuild");
			const listedAsWanted = want
				? isDeepStrictEqual(listed?.tools, want)
				: listed?.tools?.some((t) => t.name === "pilens_analyze");
			if (!listedAsWanted)
				throw new Error(
					`tools/list: ${(listed?.tools ?? []).map((t) => t.name).join(", ")}`,
				);
			const answer = JSON.stringify(fresh);
			if (answer.includes("fresh analyze failed") || !answer.includes("a.js"))
				throw new Error(`fresh analyze: ${answer.slice(0, 500)}`);
		},
	};
	const { bin } = JSON.parse(
		fs.readFileSync(path.join(packageDir, "package.json"), "utf8"),
	);
	const failures = [];
	for (const [name, file] of Object.entries(bin ?? {})) {
		if (!Object.hasOwn(uses, name)) {
			failures.push(`${name}: no use listed in scripts/installed-commands.mjs`);
			continue;
		}
		try {
			await uses[name](path.join(packageDir, file));
		} catch (error) {
			const text = `${error?.message ?? error}\n${error?.stderr ?? ""}`;
			failures.push(`${name}: ${text.replace(/\s+/g, " ").slice(0, 600)}`);
		}
	}
	if (!Object.keys(bin ?? {}).length)
		failures.push("package.json lists no bin command");
	return failures;
}

/** The tool list of this checkout's own MCP server. */
export async function checkoutTools(
	env,
	cwd,
	server = fileURLToPath(new URL("../mcp/server.js", import.meta.url)),
) {
	const [, listed] = await askServer(server, env, cwd);
	return listed.tools;
}

if (isMainModule(import.meta.url)) {
	const [flag, out, server] = process.argv.slice(2);
	if (flag !== "--list-tools" || !out || !server) {
		console.error(
			"usage: installed-commands.mjs --list-tools <out.json> <mcp/server.js>",
		);
		process.exit(2);
	}
	const tools = await checkoutTools(
		process.env,
		process.cwd(),
		path.resolve(server),
	);
	fs.writeFileSync(out, JSON.stringify(tools));
	console.log(`${tools.length} tools listed`);
}
