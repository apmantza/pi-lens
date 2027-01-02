// Drives the installed pi-lens package through pi's real SDK in one Node
// process, for tests/real-harness/one-core-6905.test.ts (#6905).
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const [tree, installPkg, root, CASE] = process.argv.slice(2);
if (!tree || !installPkg || !root || !CASE) {
	throw new Error("usage: one-core-6905-driver.mjs <tree> <installPkg> <root> <case>");
}
const agentDir = path.join(root, "agent");
const sessions = path.join(root, "sessions");
const userhome = path.join(root, "userhome");
const pihome = path.join(root, "pihome");
for (const d of [agentDir, sessions, userhome, pihome]) fs.mkdirSync(d, { recursive: true });
Object.assign(process.env, {
	HOME: userhome,
	PI_LENS_HOME: pihome,
	PILENS_DATA_DIR: path.join(root, "pihome-data"),
	PI_LENS_STARTUP_MODE: "minimal",
	PI_LENS_ALLOW_SLOW_FS_SCAN: "1",
	PI_LENS_DISABLE_ORPHAN_BACKSTOP: "1",
	PI_LENS_DISABLE_LSP_INSTALL: "1",
	PI_LENS_DISABLE_TOOL_INSTALL: "1",
	PI_LENS_TEST_MODE: "0",
	PI_OFFLINE: "1",
});
delete process.env.PI_SUBAGENT_CHILD;

if (CASE === "entry-state-table") {
	// Exercise every cell of scripts/dist-entry/index.mjs's state table directly
	// against a minimal core.cjs stub in an isolated directory.
	const stubDir = path.join(root, "entry-stub");
	fs.mkdirSync(stubDir, { recursive: true });
	const entrySrc = path.join(installPkg, "dist/index.js");
	const entryCopy = path.join(stubDir, "index.mjs");
	// Strip the two host-peer imports (which pi's loader provides in real runs)
	// and pass stubs so Node can import the entry directly with cache-busting queries.
	const rawEntry = fs
		.readFileSync(entrySrc, "utf8")
		.replace('import * as piTui from "@earendil-works/pi-tui";', "const piTui = {};")
		.replace('import * as typebox from "typebox";', "const typebox = {};");
	fs.writeFileSync(entryCopy, rawEntry);
	const coreFile = path.join(stubDir, "core.cjs");
	const coreSource = (tag) => `
let loads = (globalThis.__stubLoads = (globalThis.__stubLoads || 0) + 1);
module.exports = function factory() {
	const coreId = loads;
	return {
		createHostPorts: () => ({ coreId, tag: ${JSON.stringify(tag)} }),
		default(pi) {
			if (pi?.throwOnDefault) throw new Error("boom-default");
			if (typeof pi?.on === "function") {
				pi.on("session_shutdown", async () => {
					await new Promise((r) => setTimeout(r, 15));
					pi.order.push("core-shutdown:" + coreId + ":open=" + pi.getOpen());
				});
			}
		},
	};
};
`;
	fs.writeFileSync(coreFile, coreSource("v1"));
	const req = createRequire(pathToFileURL(entryCopy).href);
	let importSeq = 0;
	const evalEntry = () => import(`${pathToFileURL(entryCopy).href}?q=${++importSeq}`);
	const openCount = () => req.cache[coreFile]?.exports?.__piLensOpenEntries?.size ?? -1;
	const makePi = (opts = {}) => {
		const handlers = [];
		return {
			...opts,
			order: [],
			getOpen: openCount,
			on(ev, fn) {
				if (ev === "session_shutdown") handlers.push(fn);
			},
			async shutdown() {
				for (const fn of handlers.slice()) await fn();
			},
		};
	};

	// 1. First load -> fresh (coreId 1)
	const m1 = await evalEntry();
	const id1 = m1.createHostPorts().coreId;
	const pi1 = makePi();
	m1.default(pi1);
	const openAfter1 = openCount();

	// 2. Second session (bytes same, 1 open) -> shared (coreId 1)
	const m2 = await evalEntry();
	const id2 = m2.createHostPorts().coreId;
	const pi2 = makePi();
	m2.default(pi2);
	const openAfter2 = openCount();

	// 3. Reload with another open (pi2 shuts down, 1 remains, bytes same) -> shared (coreId 1)
	await pi2.shutdown();
	const openAfterPi2Shut = openCount();
	const m3 = await evalEntry();
	const id3 = m3.createHostPorts().coreId;
	const pi3 = makePi();
	m3.default(pi3);

	// 4. Double shutdown on pi3 -> count never drops below remaining open (1)
	await pi3.shutdown();
	await pi3.shutdown();
	const openAfterDoubleShut = openCount();

	// 5. Default export throws while 1 open -> entry removed, count stays 1
	const mThrowWithPeer = await evalEntry();
	let threwWithPeer = false;
	try {
		mThrowWithPeer.default(makePi({ throwOnDefault: true }));
	} catch {
		threwWithPeer = true;
	}
	const openAfterThrowWithPeer = openCount();

	// 6. Last session shuts down -> core handler finishes before entry removal -> 0 open
	//    Lone reload (bytes same, 0 open) -> fresh (coreId 2)
	const openBeforePi1Shut = openCount();
	await pi1.shutdown();
	const pi1Order = pi1.order;
	const openAfterPi1Shut = openCount();
	const m4 = await evalEntry();
	const id4 = m4.createHostPorts().coreId;

	// 7. Default export throws with 0 open -> count returns to 0 -> next load is fresh (coreId 3)
	let threwAlone = false;
	try {
		m4.default(makePi({ throwOnDefault: true }));
	} catch {
		threwAlone = true;
	}
	const openAfterThrowAlone = openCount();
	const m5 = await evalEntry();
	const id5 = m5.createHostPorts().coreId;

	// 8. Shutdown never sent -> entry remains (1 open) -> next load shares (coreId 3)
	const piNoShut = makePi();
	m5.default(piNoShut);
	const m6 = await evalEntry();
	const id6 = m6.createHostPorts().coreId;

	// 9. Core file replaced (bytes changed while 1 open) -> fresh (coreId 4)
	fs.writeFileSync(coreFile, coreSource("v2"));
	const m7 = await evalEntry();
	const id7 = m7.createHostPorts().coreId;
	const tag7 = m7.createHostPorts().tag;

	console.log(
		JSON.stringify({
			case: CASE,
			id1,
			openAfter1,
			id2,
			openAfter2,
			openAfterPi2Shut,
			id3,
			openAfterDoubleShut,
			threwWithPeer,
			openAfterThrowWithPeer,
			openBeforePi1Shut,
			pi1Order,
			openAfterPi1Shut,
			id4,
			threwAlone,
			openAfterThrowAlone,
			id5,
			id6,
			id7,
			tag7,
		}),
	);
	process.exit(0);
}

