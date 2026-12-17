/**
 * #6105: the project, scripted model and read-outs shared by
 * `tests/index-6105-outside-root-untrusted.test.ts` and
 * `tests/index-6105-outside-root-trusted.test.ts`. Two files because a second
 * session in one worker process starts the catalog server instead of the
 * project's command override.
 *
 * Real: pi's `AgentSession` and its `bash`, `write` and `lens_diagnostics`
 * tools, the BUILT extension, `git worktree add`, and a language server over
 * stdio that reports one error ({@link PLANTED_ERROR}) for every document it
 * is asked about. Scripted: the model.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { toPosix } from "../../clients/path-utils.js";
import { FAKE_LSP_SERVER_PATH } from "./fake-lsp-server.js";
import { execFileSync } from "./git-fixture-env.js";
import { endTurn, step, toolResults } from "./pi-session-commit-gate.js";
import {
	fauxToolCall,
	piSessionFixture,
	startPiSession,
} from "./pi-session.js";

export const fixture = piSessionFixture();
export const SESSION_TIMEOUT_MS = 90_000;
/** The error the server reports for every document it is asked about. */
export const PLANTED_ERROR = "actual diagnostic";
export const NOT_CHECKED =
	"lsp: the file is outside this session's project and no language server was asked";
/** Every sentence that tells the agent the file was checked and is fine. */
export const CLEAN_CLAIM = /✓ \S+ clean|found nothing to report/;
export const NOT_STARTED = "could not be started";

const flags = new Map<string, boolean>([
	["no-lsp", false],
	["no-ast-grep", true],
	["no-typos", true],
	["no-zizmor", true],
]);

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", args, { cwd, encoding: "utf8" });
}

/** The session's checkout, and a linked worktree of the same repository. */
function worktrees(name: string): { session: string; sibling: string } {
	const root = path.join(fixture.root, name);
	const repo = path.join(root, "repo");
	fs.mkdirSync(repo, { recursive: true });
	fs.writeFileSync(path.join(repo, "package.json"), "{}\n");
	fs.writeFileSync(
		path.join(repo, ".pi-lens.json"),
		JSON.stringify({
			lsp: {
				serverOverrides: {
					json: { command: [process.execPath, FAKE_LSP_SERVER_PATH] },
				},
				// The auxiliaries are not the subject; the primary is.
				disabledServers: ["typos", "opengrep", "ast-grep", "zizmor"],
			},
		}),
	);
	git(repo, "init", "-q");
	git(repo, "config", "user.email", "t@t.local");
	git(repo, "config", "user.name", "t");
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "base");
	const sibling = path.join(root, "sibling");
	git(repo, "worktree", "add", "-q", "--detach", sibling);
	return { session: repo, sibling };
}

// The command runs under bash, where a Windows path's backslashes are escapes:
// `D:\a\sibling\first.json` writes one mangled name into the cwd, inside the
// session's own root, where the language server then checks it (#6122).
const shellWrite = (file: string, body: string) =>
	step(
		fauxToolCall("bash", {
			command: `cat > ${toPosix(file)} <<'END'\n${body}\nEND`,
		}),
	);

/**
 * In one turn the model writes by shell into its own checkout, twice by shell
 * into the sibling, asks `lens_diagnostics` about the sibling file, and then
 * writes there with the write tool, which registers the sibling as a root.
 */
export async function drive(name: string, trusted: boolean) {
	const { session, sibling } = worktrees(name);
	const inside = path.join(session, "inside.json");
	const first = path.join(sibling, "first.json");
	const second = path.join(sibling, "second.json");
	const written = path.join(sibling, "written.json");
	const handle = await startPiSession({
		root: fixture.root,
		cwd: session,
		flags,
		captureUi: true,
		...(trusted ? {} : { projectTrusted: false }),
		responses: [
			shellWrite(inside, '{ "a": 1 }'),
			shellWrite(first, '{ "a": 1 }'),
			shellWrite(second, '{ "a": 2 }'),
			step(fauxToolCall("lens_diagnostics", { source: "lsp", path: first })),
			step(
				fauxToolCall("lens_diagnostics", {
					source: "lsp",
					paths: [first, second],
				}),
			),
			step(fauxToolCall("write", { path: written, content: '{ "a": 3 }\n' })),
			endTurn(),
		],
	});
	await handle.prompt("write the files");
	const last = handle.requests.at(-1) ?? [];
	const bash = toolResults(last, "bash").map((result) => result.text);
	const lens = toolResults(last, "lens_diagnostics");
	const rows = (await handle.latencyRows()).rows;
	const lspRow = (file: string) =>
		rows.find(
			(row) =>
				row.type === "runner" &&
				row.runnerId === "lsp" &&
				String(row.filePath).endsWith(`/${path.basename(file)}`),
		);
	return {
		handle,
		inside: bash[0] ?? "",
		first: bash[1] ?? "",
		second: bash[2] ?? "",
		perFile: lens[0]?.text ?? "",
		batch: lens[1]?.text ?? "",
		written: toolResults(last, "write").at(-1)?.text ?? "",
		declines: rows.filter((row) => row.phase === "lsp_capability_skip"),
		firstRow: lspRow(first),
		secondRow: lspRow(second),
		writtenRow: lspRow(written),
		everything: JSON.stringify(handle.requests),
	};
}
