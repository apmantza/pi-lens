// The real silence measurement over a real stdio child (#5960 r2). Run by
// tests/scripts/probe-silence-live-touch.test.ts under a scratch PI_LENS_HOME
// with the extension log live, so the publish trace is the production sink,
// not a double. Prints one line: the row `createProbeFixture` produced.
//
// argv: <repoRoot> <scratchRoot> <serverEnvJson>
// The scratch root holds `fixture/note.md` and a `.pi-lens/lsp.json` that
// points the markdown primary (`marksman`) at the shared fake server.
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const [repoRoot, scratch, serverEnvJson] = process.argv.slice(2);
const load = (rel) => import(pathToFileURL(path.join(repoRoot, rel)).href);

const fakeServer = path.join(
	repoRoot,
	"tests",
	"fixtures",
	"fake-lsp-server.mjs",
);
const fixtureDir = path.join(scratch, "fixture");
fs.mkdirSync(path.join(fixtureDir, ".pi-lens"), { recursive: true });
fs.writeFileSync(path.join(fixtureDir, "note.md"), "# t\n[[nope]] ERROR\n");
fs.writeFileSync(
	path.join(fixtureDir, ".pi-lens", "lsp.json"),
	JSON.stringify({
		serverOverrides: {
			marksman: {
				command: [process.execPath, fakeServer],
				env: {
					FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
					FAKE_LSP_PUBLISH_ON_CHANGE: "changes",
					...JSON.parse(serverEnvJson),
				},
			},
		},
		disabledServers: ["ast-grep", "opengrep", "zizmor", "typos"],
	}),
);

const { adoptFixtureProjectTrust, bootstrapFixtureWorkspace } = await load(
	"scripts/lib/lsp-fixture-workspace.mjs",
);
const { createPublishTraceDrainer } = await load("scripts/lib/clean-signal.mjs");
const { createProbeFixture } = await load("scripts/lib/probe-fixture.mjs");
const { getServersForFileWithConfig, initLSPConfig } = await load(
	"dist/clients/lsp/config.js",
);
const { getLSPService } = await load("dist/clients/lsp/index.js");
const { normalizeMapKey } = await load("dist/clients/path-utils.js");
const { flushAllNdjsonWriters } = await load("dist/clients/ndjson-logger.js");

await adoptFixtureProjectTrust({ repoRoot });

const logPath = path.join(process.env.PI_LENS_HOME, "extension.log");
const pubLogSize = () => {
	try {
		return fs.statSync(logPath).size;
	} catch {
		return 0;
	}
};
const drainPublishTrace = createPublishTraceDrainer({
	documentPathKey: normalizeMapKey,
	readLog(offset) {
		const size = pubLogSize();
		if (size === offset) return { size, read: () => null };
		return {
			size,
			read(start) {
				const fd = fs.openSync(logPath, "r");
				try {
					const buf = Buffer.alloc(size - start);
					const bytesRead = fs.readSync(fd, buf, 0, buf.length, start);
					return {
						chunk: buf.subarray(0, bytesRead).toString("utf8"),
						bytesRead,
					};
				} finally {
					fs.closeSync(fd);
				}
			},
		};
	},
});

const lsp = getLSPService();
// Observation only: each production touch's own verdict, for the test to read.
const touches = [];
const realTouch = lsp.touchFile.bind(lsp);
lsp.touchFile = async (file, content, options) => {
	const result = await realTouch(file, content, options);
	touches.push({
		file: path.basename(path.dirname(file)) + "/" + path.basename(file),
		inconclusive: result?.inconclusive,
		reason: result?.inconclusiveReason,
	});
	return result;
};
const probeFixture = createProbeFixture({
	lsp,
	repoRoot: scratch,
	install: false,
	initLSPConfig,
	getServersForFileWithConfig,
	bootstrapFixtureWorkspace,
	drainPublishTrace,
	flushPublishTrace: flushAllNdjsonWriters,
	pubLogSize,
	sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
});
const row = {
	lang: "markdown",
	behavior: "unknown",
	tier: 0,
	tierLabel: "",
	mode: "?",
	detail: "",
	firstPublish: "unknown",
	cleanFixture: false,
};
// The scratch root is the test's own contained directory; one workspace in it.
const dst = path.join(scratch, "workspace");
fs.mkdirSync(dst, { recursive: true });
try {
	await probeFixture(
		{
			lang: "markdown",
			file: "note.md",
			dir: "fixture",
			serverHint: "marksman",
			kit: { cleanText: "# fine\n" },
		},
		dst,
		row,
	);
	process.stdout.write("ROW " + JSON.stringify({ ...row, touches }) + "\n");
} finally {
	await lsp.shutdown();
}
process.exit(0);
