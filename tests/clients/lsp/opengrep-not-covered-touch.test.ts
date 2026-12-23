/**
 * #6506 (#6512 F2): a file opengrep scanned and said nothing about (ignored,
 * or targeted by no rule) is not a coverage gap. It read "silent, findings
 * arrive at turn end" on every edit.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../clients/project-trust.js";
import {
	cleanupTestEnvironmentsDrained,
	setupTestEnvironment,
} from "../test-utils.js";

const fakeServer = fileURLToPath(
	new URL("../../fixtures/fake-lsp-server.mjs", import.meta.url),
);
const prefix = "pi-lens-6506-not-covered-";

describe("a file the scanner does not cover (#6506)", () => {
	let root: string;
	let service: any;
	const savedInstall = process.env.PI_LENS_DISABLE_LSP_INSTALL;
	const savedHome = process.env.PI_LENS_HOME;

	beforeAll(async () => {
		process.env.PI_LENS_DISABLE_LSP_INSTALL = "1";
		setProjectTrustState("trusted");
		root = fs.realpathSync(setupTestEnvironment(prefix).tmpDir);
		// The test default sits inside this checkout, and below a git
		// repository an unpublished scan is a missing answer.
		process.env.PI_LENS_HOME = setupTestEnvironment(prefix, {
			rootMarker: false,
		}).tmpDir;
		fs.mkdirSync(path.join(root, ".pi-lens"), { recursive: true });
		fs.writeFileSync(
			path.join(root, ".pi-lens", "lsp.json"),
			JSON.stringify({
				serverOverrides: {
					python: {
						command: [process.execPath, fakeServer],
						env: { FAKE_LSP_RESPOND_PULL_WITH: "empty" },
					},
					// Rules load, the folder scan runs and publishes nothing.
					opengrep: {
						command: [process.execPath, fakeServer],
						env: {
							FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
							FAKE_LSP_FOLDER_SCAN: "1",
							FAKE_LSP_PUBLISH_SEQUENCE: "refreshed",
						},
					},
				},
				disabledServers: ["ast-grep", "typos", "zizmor"],
			}),
		);
		const config = await import("../../../clients/lsp/config.js");
		await config.initLSPConfig(root);
		const lsp = await import("../../../clients/lsp/index.js");
		service = lsp.getLSPService();
		resetDegradationLedger();
	});

	afterAll(async () => {
		await cleanupTestEnvironmentsDrained(prefix, {
			beforeDrain: async () => {
				await service?.shutdown();
			},
		});
		resetProjectTrust();
		if (savedHome === undefined) delete process.env.PI_LENS_HOME;
		else process.env.PI_LENS_HOME = savedHome;
		if (savedInstall === undefined)
			delete process.env.PI_LENS_DISABLE_LSP_INSTALL;
		else process.env.PI_LENS_DISABLE_LSP_INSTALL = savedInstall;
	});

	it("is confirmed, promises nothing for turn end and records no gap", async () => {
		const file = path.join(root, "probe.py");
		fs.writeFileSync(file, "import os\n");
		for (const content of ["import os\n", "import sys\n"]) {
			fs.writeFileSync(file, content);
			const touched = await service.touchFile(file, content, {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: "with-auxiliary",
				auxiliaryServerIds: ["opengrep"],
				maxClientWaitMs: 5_000,
				maxDiagnosticsWaitMs: 3_000,
				source: "test-6506",
			});
			expect(touched.unconfirmedServerIds).toBeUndefined();
			expect(touched.deferredServerIds).toBeUndefined();
			expect(touched.confirmation).toBe("confirmed");
		}
		expect(
			getDegradationSummary().find(
				(entry) => entry.kind === "lsp-scanner-coverage-gap",
			),
		).toBeUndefined();
	}, 45_000);
});
