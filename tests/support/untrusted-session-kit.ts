/**
 * #6098: the shared project, scripted model and read-outs of the three tier-2
 * files `tests/index-6098-untrusted-session.test.ts` (the notices),
 * `a/tests/index-6098-untrusted-refusal.test.ts` (the refusal on every surface,
 * round 3 review F2) and `tests/index-6098-trusted-control.test.ts` (the same
 * project once pi trusts it). One file per session because a second session
 * in one worker process starts the catalog server instead of the project's
 * command override (seen on the base sources too: trusted twice in a row);
 * each file runs the session that needs it first.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { UNTRUSTED_PROJECT_NOTICE } from "../../clients/project-trust.js";
import { FAKE_LSP_SERVER_PATH } from "./fake-lsp-server.js";
import { endTurn, step, toolResults } from "./pi-session-commit-gate.js";
import {
	fauxToolCall,
	piSessionFixture,
	startPiSession,
	type PiSession,
} from "./pi-session.js";

export const fixture = piSessionFixture();
export const SESSION_TIMEOUT_MS = 90_000;
/** The finding the fake server pulls for every document. */
export const FAKE_FINDING = "actual diagnostic";
/** The cause every surface names for a refused primary (`PRIMARY_UNAVAILABLE_CAUSE.trustRefused`). */
export const REFUSED = "it was refused because the project is not trusted";
export const STALE_WORDING = "it could not be started, or was still starting";
/** The coverage notice's stated cause for the lsp row (`SKIP_REASON_PHRASE`). */
export const NOTICE_ROW = "lsp: it can run the project's own code";

const flags = new Map<string, boolean>([
	["no-lsp", false],
	["no-ast-grep", true],
	["no-typos", true],
	["no-zizmor", true],
]);

function project(name: string): { proj: string; target: string } {
	const proj = path.join(fixture.root, name, "proj");
	const target = path.join(proj, "src", "a.json");
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(path.join(proj, "package.json"), "{}\n");
	fs.writeFileSync(target, '{ "a": 1 }\n');
	fs.writeFileSync(
		path.join(proj, ".pi-lens.json"),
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
	return { proj, target };
}

/**
 * read, a lens_diagnostics call that starts (or is refused) the server, the
 * edit, then the two diagnostics routes the issue names, then the turn ends.
 */
function script(target: string) {
	return [
		step(fauxToolCall("read", { path: target })),
		step(fauxToolCall("lens_diagnostics", { source: "lsp", path: target })),
		step(
			fauxToolCall("edit", {
				path: target,
				edits: [
					{
						oldText: '{ "a": 1 }',
						newText: '{ "a": "x" }',
					},
				],
			}),
		),
		step(fauxToolCall("lens_diagnostics", { source: "lsp", path: target })),
		step(fauxToolCall("lens_diagnostics", { mode: "full", paths: [target] })),
		// A second sweep: a refused warm-up must not be cached as cold, or this
		// one would skip it and lose the cause.
		step(fauxToolCall("lens_diagnostics", { mode: "full", paths: [target] })),
		endTurn(),
	];
}

/** How many times the model was handed `needle`, over every request it got. */
export function sentToModel(
	handle: Pick<PiSession, "requests">,
	needle: string,
): number {
	return handle.requests.reduce(
		(sum, request) => sum + JSON.stringify(request).split(needle).length - 1,
		0,
	);
}

export function notices(handle: PiSession) {
	return handle.notifications.filter(
		(entry) => entry.message === UNTRUSTED_PROJECT_NOTICE,
	);
}

export async function drive(
	name: string,
	options: { trusted: boolean; startupMode?: "full" | "quick" },
) {
	const { proj, target } = project(name);
	const handle = await startPiSession({
		root: fixture.root,
		cwd: proj,
		flags,
		captureUi: true,
		startupMode: options.startupMode ?? "full",
		...(options.trusted ? {} : { projectTrusted: false }),
		responses: script(target),
	});
	await handle.prompt("break the file");
	const last = handle.requests.at(-1) ?? [];
	const lens = toolResults(last, "lens_diagnostics");
	return {
		handle,
		edit: toolResults(last, "edit").at(-1)?.text ?? "",
		perFile: lens.at(1)?.text ?? "",
		sweep: lens.at(2)?.text ?? "",
		secondSweep: lens.at(3)?.text ?? "",
	};
}
