import { describe, expect, it, vi } from "vitest";
import { LSPService } from "../../../clients/lsp/index.js";
import { renderLspBrokenStatusLines } from "../../../clients/lens-engine.js";

describe("LSP circuit-breaker health (#927)", () => {
	it("exposes permanently disabled servers even without a live client", () => {
		const service = new LSPService();
		const key = "typescript:c:/work/project";
		const internal = service as unknown as {
			state: { broken: Map<string, number> };
			clientRegistry: {
				failureCounts: Map<string, number>;
				permanentlyBroken: Set<string>;
			};
		};
		internal.state.broken.set(key, Date.now() + 60_000);
		internal.clientRegistry.failureCounts.set(key, 5);
		internal.clientRegistry.permanentlyBroken.add(key);

		expect(service.getStatus()).toEqual([]);
		const broken = service.getBrokenStatus();
		expect(broken).toEqual([
			{
				serverId: "typescript",
				root: "c:/work/project",
				failures: 5,
				permanentlyBroken: true,
				cooldownUntil: expect.any(Number),
			},
		]);
		expect(renderLspBrokenStatusLines(broken)[0]).toContain(
			"✗ typescript — disabled after 5 failures",
		);
	});

	it("renders temporary cooldowns with their deadline", () => {
		const service = new LSPService();
		const until = Date.parse("2026-07-30T12:00:00.000Z");
		const key = "ruff:/work/project";
		const internal = service as unknown as {
			state: { broken: Map<string, number> };
			clientRegistry: {
				failureCounts: Map<string, number>;
				permanentlyBroken: Set<string>;
			};
		};
		internal.state.broken.set(key, until);
		internal.clientRegistry.failureCounts.set(key, 2);

		const line = renderLspBrokenStatusLines(service.getBrokenStatus())[0];
		expect(line).toContain("ruff — cooling down after 2 failure(s)");
		expect(line).toContain("2026-07-30T12:00:00.000Z");
	});

	it("renders a slow start with its next retry, never disabled", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-30T12:00:00.000Z"));
		try {
			const service = new LSPService();
			const key = "rust:/work/project";
			const internal = service as unknown as {
				state: { broken: Map<string, number> };
				clientRegistry: {
					failureCounts: Map<string, number>;
					permanentlyBroken: Set<string>;
					slowStartKeys: Set<string>;
				};
			};
			internal.state.broken.set(key, Date.now() + 45_000);
			internal.clientRegistry.slowStartKeys.add(key);

			const broken = service.getBrokenStatus();
			expect(broken).toEqual([
				{
					serverId: "rust",
					root: "/work/project",
					failures: 0,
					permanentlyBroken: false,
					cooldownUntil: expect.any(Number),
					slowToStart: true,
				},
			]);
			const line = renderLspBrokenStatusLines(broken)[0];
			expect(line).toContain("rust — slow to start, next try in 45 s");
			expect(line).not.toContain("disabled");
		} finally {
			vi.useRealTimers();
		}
	});
});
