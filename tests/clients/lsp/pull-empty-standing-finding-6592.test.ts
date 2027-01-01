// flake-shape: ungoverned-wait-for — the check runs in a real server process and its late push resolves no awaitable the test holds, so the test asks again until the answer changes, as a session does.
/**
 * #6592: rust-analyzer pushes its cargo-check findings and answers every pull
 * with an empty set. A re-send of the same text cleared the pushed finding, the
 * empty pull was read as the whole answer, and every later check of that text
 * confirmed a broken file clean. Real `LSPService`, real client, and a real
 * server process that checks only on a save.
 */
import { once } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	createLSPClient,
	killProcessTree,
	setLspWireTap,
} from "../../../clients/lsp/client.js";
import {
	_setServersForFileForTests,
	resetLSPConfigStateForTests,
} from "../../../clients/lsp/config.js";
import {
	getLSPService,
	type LSPService,
	resetLSPService,
} from "../../../clients/lsp/index.js";
import { touchPrimaryAnswered } from "../../../clients/lsp/diagnostic-binding.js";
import { launchLSP } from "../../../clients/lsp/launch.js";
import type { LSPServerInfo } from "../../../clients/lsp/server.js";
import {
	noteWorkspaceDependenciesChanged,
	resetWorkspaceDiagnosticsCacheSession,
} from "../../../clients/lsp/workspace-diagnostics-session.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { createLspDiagnosticsTool } from "../../../tools/lsp-diagnostics.js";
import { createLspNavigationTool } from "../../../tools/lsp-navigation.js";
import { setupTestEnvironment } from "../test-utils.js";

const SERVER = fileURLToPath(
	new URL("../../fixtures/scripted-lsp-server.mjs", import.meta.url),
);
const BROKEN = "use after move\n";
const FIXED = "fine\n";
const FINDING = "borrow of moved value";

let env: ReturnType<typeof setupTestEnvironment>;
let service: LSPService;
let proc: Awaited<ReturnType<typeof launchLSP>> | undefined;
let client: Awaited<ReturnType<typeof createLSPClient>>;
let file: string;
let sent: string[];

/** What the server does from now on. */
const script = (control: Record<string, unknown> = {}) =>
	fs.writeFileSync(
		path.join(env.tmpDir, "control.json"),
		JSON.stringify({
			checkOnSave: true,
			whenText: "after move",
			items: [{ severity: 1, message: FINDING }],
			...control,
		}),
	);

/** The server that answers for the test's file, by id: its rules follow the id. */
const serve = (id: string, extension: string) => {
	file = path.join(env.tmpDir, `a${extension}`);
	_setServersForFileForTests(() => [
		{
			id,
			name: id,
			extensions: [extension],
			root: async () => env.tmpDir,
			spawn: async () => undefined,
		} as unknown as LSPServerInfo,
	]);
};

const start = async (serverId = "stub-6592") => {
	proc = await launchLSP(process.execPath, [SERVER], {
		cwd: env.tmpDir,
		env: {
			...process.env,
			SCRIPTED_LSP_CONTROL: path.join(env.tmpDir, "control.json"),
		},
	});
	client = await createLSPClient({
		serverId,
		process: proc,
		root: env.tmpDir,
	});
	(
		service as unknown as { state: { clients: Map<string, unknown> } }
	).state.clients.set(`${serverId}:${normalizeMapKey(env.tmpDir)}`, client);
};

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-6592-");
	service = getLSPService();
	sent = [];
	setLspWireTap((_client, raw) => {
		const record = raw as { type: string; message?: { method?: string } };
		const method = record.message?.method ?? "";
		if (record.type.startsWith("send") && /did(Open|Change|Save)$/.test(method))
			sent.push(method.split("/")[1] as string);
	});
	serve("stub-6592", ".stub");
	script();
});

afterEach(async () => {
	setLspWireTap(undefined);
	await service.shutdown().catch(() => {});
	resetLSPService();
	if (proc) await killProcessTree(proc.process, proc.pid);
	proc = undefined;
	resetLSPConfigStateForTests();
	resetWorkspaceDiagnosticsCacheSession();
	env.cleanup();
});

/** One check, as the full check does it (`saved: false`) or the edit route. */
const check = async (text: string, saved = false, target = file) => {
	const result = await service.touchFile(target, text, {
		diagnostics: "document",
		collectDiagnostics: true,
		clientScope: "primary",
		saved,
	});
	if (result?.inconclusive) return "unconfirmed";
	return result?.diags.map((d) => d.message).join() || "clean";
};
const edit = (text: string) => {
	fs.writeFileSync(file, text);
	return check(text, true);
};
/** Checks until the answer is `wanted`; every answer read on the way. */
const checkUntil = async (text: string, wanted: string, target = file) => {
	const seen: string[] = [];
	await vi.waitFor(
		async () => {
			seen.push(await check(text, false, target));
			expect(seen.at(-1)).toBe(wanted);
		},
		{ timeout: 5_000, interval: 25 },
	);
	return new Set(seen);
};

