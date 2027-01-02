// Drives the installed pi-lens package through pi's real SDK in one Node
// process, for tests/real-harness/one-core-6905.test.ts (#6905).
import fs from "node:fs";
import path from "node:path";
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
	PI_LENS_TEST_MODE: "0",
	PI_OFFLINE: "1",
});
delete process.env.PI_SUBAGENT_CHILD;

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

function makeProject(name, config) {
	const dir = path.join(root, name);
	fs.mkdirSync(path.join(dir, ".pi-lens"), { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), '{"name":"p","version":"1.0.0","type":"module"}\n');
	const lspPath = path.join(dir, ".pi-lens/lsp.json");
	fs.writeFileSync(lspPath, JSON.stringify(config));
	fs.copyFileSync(lspPath, path.join(pihome, "lsp.json"));
	return dir;
}
function makeConfig(extra = {}) {
	return {
		serverOverrides: { typescript: { command: [process.execPath, scriptedServer] } },
		warmFiles: ["no-such.ts"],
		...extra,
	};
}
function writeProjectConfig(proj, config) {
	fs.writeFileSync(path.join(proj, ".pi-lens/lsp.json"), JSON.stringify(config));
	fs.copyFileSync(
		path.join(proj, ".pi-lens/lsp.json"),
		path.join(pihome, "lsp.json"),
	);
}
function writeControl(proj, value) {
	fs.writeFileSync(path.join(proj, "control.json"), JSON.stringify(value));
}
async function openSession(cwd, calls, entry = packageEntry) {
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
		]),
		resourceLoaderOptions: {
			additionalExtensionPaths: [entry],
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
	const A = await openSession(proj, [write(path.join(proj, "a.ts"), "export const a = 1;\n")]);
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
	console.log(
		JSON.stringify({
			case: CASE,
			early,
			lateText,
			lateMarker: JSON.stringify(B.requests.at(-1)).includes("LATE6905"),
			boots: boots(),
		}),
	);
	await new Promise((r) => setTimeout(r, 150));
	A.session.dispose?.();
	B.session.dispose?.();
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
	writeControl(proj, ({
	push: false,
	items: [{
		severity: 1,
		message: 'FIXED100'
	}],
	exitOnInit: true
}));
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

throw new Error(`unknown case ${CASE}`);