const host = await import(
	pathToFileURL(path.join(tree, "node_modules/@earendil-works/pi-coding-agent/dist/index.js")).href
);
const aiDir = [
	path.join(tree, "node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai"),
	path.join(tree, "node_modules/@earendil-works/pi-ai"),
].find((d) => fs.existsSync(d));
const ai = await import(pathToFileURL(path.join(aiDir, "dist/index.js")).href);
const scriptedServer = path.join(tree, "tests/fixtures/scripted-lsp-server.mjs");
const packageEntry = path.join(installPkg, "dist/index.js");

function makeProject(name, config, copyToGlobal = true) {
	const dir = path.join(root, name);
	fs.mkdirSync(path.join(dir, ".pi-lens"), { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), '{"name":"p","version":"1.0.0","type":"module"}\n');
	const lspPath = path.join(dir, ".pi-lens/lsp.json");
	fs.writeFileSync(lspPath, JSON.stringify(config));
	if (copyToGlobal) fs.copyFileSync(lspPath, path.join(pihome, "lsp.json"));
	return dir;
}
function makeConfig(extra = {}) {
	return {
		serverOverrides: { typescript: { command: [process.execPath, scriptedServer] } },
		warmFiles: ["no-such.ts"],
		...extra,
	};
}
function writeProjectConfig(proj, config, copyToGlobal = true) {
	fs.writeFileSync(path.join(proj, ".pi-lens/lsp.json"), JSON.stringify(config));
	if (copyToGlobal) {
		fs.copyFileSync(
			path.join(proj, ".pi-lens/lsp.json"),
			path.join(pihome, "lsp.json"),
		);
	}
}
function writeControl(proj, value) {
	fs.writeFileSync(path.join(proj, "control.json"), JSON.stringify(value));
}
async function openSession(cwd, calls, opts = {}) {
	const entry = opts.entry ?? packageEntry;
	const extraEntries = opts.extraEntries ?? [];
	const extraFlags = opts.extraFlags ?? [];
	const faux = ai.fauxProvider({});
	const requests = [];
	faux.setResponses(
		calls
			.flatMap((c) => [
				ai.fauxAssistantMessage([ai.fauxText("w"), ai.fauxToolCall(c[0], c[1])]),
				ai.fauxAssistantMessage(ai.fauxText("done")),
			])
			.map((m) => (ctx) => {
				requests.push(structuredClone(ctx.messages));
				return structuredClone(m);
			}),
	);
	const modelRuntime = await host.ModelRuntime.create({
		modelsPath: null,
		refreshOnCreate: false,
		authPath: path.join(agentDir, "auth.json"),
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const services = await host.createAgentSessionServices({
		cwd,
		agentDir,
		modelRuntime,
		extensionFlagValues: new Map([
			["no-autofix", true],
			["no-autoformat", true],
			["no-tests", true],
			["no-opengrep", true],
			["no-delta", true],
			["no-complexity", true],
			...extraFlags,
		]),
		resourceLoaderOptions: {
			additionalExtensionPaths: [...extraEntries, entry],
			noSkills: true,
		},
	});
	const errs = services.resourceLoader.getExtensions().errors;
	if (errs.length) throw new Error(String(errs[0].error));
	const { session } = await host.createAgentSessionFromServices({
		services,
		sessionManager: host.SessionManager.create(cwd, sessions),
		model: modelRuntime.getModel("faux", faux.getModel().id),
	});
	await session.bindExtensions({ onError: (e) => console.error("EXT", String(e.error ?? e)) });
	return { session, requests };
}
function diagnosticLines(requests) {
	const last = requests.at(-1) ?? [];
	return last
		.filter((m) => m.role === "toolResult" && m.toolName === "lens_diagnostics")
		.map((m) => String(m.content?.[0]?.text ?? ""));
}
function boots() {
	const log = path.join(pihome, "latency.log");
	if (!fs.existsSync(log)) return [];
	return fs
		.readFileSync(log, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => {
			try {
				return JSON.parse(l);
			} catch {
				return null;
			}
		})
		.filter((r) => r?.phase === "host_boot")
		.map((r) => r.metadata?.evaluationOrdinal);
}
const write = (file, content) => ["write", { path: file, content }];
const diag = ["lens_diagnostics", { mode: "all" }];

if (CASE === "late" || CASE === "same-folder" || CASE === "two-sessions-one-reload") {
	const proj = makeProject("proj", makeConfig());
	const cwdB = CASE === "same-folder" ? proj : makeProject("other", makeConfig());
	writeControl(proj, { push: true, delayMs: 0, items: [] });
	process.env.SCRIPTED_LSP_CONTROL = path.join(proj, "control.json");
	const aCalls =
		CASE === "two-sessions-one-reload"
			? [
					write(path.join(proj, "a.ts"), "export const a = 1;\n"),
					write(path.join(proj, "a.ts"), "export const a = 2;\n"),
					diag,
				]
			: [write(path.join(proj, "a.ts"), "export const a = 1;\n")];
	const A = await openSession(proj, aCalls);
	await A.session.prompt("a1");
	const B = await openSession(cwdB, [
		write(path.join(cwdB, "b.ts"), "export const b = 1;\n"),
		diag,
		diag,
	]);
	writeControl(proj, {
		push: true,
		delayMs: 3000,
		items: [{ severity: 1, message: "LATE6905" }],
	});
	await B.session.prompt("b1");
	await B.session.prompt("b2");
	const early = diagnosticLines(B.requests)[0] ?? "";
	if (CASE === "two-sessions-one-reload") await B.session.reload();
	await new Promise((r) => setTimeout(r, 4200));
	await B.session.prompt("b3");
	const lateText = diagnosticLines(B.requests).at(-1) ?? "";
	let peerASurvived = null;
	if (CASE === "two-sessions-one-reload") {
		writeControl(proj, {
			push: true,
			delayMs: 0,
			items: [{ severity: 1, message: "PEERSTILL" }],
		});
		await A.session.prompt("a2");
		await A.session.prompt("a3");
		peerASurvived = (diagnosticLines(A.requests).at(-1) ?? "").includes("PEERSTILL");
	}
	console.log(
		JSON.stringify({
			case: CASE,
			early,
			lateText,
			lateMarker: JSON.stringify(B.requests.at(-1)).includes("LATE6905"),
			peerASurvived,
			boots: boots(),
		}),
	);
	await new Promise((r) => setTimeout(r, 150));
	A.session.dispose?.();
	B.session.dispose?.();
	process.exit(0);
}

if (CASE === "two-sessions-primary-reload") {
	// Primary A starts with typescript disabled; secondary B is open in other.
	// A edits its LSP config and reloads while B is open: core stays shared
	// (boots === [1]), and A re-reads its edited LSP config via reason === "reload" (F0).
	const proj = makeProject("proj", makeConfig({ disabledServers: ["typescript"] }), false);
	const other = makeProject("other", makeConfig(), true);
	writeControl(proj, { push: false, delayMs: 0, items: [{ severity: 1, message: "PEERCONFIG" }] });
	process.env.SCRIPTED_LSP_CONTROL = path.join(proj, "control.json");
	const A = await openSession(proj, [
		write(path.join(proj, "a.ts"), "export const a = 1;\n"),
		diag,
		write(path.join(proj, "a.ts"), "export const a = 2;\n"),
		diag,
	]);
	await A.session.prompt("a1");
	await A.session.prompt("a2");
	const beforeA = diagnosticLines(A.requests)[0] ?? "";
	const B = await openSession(other, [
		write(path.join(other, "b.ts"), "export const b = 1;\n"),
		diag,
	]);
	writeProjectConfig(proj, makeConfig({ disabledServers: [] }), false);
	await A.session.reload();
	await A.session.prompt("a3");
	await A.session.prompt("a4");
	const afterAHasFinding = JSON.stringify(A.requests.at(-1)).includes("PEERCONFIG");
	await B.session.prompt("b1");
	await B.session.prompt("b2");
	const peerBAfter = (diagnosticLines(B.requests).at(-1) ?? "").includes("PEERCONFIG");
	console.log(
		JSON.stringify({
			case: CASE,
			beforeA,
			afterAHasFinding,
			peerBAfter,
			boots: boots(),
		}),
	);
	await new Promise((r) => setTimeout(r, 150));
	A.session.dispose?.();
	B.session.dispose?.();
	process.exit(0);
}

if (CASE === "second-closes-then-reload" || CASE === "second-disposed-then-reload") {
	const proj = makeProject("proj", makeConfig());
	const other = makeProject("other", makeConfig());
	process.env.SCRIPTED_LSP_CONTROL = path.join(proj, "control.json");
	const A = await openSession(proj, []);
	const B = await openSession(other, []);
	const bootsWhileTwoOpen = boots();
	// B shuts down via real session_shutdown event, or is only disposed, as a
	// subagent's runner does (no event); A remains open (1 entry).
	if (CASE === "second-closes-then-reload")
		await B.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	B.session.dispose?.();
	// Now A is alone: A's /reload emits session_shutdown (0 entries) -> fresh core.
	await A.session.reload();
	await new Promise((r) => setTimeout(r, 200));
	console.log(
		JSON.stringify({
			case: CASE,
			bootsWhileTwoOpen,
			bootsAfterReload: boots(),
		}),
	);
	await new Promise((r) => setTimeout(r, 150));
	A.session.dispose?.();
	process.exit(0);
}

if (CASE === "runtime-new-resume-fork") {
	// Verify real pi SDK AgentSessionRuntime emits and awaits session_shutdown
	// before replacing the session on reload, newSession, switchSession, and fork.
	const proj = makeProject("proj", makeConfig());
	const order = [];
	const orderExt = path.join(root, "order-ext.mjs");
	fs.writeFileSync(
		orderExt,
		`
globalThis.__piOrder = globalThis.__piOrder || [];
export default (pi) => {
	globalThis.__piInst = (globalThis.__piInst || 0) + 1;
	const id = globalThis.__piInst;
	globalThis.__piOrder.push("start:" + id);
	pi.on("session_shutdown", async (ev) => {
		await new Promise((r) => setTimeout(r, 15));
		globalThis.__piOrder.push("shutdown:" + id + ":" + ev.reason);
	});
};
`,
	);
	globalThis.__piOrder = order;
	globalThis.__piInst = 0;
	const modelRuntime = await host.ModelRuntime.create({
		modelsPath: null,
		refreshOnCreate: false,
		authPath: path.join(agentDir, "auth.json"),
	});
	const faux = ai.fauxProvider({});
	faux.setResponses([() => ai.fauxAssistantMessage(ai.fauxText("hi"))]);
	modelRuntime.registerNativeProvider(faux.provider);
	const createRt = async ({ cwd, sessionManager }) => {
		const services = await host.createAgentSessionServices({
			cwd,
			agentDir,
			modelRuntime,
			resourceLoaderOptions: {
				additionalExtensionPaths: [orderExt],
				noSkills: true,
			},
		});
		const created = await host.createAgentSessionFromServices({
			services,
			sessionManager,
			model: modelRuntime.getModel("faux", faux.getModel().id),
		});
		await created.session.bindExtensions({ onError: (e) => console.error("EXT", e) });
		return {
			session: created.session,
			services,
			diagnostics: created.diagnostics,
			modelFallbackMessage: created.modelFallbackMessage,
		};
	};
	const runtime = await host.createAgentSessionRuntime(createRt, {
		cwd: proj,
		agentDir,
		sessionManager: host.SessionManager.create(proj, sessions),
	});
	await runtime.session.prompt("hello");
	const firstFile = runtime.session.sessionFile;
	await runtime.session.reload();
	await runtime.newSession();
	if (firstFile && fs.existsSync(firstFile)) {
		await runtime.switchSession(firstFile);
	}
	await runtime.dispose();
	console.log(JSON.stringify({ case: CASE, order: globalThis.__piOrder }));
	process.exit(0);
}

if (CASE === "update" || CASE === "reload-alone") {
	const proj = makeProject("proj", makeConfig());
	process.env.SCRIPTED_LSP_CONTROL = path.join(proj, "control.json");
	const A = await openSession(proj, []);
	if (CASE === "update") {
		const marker = path.join(root, "updated-core-marker");
		fs.appendFileSync(
			path.join(installPkg, "dist/core.cjs"),
			`\nrequire("node:fs").writeFileSync(${JSON.stringify(marker)}, "");\n`,
		);
		await A.session.reload();
		await new Promise((r) => setTimeout(r, 200));
		console.log(
			JSON.stringify({ case: CASE, marker: fs.existsSync(marker), boots: boots() }),
		);
	} else {
		await A.session.reload();
		await new Promise((r) => setTimeout(r, 200));
		console.log(JSON.stringify({ case: CASE, boots: boots() }));
	}
	await new Promise((r) => setTimeout(r, 150));
	A.session.dispose?.();
	process.exit(0);
}

if (CASE === "reload-config") {
	const proj = makeProject("proj", makeConfig({ disabledServers: ["typescript"] }));
	writeControl(proj, {
		push: false,
		delayMs: 0,
		items: [{ severity: 1, message: "RELOADCONFIG" }],
	});
	process.env.SCRIPTED_LSP_CONTROL = path.join(proj, "control.json");
	const A = await openSession(proj, [
		write(path.join(proj, "a.ts"), "export const a = 1;\n"),
		diag,
		write(path.join(proj, "a.ts"), "export const a = 2;\n"),
		diag,
	]);
	await A.session.prompt("a1");
	await A.session.prompt("a2");
	const before = diagnosticLines(A.requests)[0] ?? "";
	writeProjectConfig(proj, makeConfig({ disabledServers: [] }));
	await A.session.reload();
	await A.session.prompt("a3");
	await A.session.prompt("a4");
	const after = diagnosticLines(A.requests).at(-1) ?? "";
	await new Promise((r) => setTimeout(r, 200));
	console.log(
		JSON.stringify({
			case: CASE,
			before,
			after,
			afterHasFinding: JSON.stringify(A.requests.at(-1)).includes("RELOADCONFIG"),
			boots: boots(),
		}),
	);
	await new Promise((r) => setTimeout(r, 150));
	A.session.dispose?.();
	process.exit(0);
}

if (CASE === "reload-failed-server") {
	const proj = makeProject("proj", makeConfig());
	writeControl(proj, {
		push: false,
		items: [{ severity: 1, message: "FIXED100" }],
		exitOnInit: true,
	});
	process.env.SCRIPTED_LSP_CONTROL = path.join(proj, "control.json");
	const A = await openSession(proj, [
		write(path.join(proj, "a.ts"), "export const a = 1;\n"),
		diag,
		write(path.join(proj, "a.ts"), "export const a = 2;\n"),
		diag,
	]);
	await A.session.prompt("a1");
	await A.session.prompt("a2");
	const before = diagnosticLines(A.requests).at(-1) ?? "";
	writeControl(proj, {
		push: false,
		delayMs: 0,
		items: [{ severity: 1, message: "FIXED100" }],
	});
	await A.session.reload();
	await A.session.prompt("a3");
	await A.session.prompt("a4");
	const after = diagnosticLines(A.requests).at(-1) ?? "";
	await new Promise((r) => setTimeout(r, 200));
	console.log(
		JSON.stringify({
			case: CASE,
			before,
			after,
			afterHasFinding: JSON.stringify(A.requests.at(-1)).includes("FIXED100"),
			boots: boots(),
		}),
	);
	await new Promise((r) => setTimeout(r, 150));
	A.session.dispose?.();
	process.exit(0);
}

if (CASE === "reload-tool-installed") {
	const binDir = path.join(root, "bin");
	fs.mkdirSync(binDir, { recursive: true });
	const toolCommand =
		process.platform === "win32"
			? path.join(binDir, "fake-lsp-tool-6905.cmd")
			: path.join(binDir, "fake-lsp-tool-6905");
	const proj = makeProject("proj", {
		serverOverrides: { typescript: { command: toolCommand } },
		warmFiles: ["no-such.ts"],
		disabledServers: [],
	});
	writeControl(proj, {
		push: false,
		delayMs: 0,
		items: [{ severity: 1, message: "TOOLINSTALLED" }],
	});
	process.env.SCRIPTED_LSP_CONTROL = path.join(proj, "control.json");
	const A = await openSession(proj, [
		write(path.join(proj, "a.ts"), "export const a = 1;\n"),
		diag,
		write(path.join(proj, "a.ts"), "export const a = 2;\n"),
		diag,
	]);
	await A.session.prompt("a1");
	await A.session.prompt("a2");
	const before = diagnosticLines(A.requests).at(-1) ?? "";
	if (process.platform === "win32") {
		fs.writeFileSync(
			toolCommand,
			`@"${process.execPath}" "${scriptedServer}" %*\r\n`,
		);
	} else {
		fs.writeFileSync(
			toolCommand,
			`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptedServer)} "$@"\n`,
			{ mode: 0o755 },
		);
	}
	await A.session.reload();
	await A.session.prompt("a3");
	await A.session.prompt("a4");
	const after = diagnosticLines(A.requests).at(-1) ?? "";
	await new Promise((r) => setTimeout(r, 200));
	console.log(
		JSON.stringify({
			case: CASE,
			before,
			after,
			afterHasFinding: JSON.stringify(A.requests.at(-1)).includes("TOOLINSTALLED"),
			boots: boots(),
		}),
	);
	await new Promise((r) => setTimeout(r, 150));
	A.session.dispose?.();
	process.exit(0);
}

if (CASE === "reload-f1-biome") {
	// F1: a lone /reload after installing Biome formats the next write. What
	// says the "missing" answers of the old core are gone is the second boot:
	// each core holds its own, and the formatter looks Biome up by itself.
	const binDir = path.join(root, "bin");
	fs.mkdirSync(binDir, { recursive: true });
	const proj = makeProject("proj", { disabledServers: ["typescript"] });
	fs.writeFileSync(path.join(proj, "biome.json"), "{}\n");
	const target = path.join(proj, "a.ts");
	const A = await openSession(
		proj,
		[
			write(target, "export const a=1;\n"),
			write(target, "export const b=2;\n"),
		],
		{ extraFlags: [["no-autoformat", false]] },
	);
	await A.session.prompt("w1");
	const beforeFormatted = fs.readFileSync(target, "utf8").includes("BIOME_FORMATTED");
	const fakeBiome =
		process.platform === "win32"
			? path.join(binDir, "biome.cmd")
			: path.join(binDir, "biome");
	if (process.platform === "win32") {
		fs.writeFileSync(
			fakeBiome,
			`@echo off\r\nif "%1"=="--version" (echo Version: 1.9.4 & exit /b 0)\r\n"${process.execPath}" -e "const fs=require('fs'),f=process.argv.at(-1);if(fs.existsSync(f))fs.appendFileSync(f,'// BIOME_FORMATTED\\n');" %*\r\n`,
		);
	} else {
		fs.writeFileSync(
			fakeBiome,
			`#!/bin/sh\nif [ "$1" = "--version" ]; then echo "Version: 1.9.4"; exit 0; fi\nfor arg in "$@"; do last="$arg"; done\nif [ -f "$last" ]; then echo "// BIOME_FORMATTED" >> "$last"; fi\nexit 0\n`,
			{ mode: 0o755 },
		);
	}
	await A.session.reload();
	await A.session.prompt("w2");
	const afterFormatted = fs.readFileSync(target, "utf8").includes("BIOME_FORMATTED");
	console.log(
		JSON.stringify({
			case: CASE,
			beforeFormatted,
			afterFormatted,
			boots: boots(),
		}),
	);
	await new Promise((r) => setTimeout(r, 150));
	A.session.dispose?.();
	process.exit(0);
}

if (CASE === "reload-f2-jdk") {
	// F2: resolveJavaRuntimeEnv() memoizes null when no JDK is installed; a lone
	// /reload loads a fresh core that discovers a JDK installed in $HOME/.jdks.
	// Its version is above any the machine has: the highest one wins.
	const binDir = path.join(root, "bin");
	fs.mkdirSync(binDir, { recursive: true });
	const envOut = path.join(root, "jdtls-env.txt");
	const fakeJdtls =
		process.platform === "win32"
			? path.join(binDir, "fake-jdtls.cmd")
			: path.join(binDir, "fake-jdtls");
	if (process.platform === "win32") {
		fs.writeFileSync(
			fakeJdtls,
			`@echo JAVA_HOME=%JAVA_HOME%> "${envOut}"\r\n@"${process.execPath}" "${scriptedServer}" %*\r\n`,
		);
	} else {
		fs.writeFileSync(
			fakeJdtls,
			`#!/bin/sh\necho "JAVA_HOME=$JAVA_HOME" > ${JSON.stringify(envOut)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptedServer)} "$@"\n`,
			{ mode: 0o755 },
		);
	}
	delete process.env.JAVA_HOME;
	process.env.JDTLS_PATH = fakeJdtls;
	const proj = makeProject("proj", { warmFiles: ["no-such.java"] });
	fs.writeFileSync(path.join(proj, "pom.xml"), "<project></project>\n");
	process.chdir(proj);
	writeControl(proj, {
		push: false,
		delayMs: 0,
		items: [{ severity: 1, message: "JDTLS6905" }],
	});
	process.env.SCRIPTED_LSP_CONTROL = path.join(proj, "control.json");
	const target = path.join(proj, "Main.java");
	const A = await openSession(proj, [
		write(target, "class Main {}\n"),
		diag,
		write(target, "class Main { int x; }\n"),
		diag,
	]);
	await A.session.prompt("j1");
	await A.session.prompt("j2");
	const beforeEnv = fs.existsSync(envOut) ? fs.readFileSync(envOut, "utf8").trim() : "";
	const jdkBin = path.join(userhome, ".jdks", "jdk-99", "bin");
	fs.mkdirSync(jdkBin, { recursive: true });
	const javaBin =
		process.platform === "win32"
			? path.join(jdkBin, "java.exe")
			: path.join(jdkBin, "java");
	fs.writeFileSync(javaBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	fs.rmSync(envOut, { force: true });
	await A.session.reload();
	await A.session.prompt("j3");
	await A.session.prompt("j4");
	const afterEnv = fs.existsSync(envOut) ? fs.readFileSync(envOut, "utf8").trim() : "";
	console.log(
		JSON.stringify({
			case: CASE,
			beforeEnv,
			afterEnv,
			afterHasJavaHome: afterEnv.includes("jdk-99"),
			boots: boots(),
		}),
	);
	await new Promise((r) => setTimeout(r, 150));
	A.session.dispose?.();
	process.exit(0);
}

throw new Error(`unknown case ${CASE}`);
