// flake-shape: in-process-mock — the analyzer clients spawn real tools; the shared bootstrapSeamMock doubles them.
/**
 * #6591: `lens_diagnostics mode=full` with `analysisRoot` on another checkout
 * removed this project's stored findings of a runner that states no file list.
 *
 * Driven through the real tool, the real `fetchFreshProjectDiagnostics` and the
 * real widget store; only the analyzer clients, the process boundary, are
 * doubled. No existing file joins the fetch and the tool: `lens-diagnostics`
 * mocks the fetch.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../support/trusted-project.js";

const { loadClients } = vi.hoisted(() => ({ loadClients: vi.fn() }));
vi.mock("../../clients/bootstrap.js", async () => {
	const { bootstrapSeamMock } = await import("../support/bootstrap-mock.js");
	return bootstrapSeamMock(loadClients);
});

import {
	clearWidgetState,
	recordDiagnostics,
} from "../../clients/widget-state.js";
import { createLensDiagnosticsTool } from "../../tools/lens-diagnostics.js";
import { setupTestEnvironment } from "../clients/test-utils.js";

const off = { ensureAvailable: async () => false };

/** knip parsed a clean report; every other analyzer is unavailable. */
const clients = {
	knipClient: {
		analyze: async () => ({
			success: true,
			analyzed: true,
			issues: [],
			unusedExports: [],
			unusedFiles: [],
			unusedDeps: [],
			unlistedDeps: [],
			summary: "ok",
		}),
	},
	jscpdClient: off,
	depChecker: off,
	govulncheckClient: off,
	gitleaksClient: off,
	trivyClient: off,
	opengrepClient: off,
	deadCodeClients: [],
};

describe("mode=full retires only what the scanned root contains (#6591)", () => {
	let env: ReturnType<typeof setupTestEnvironment>;
	let project: string;
	let nested: string;
	let other: string;

	function store(file: string, message: string): void {
		fs.writeFileSync(file, "export const a = 1;\n");
		recordDiagnostics(file, [
			{
				tool: "knip",
				rule: "knip:export",
				message,
				line: 1,
				severity: "warning",
				semantic: "warning",
			},
		]);
	}

	async function report(analysisRoot: string): Promise<string> {
		const tool = createLensDiagnosticsTool(
			{ readCache: () => undefined, writeCache: () => {} } as never,
			() => project,
			() => ({ runWorkspaceDiagnostics: async () => [] }) as never,
		);
		const result = await tool.execute(
			"1",
			{ mode: "full", refreshRunners: "cached", analysisRoot },
			new AbortController().signal,
			null as never,
			{ cwd: project } as never,
		);
		return String((result.content[0] as { text: string }).text);
	}

	beforeEach(() => {
		clearWidgetState();
		loadClients.mockResolvedValue(clients);
		env = setupTestEnvironment("pi-lens-analysis-root-");
		const base = fs.realpathSync(env.tmpDir);
		// An explicit analysis root must lie below the home directory.
		vi.stubEnv("HOME", base);
		vi.stubEnv("USERPROFILE", base);
		project = path.join(base, "project");
		nested = path.join(project, "worktree");
		other = path.join(base, "other");
		for (const dir of [nested, other]) fs.mkdirSync(dir, { recursive: true });
		store(path.join(project, "mine.ts"), "FINDING OF THE PROJECT");
		store(path.join(nested, "theirs.ts"), "FINDING OF THE WORKTREE");
	});
	afterEach(() => {
		clearWidgetState();
		vi.unstubAllEnvs();
		env.cleanup();
	});

	it("keeps the project's findings when another checkout is scanned", async () => {
		const text = await report(other);
		expect(text).toContain("FINDING OF THE PROJECT");
		expect(text).toContain("FINDING OF THE WORKTREE");
	});

	it("retires only the nested worktree's findings when it is scanned", async () => {
		const text = await report(nested);
		expect(text).toContain("FINDING OF THE PROJECT");
		expect(text).not.toContain("FINDING OF THE WORKTREE");
	});

	it("retires under a root that is a link to the project", async () => {
		const link = path.join(path.dirname(project), "link");
		fs.symlinkSync(project, link, "junction");
		const text = await report(link);
		expect(text).not.toContain("FINDING OF THE PROJECT");
		expect(text).not.toContain("FINDING OF THE WORKTREE");
	});
});
