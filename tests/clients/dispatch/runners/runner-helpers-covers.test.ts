/**
 * #3968 — the `covers` field path of the runner-coverage seam.
 *
 * `LSPServerInfo.covers` is the CONFIG-declared channel (`lsp.servers.<id>.covers`);
 * its config-side producer is the stacked PR. This file pins the SEAM half
 * now so the field cannot silently stop being read: the mock stands in for
 * the registered-server projection exactly once, carries the shape that
 * producer will emit, and asserts the builtin fact table does NOT mask it.
 * A claim is never a skip on its own: the runner skips only when the claimed
 * server's lane answered (#5410, `covering-lane-answer-5410.test.ts`); the
 * real-pipeline half of the provenance rule is proven over the real
 * registry/config in `shell-dialect-fold.test.ts`'s collision arms.
 *
 * Everything else about the seam (builtin facts, no-lsp, primary selection)
 * is covered over the real registry and real config in
 * `runner-helpers.test.ts` — this file must never widen to assert those.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { _setServersForFileForTests } from "../../../../clients/lsp/config.js";

const { getServersForFileWithConfig } = vi.hoisted(() => ({
	getServersForFileWithConfig: vi.fn(),
}));

async function seam() {
	const { lspPrimaryCoversFile } =
		await import("../../../../clients/dispatch/runners/utils/runner-helpers.js");
	return lspPrimaryCoversFile;
}

describe("runner coverage seam — config-declared covers field path (#3968)", () => {
	it("honors a primary's own covers declaration over the builtin facts table", async () => {
		// The shape the stacked PR's config channel will produce: a custom
		// `shuck2` server claiming the shellcheck runner without any builtin
		// fact row.
		getServersForFileWithConfig.mockReturnValue([
			{
				id: "shuck2",
				role: "language",
				covers: ["shellcheck"],
			},
		]);
		const lspPrimaryCoversFile = await seam();
		const cover = lspPrimaryCoversFile(
			{ filePath: "/proj/x.zsh", pi: { getFlag: () => false } } as never,
			"shellcheck",
		);
		// No builtin fact: the row's own declaration is the claim.
		expect(cover).toEqual({ serverId: "shuck2", claimSource: "declared" });
	});

	it("a covers declaration naming a different runner never matches", async () => {
		getServersForFileWithConfig.mockReturnValue([
			{
				id: "shuck2",
				role: "language",
				covers: ["shellcheck"],
			},
		]);
		const lspPrimaryCoversFile = await seam();
		expect(
			lspPrimaryCoversFile(
				{ filePath: "/proj/x.zsh", pi: { getFlag: () => false } } as never,
				"taplo",
			),
		).toBeUndefined();
	});

	it("an entry with covers undefined (still builtin-shaped) never matches on its own", async () => {
		// bash has a BUILTIN fact, but a row WITHOUT one and WITHOUT covers —
		// e.g. python — must not answer true for any runner id.
		getServersForFileWithConfig.mockReturnValue([
			{ id: "python", role: "language" },
		]);
		const lspPrimaryCoversFile = await seam();
		expect(
			lspPrimaryCoversFile(
				{ filePath: "/proj/x.py", pi: { getFlag: () => false } } as never,
				"shellcheck",
			),
		).toBeUndefined();
	});
});

describe("runner coverage seam — claim provenance by row, never by id (#3968 F2)", () => {
	it("a custom row colliding with a builtin id never consults the builtin facts table (bash)", async () => {
		// The F2 defect shape: `lsp.servers.bash` registers a custom overlay
		// whose id collides with the builtin bash row. The builtin fact
		// (bash→shellcheck, gated on `bash-language-server`) belongs to the
		// BUILTIN row only — an id lookup would inherit a claim the declared
		// server never made and silently drop the shellcheck lane.
		getServersForFileWithConfig.mockReturnValue([
			{ id: "bash", custom: true, command: "my-shell-lsp", role: "language" },
		]);
		const lspPrimaryCoversFile = await seam();
		expect(
			lspPrimaryCoversFile(
				{ filePath: "/proj/x.zsh", pi: { getFlag: () => false } } as never,
				"shellcheck",
			),
		).toBeUndefined();
	});

	it("a custom row colliding with a builtin id never consults the builtin facts table (toml)", async () => {
		// Same provenance rule on the other fact-bearing id: the toml→taplo
		// fact must not transfer to a custom overlay of id `toml`.
		getServersForFileWithConfig.mockReturnValue([
			{ id: "toml", custom: true, command: "my-toml-lsp", role: "language" },
		]);
		const lspPrimaryCoversFile = await seam();
		expect(
			lspPrimaryCoversFile(
				{
					filePath: "/proj/config.toml",
					pi: { getFlag: () => false },
				} as never,
				"taplo",
			),
		).toBeUndefined();
	});

	it("a custom row on a non-colliding id with no covers makes no claim", async () => {
		getServersForFileWithConfig.mockReturnValue([
			{
				id: "zshz",
				custom: true,
				command: "zsh-language-server",
				role: "language",
			},
		]);
		const lspPrimaryCoversFile = await seam();
		expect(
			lspPrimaryCoversFile(
				{ filePath: "/proj/x.zsh", pi: { getFlag: () => false } } as never,
				"shellcheck",
			),
		).toBeUndefined();
	});

	it("a custom row's declared covers claim carries claimSource 'declared'", async () => {
		// #5410: the claim names no binary to probe. Whether the custom server
		// runs is read from its lane's answer, so a config typo leaves the lane
		// silent and the CLI runner runs.
		getServersForFileWithConfig.mockReturnValue([
			{
				id: "bash",
				custom: true,
				command: "my-shell-lsp",
				covers: ["shellcheck"],
				role: "language",
			},
		]);
		const lspPrimaryCoversFile = await seam();
		const cover = lspPrimaryCoversFile(
			{ filePath: "/proj/x.zsh", pi: { getFlag: () => false } } as never,
			"shellcheck",
		);
		expect(cover).toEqual({ serverId: "bash", claimSource: "declared" });
	});

	it("a declared claim on a non-colliding id carries claimSource 'declared' too", async () => {
		getServersForFileWithConfig.mockReturnValue([
			{
				id: "zshz",
				custom: true,
				command: "zsh-language-server",
				covers: ["shellcheck"],
				role: "language",
			},
		]);
		const lspPrimaryCoversFile = await seam();
		const cover = lspPrimaryCoversFile(
			{ filePath: "/proj/x.zsh", pi: { getFlag: () => false } } as never,
			"shellcheck",
		);
		expect(cover).toEqual({ serverId: "zshz", claimSource: "declared" });
	});

	it("a custom claim without the command projection still claims (older released writer shape)", async () => {
		// #5410: the claim used to need the command to name a PATH probe. It
		// now needs nothing: the runner skips only when the server's lane
		// answered, and a server pi-lens cannot start answers nothing.
		getServersForFileWithConfig.mockReturnValue([
			{ id: "zshz", custom: true, covers: ["shellcheck"], role: "language" },
		]);
		const lspPrimaryCoversFile = await seam();
		expect(
			lspPrimaryCoversFile(
				{ filePath: "/proj/x.zsh", pi: { getFlag: () => false } } as never,
				"shellcheck",
			),
		).toEqual({ serverId: "zshz", claimSource: "declared" });
	});

	it("an empty covers array on a custom row carries no claim", async () => {
		getServersForFileWithConfig.mockReturnValue([
			{
				id: "bash",
				custom: true,
				command: "my-shell-lsp",
				covers: [],
				role: "language",
			},
		]);
		const lspPrimaryCoversFile = await seam();
		expect(
			lspPrimaryCoversFile(
				{ filePath: "/proj/x.zsh", pi: { getFlag: () => false } } as never,
				"shellcheck",
			),
		).toBeUndefined();
	});

	it("a builtin-shaped row at a fact-bearing id reads the builtin fact and claimSource 'builtin-fact'", async () => {
		// The provenance rule is symmetric: a NON-custom row keeps the builtin
		// facts — the F2 change must not starve the real bash LSP's shellcheck
		// deferral (the PR-2 red-first witness).
		getServersForFileWithConfig.mockReturnValue([
			{ id: "bash", role: "language" },
		]);
		const lspPrimaryCoversFile = await seam();
		const cover = lspPrimaryCoversFile(
			{ filePath: "/proj/deploy.sh", pi: { getFlag: () => false } } as never,
			"shellcheck",
		);
		expect(cover).toEqual({ serverId: "bash", claimSource: "builtin-fact" });
	});
});

beforeEach(() => {
	_setServersForFileForTests(getServersForFileWithConfig);
});