/** `lsp_navigation workspaceDiagnostics` on the file. */
const ask = async () => {
	const answer = await createLspNavigationTool(() => undefined).execute(
		"6592",
		{ operation: "workspaceDiagnostics", filePath: file },
		undefined as never,
		undefined as never,
		{ cwd: env.tmpDir } as never,
	);
	return {
		text: (answer.content[0] as { text: string }).text,
		unconfirmed: answer.details?.unconfirmed === true,
		count: answer.details?.resultCount,
	};
};

/** What the three surfaces say about the file as it is on disk. */
const readings = async () => {
	const word = (unconfirmed: boolean, count: unknown) =>
		unconfirmed ? "unconfirmed" : count === 0 ? "clean" : `${count} found`;
	const navigation = await ask();
	const lens = await createLspDiagnosticsTool().execute(
		"6592",
		{ filePath: file, path: file, severity: "all" },
		undefined,
		undefined,
		{ cwd: env.tmpDir },
	);
	const details = lens.details as {
		unconfirmed?: boolean;
		totalDiagnostics?: number;
	};
	const touch = await service.touchFile(file, fs.readFileSync(file, "utf8"), {
		diagnostics: "document",
		collectDiagnostics: true,
		clientScope: "primary",
		saved: true,
	});
	return {
		workspaceDiagnostics: word(navigation.unconfirmed, navigation.count),
		lens_diagnostics: word(
			details.unconfirmed === true,
			details.totalDiagnostics,
		),
		touchFile: word(!touchPrimaryAnswered(touch), touch?.diags.length),
	};
};
const all = (word: string) => ({
	workspaceDiagnostics: word,
	lens_diagnostics: word,
	touchFile: word,
});

// Recurrence: workspaceDiagnostics had a rule of its own and called clean files
// of typescript, marksman and lua unconfirmed after every clean edit.
describe(
	"#6592 the three readings of a file agree",
	{ timeout: 60_000 },
	() => {
		const push = { checkOnSave: false, push: true };
		it.each([
			["pulled", "stub-6592", ".stub", { checkOnSave: false }],
			["publishes each version", "stub-6592", ".stub", push],
			[
				"publishes without a version",
				"lua",
				".lua",
				{ ...push, noVersion: true },
			],
			["silent on clean", "marksman", ".md", { ...push, silentClean: true }],
			[
				"silent on clean, answers the sync request",
				"typescript",
				".ts",
				{ ...push, silentClean: true, sync: true },
			],
			[
				"skips an unchanged set",
				"docker-official",
				".dockerfile",
				{ ...push, onSetChange: true },
			],
		])("%s", async (_class, id, extension, control) => {
			serve(id, extension);
			script(control);
			await start(id);
			const seen: Record<string, unknown> = {};
			for (const [state, text] of [
				["first read", FIXED],
				["clean edit", `${FIXED}\n`],
				["clean edit, asked again", `${FIXED}\n`],
				["broken edit", BROKEN],
				["fixed edit", FIXED],
			] as const) {
				fs.writeFileSync(file, text);
				seen[state] = await readings();
			}
			expect(seen).toEqual({
				"first read": all("clean"),
				"clean edit": all("clean"),
				"clean edit, asked again": all("clean"),
				"broken edit": all("1 found"),
				"fixed edit": all("clean"),
			});
			// The rows kept for a dead server go with the fix.
			expect(service.getLastKnownDiagnostics(file)).toBeUndefined();
		});

		it("a server that never answers", async () => {
			script({ ...push, silent: true });
			await start();
			fs.writeFileSync(file, BROKEN);
			expect(await readings()).toEqual(all("unconfirmed"));
		});

		it("no server could be started", async () => {
			fs.writeFileSync(file, BROKEN);
			expect(await readings()).toEqual(all("unconfirmed"));
		});

		it("a server that exited and cannot be started again", async () => {
			script(push);
			await start();
			fs.writeFileSync(file, BROKEN);
			expect(await readings()).toEqual(all("1 found"));
			const exited = once(proc!.process, "exit");
			await killProcessTree(proc!.process, proc!.pid);
			await exited;
			expect(client.isAlive()).toBe(false);
			expect(await readings()).toEqual(all("unconfirmed"));
		});
	},
);

