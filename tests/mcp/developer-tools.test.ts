/**
 * The MCP developer tools are off by default (#4835). Recurrence: a default
 * that reaches `tools/list` but not `tools/call` (the old `pilens_rebuild`
 * call exemption), or a refusal that does not say how to turn the tool on.
 * One real stdio server per config, because `tools/list` reads the config of
 * the server's own cwd.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { removeTempDirSync } from "../clients/test-utils.js";
import { McpHarness } from "./harness.js";

const DEVELOPER_TOOLS = ["health", "latency", "rebuild"] as const;

const harnesses: McpHarness[] = [];
const dirs: string[] = [];

async function serverWith(
	config?: Record<string, unknown>,
): Promise<McpHarness> {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-devtools-"));
	dirs.push(cwd);
	if (config)
		fs.writeFileSync(path.join(cwd, ".pi-lens.json"), JSON.stringify(config));
	const mcp = new McpHarness({ cwd });
	harnesses.push(mcp);
	await mcp.request(1, "initialize", {
		protocolVersion: "2025-06-18",
		capabilities: {},
		clientInfo: { name: "developer-tools", version: "1" },
	});
	return mcp;
}

async function listed(mcp: McpHarness): Promise<string[]> {
	const response = await mcp.request(2, "tools/list");
	return (response.result as { tools: { name: string }[] }).tools.map(
		(tool) => tool.name,
	);
}

async function call(mcp: McpHarness, id: number, name: string) {
	const response = await mcp.request(id, "tools/call", { name, arguments: {} });
	const result = response.result as {
		content: { text: string }[];
		isError?: boolean;
	};
	return {
		text: result.content.map((part) => part.text).join("\n"),
		isError: result.isError === true,
	};
}

afterAll(() => {
	for (const mcp of harnesses) mcp.dispose();
	for (const dir of dirs) removeTempDirSync(dir);
});

describe("MCP developer tools", () => {
	it("are not listed without config, and a call names the key that turns each on", async () => {
		const mcp = await serverWith();
		const names = await listed(mcp);
		expect(names).toHaveLength(15);
		for (const [index, tool] of DEVELOPER_TOOLS.entries()) {
			expect(names).not.toContain("pilens_" + tool);
			const answer = await call(mcp, 10 + index, "pilens_" + tool);
			expect(answer.isError).toBe(true);
			expect(answer.text).toContain("Unknown or disabled tool: pilens_" + tool);
			expect(answer.text).toContain("tools." + tool + ".enabled");
		}
	});

	it("effective_config says the default switched them off", async () => {
		const mcp = await serverWith();
		const answer = await call(mcp, 20, "pilens_effective_config");
		expect(answer.text).toContain(
			"Tools off: health (default), latency (default), rebuild (default)",
		);
	});

	it.each(DEVELOPER_TOOLS)(
		"tools.%s.enabled: true lists and runs that tool only",
		async (tool) => {
			const mcp = await serverWith({ tools: { [tool]: { enabled: true } } });
			const names = await listed(mcp);
			expect(names).toContain("pilens_" + tool);
			expect(names).toHaveLength(16);
			// rebuild is not called: it rebuilds this checkout's dist.
			if (tool === "rebuild") return;
			const answer = await call(mcp, 30, "pilens_" + tool);
			expect(answer.isError).toBe(false);
		},
	);
});
