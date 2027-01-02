/**
 * #2804: a known token printed by a command must not reach the model or the
 * saved session. Real pi session, real bash tool, built extension; the model is
 * scripted. The tokens are joined at run time and live only in fixture files,
 * so no call argument and no source line holds a whole shape.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type PiSession,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";

const fixture = piSessionFixture();

const TOKEN = ["ghp", "_", "a1".repeat(18)].join("");
const MARK = "[REDACTED:github-token]";

const call = (name: string, args: Record<string, unknown>) =>
	fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

/** `times` tool calls, then a closing reply, in a project holding `output.txt`. */
async function run(
	name: string,
	tool: string,
	args: Record<string, unknown>,
	text: string,
	flags?: ReadonlyMap<string, boolean>,
	times = 1,
): Promise<PiSession> {
	const cwd = path.join(fixture.root, name);
	fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
	fs.writeFileSync(path.join(cwd, "output.txt"), text);
	const handle = await startPiSession({
		root: fixture.root,
		cwd,
		sessionsDir: path.join(fixture.root, `${name}-sessions`),
		flags,
		responses: [
			...Array.from({ length: times }, () => call(tool, args)),
			fauxAssistantMessage([fauxText("done")]),
		],
	});
	await handle.prompt("go");
	expect(handle.errors).toEqual([]);
	return handle;
}

/** What the model was sent and what pi wrote to disk, as one string each. */
const surfaces = (handle: PiSession) => ({
	model: JSON.stringify(handle.requests.at(-1)),
	file: fs.readFileSync(handle.sessionFile() as string, "utf8"),
});

describe("known token shapes in command output (#2804)", () => {
	it.each([
		["a printed line", "cat output.txt", `before ${TOKEN} after\n`],
		["a failed command", "cat output.txt; exit 3", `${TOKEN}\n`],
		[
			"output the host cut",
			"cat output.txt",
			`${`${"x".repeat(100)}\n`.repeat(3000)}${TOKEN}\n`,
		],
	])(
		"hides it from the model and the session file: %s",
		async (label, command, text) => {
			const handle = await run(
				label.replaceAll(" ", "-"),
				"bash",
				{ command },
				text,
			);
			const { model, file } = surfaces(handle);
			expect(model).toContain(MARK);
			expect(model).not.toContain(TOKEN);
			expect(file).toContain(MARK);
			expect(file).not.toContain(TOKEN);
		},
	);

	// Recurrence prevented: a record per occurrence, or one that quotes the text.
	it("records the kind once and never the text", async () => {
		const handle = await run(
			"record",
			"bash",
			{ command: "cat output.txt" },
			`${TOKEN}\n`,
			undefined,
			2,
		);
		const rows = (await handle.latencyRows()).rows.filter(
			(row) =>
				// The log is shared by this file's sessions: keep this one's rows.
				JSON.stringify(row).includes("bash-secret-redacted") &&
				String(row.turnId).startsWith(
					handle.session.sessionManager.getSessionId(),
				),
		);
		expect(rows).toHaveLength(1);
		expect(JSON.stringify(rows)).toContain("github-token");
		expect(JSON.stringify(rows)).not.toContain(TOKEN);
	});

	it("keeps the rest of the output to the byte", async () => {
		const handle = await run(
			"bytes",
			"bash",
			{ command: "cat output.txt" },
			`one\n\tkey=${TOKEN};\r\ntwo  \n`,
		);
		expect(surfaces(handle).model).toContain(
			JSON.stringify(`one\n\tkey=${MARK};\r\ntwo  \n`).slice(1, -1),
		);
	});

	it.each([
		["read keeps the file's text", "read", { path: "output.txt" }, undefined],
		[
			"--no-lens leaves output alone",
			"bash",
			{ command: "cat output.txt" },
			new Map([["no-lens", true]]),
		],
	])("%s", async (label, tool, args, flags) => {
		const handle = await run(
			label.split(" ")[0],
			tool,
			args as Record<string, unknown>,
			`${TOKEN}\n`,
			flags,
		);
		expect(surfaces(handle).model).toContain(TOKEN);
	});

	// Recurrence prevented: the redaction registered before handleToolResult,
	// which then reads the mark: lines hidden as key body never reach the read
	// guard as shown, and the edit of one is blocked as never read.
	it("leaves the read guard the lines as the command printed them", async () => {
		const cwd = path.join(fixture.root, "order");
		fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
		const header = ["-----BEGIN ", "PRIVATE", " KEY-----"].join("");
		fs.writeFileSync(path.join(cwd, "a.ts"), `// ${header}\n`);
		const lines = ["one", "two", "six"].map((word) => word.repeat(20));
		fs.writeFileSync(path.join(cwd, "b.ts"), `${lines.join("\n")}\n`);
		const handle = await startPiSession({
			root: fixture.root,
			cwd,
			sessionsDir: path.join(fixture.root, "order-sessions"),
			responses: [
				call("bash", { command: "grep -n . a.ts b.ts" }),
				call("edit", {
					path: "b.ts",
					edits: [{ oldText: lines[1], newText: "changed" }],
				}),
				fauxAssistantMessage([fauxText("done")]),
			],
		});
		await handle.prompt("go");
		expect(handle.errors).toEqual([]);
		expect(surfaces(handle).model).toContain("[REDACTED:private-key]");
		expect(fs.readFileSync(path.join(cwd, "b.ts"), "utf8")).toContain(
			"\nchanged\n",
		);
	});
});