describe(
	"#6592 an empty pull is no answer to a pushed finding",
	{ timeout: 20_000 },
	() => {
		it("finds the error again after the project changed under the same text", async () => {
			await start();
			await edit(BROKEN);
			await checkUntil(BROKEN, FINDING);
			script({ delayMs: 400 });
			noteWorkspaceDependenciesChanged();
			sent.length = 0;

			// The re-send clears the finding; the server's check answers late.
			expect(await check(BROKEN)).toBe("unconfirmed");
			// Turn end and the commit gate read this list: no answer, not an empty one.
			expect([...client.getAllDiagnostics().keys()]).toEqual([]);
			// The next checks send nothing, and must not read the empty pull as clean.
			// With the late push already received, this check waits for it (#6094).
			expect(["unconfirmed", FINDING]).toContain(await check(BROKEN));
			expect(await checkUntil(BROKEN, FINDING)).not.toContain("clean");
			expect(sent).toEqual(["didChange", "didSave"]);
		});

		// Recurrence: cargo check reports a file the session never opened, and the
		// first look at it opened it, dropped the finding and read it clean.
		it("finds the error of a file it opens after the server reported it", async () => {
			const other = path.join(env.tmpDir, "b.stub");
			fs.writeFileSync(other, BROKEN);
			script({ importers: [pathToFileURL(other).href] });
			await start();
			await edit(BROKEN);
			await checkUntil(BROKEN, FINDING);
			await vi.waitFor(() =>
				expect(client.getDiagnostics(other)).toHaveLength(1),
			);
			script({ delayMs: 200 });

			const seen = await checkUntil(BROKEN, FINDING, other);
			expect(seen).not.toContain("clean");
		});

		// Recurrence: this tool read the rows with no verdict, so it said "0
		// diagnostics" for a file every other surface called unconfirmed.
		it("does not call the file clean in lsp_navigation workspaceDiagnostics", async () => {
			await start();
			await edit(BROKEN);
			await checkUntil(BROKEN, FINDING);
			script({ delayMs: 1_000 });
			noteWorkspaceDependenciesChanged();

			const early = await ask();
			expect(early.unconfirmed).toBe(true);
			expect(early.text).toContain("a.stub: unconfirmed");
			expect(early.text).toContain("Primary LSP: check timed out");
			expect(early.text).not.toContain("a.stub: 0 diagnostics");
			// The rows kept for the widget are not dropped on such an answer.
			expect(service.getLastKnownDiagnostics(file)).toHaveLength(1);

			await checkUntil(BROKEN, FINDING);
			const later = await ask();
			expect(later.text).toContain(FINDING);
			expect(later.unconfirmed).toBe(false);

			script();
			await edit(FIXED);
			await checkUntil(FIXED, "clean");
			expect(await ask()).toMatchObject({
				text: expect.stringContaining("a.stub: 0 diagnostics"),
				unconfirmed: false,
			});
		});

		// Recurrence: a send that keeps the stored finding dropped nothing, so a
		// save would only start the check again.
		it("adds no save for a send that keeps the finding", async () => {
			await start();
			await edit(BROKEN);
			await checkUntil(BROKEN, FINDING);
			sent.length = 0;
			await service.openFile(file, BROKEN, {
				preserveDiagnostics: true,
				resendUnchanged: true,
			});
			expect(client.getDiagnostics(file)).toHaveLength(1);
			expect(sent).toEqual(["didChange"]);
		});

		// The save says "these bytes are on disk": it never goes out for others.
		it("stays unconfirmed, and sends no save, for a text that is not on disk", async () => {
			await start();
			await edit(BROKEN);
			await checkUntil(BROKEN, FINDING);
			sent.length = 0;

			expect(await check(`${BROKEN}\n`)).toBe("unconfirmed");
			expect(await check(`${BROKEN}\n`)).toBe("unconfirmed");
			expect(sent).toEqual(["didChange"]);
			// Written, it gets its real verdict.
			await edit(`${BROKEN}\n`);
			await checkUntil(`${BROKEN}\n`, FINDING);
		});

		it("reads a fixed file clean once the server withdrew the finding", async () => {
			await start();
			await edit(BROKEN);
			await checkUntil(BROKEN, FINDING);
			script({ delayMs: 1500 });

			expect(await edit(FIXED)).toBe("unconfirmed");
			await checkUntil(FIXED, "clean");
		});

		// Recurrence: the withdrawal named an older version, so it was never stored,
		// and the server does not publish an unchanged empty set again. Without the
		// record of it the file would be unconfirmed for the rest of the session.
		it("reads a fixed file clean when the withdrawal named an older version", async () => {
			await start();
			await edit(BROKEN);
			await checkUntil(BROKEN, FINDING);
			script({ delayMs: 300 });
			await edit(FIXED);
			noteWorkspaceDependenciesChanged();
			await check(FIXED);

			await checkUntil(FIXED, "clean");
		});

		it("reads an empty pull clean when the server pushed no finding", async () => {
			await start();
			expect(await edit(FIXED)).toBe("clean");
			noteWorkspaceDependenciesChanged();
			sent.length = 0;
			expect(await check(FIXED)).toBe("clean");
			expect(await check(FIXED)).toBe("clean");
			expect(sent).toEqual(["didChange"]);
		});

		// A push-only server answers the change itself; an undeclared save would
		// start its save-triggered checks on every re-send.
		it("adds no save for a server that is not pulled", async () => {
			script({ checkOnSave: false, push: true, saveOnly: true });
			await start();
			await edit(BROKEN);
			await checkUntil(BROKEN, FINDING);
			noteWorkspaceDependenciesChanged();
			sent.length = 0;
			await checkUntil(BROKEN, FINDING);
			expect(sent).toEqual(["didChange"]);
		});
	},
);
