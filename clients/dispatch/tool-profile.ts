export interface ToolProfile {
	dedupPriority: number;
}

const DEFAULT_TOOL_PROFILE: ToolProfile = {
	dedupPriority: 50,
};

const TOOL_PROFILE_MAP: Record<string, ToolProfile> = {
	"tree-sitter:silent-error": { dedupPriority: 200 },
	lsp: { dedupPriority: 120 },
	eslint: { dedupPriority: 110 },
	biome: { dedupPriority: 100 },
	"biome-check-json": { dedupPriority: 100 },
	"tree-sitter": { dedupPriority: 90 },
	"ast-grep-napi": { dedupPriority: 80 },
	"ast-grep": { dedupPriority: 80 },
	"ruff-lint": { dedupPriority: 95 },
	oxlint: { dedupPriority: 95 },
	rubocop: { dedupPriority: 95 },
	"go-vet": { dedupPriority: 95 },
	"golangci-lint": { dedupPriority: 95 },
	"rust-clippy": { dedupPriority: 95 },
	shellcheck: { dedupPriority: 95 },
	opengrep: { dedupPriority: 105 },
	"trivy-config": { dedupPriority: 105 },
};

export function getToolProfile(
	tool: string,
	defectClass?: string,
): ToolProfile {
	const t = tool.toLowerCase();
	if (defectClass === "silent-error" && t === "tree-sitter") {
		return TOOL_PROFILE_MAP["tree-sitter:silent-error"];
	}
	return TOOL_PROFILE_MAP[t] ?? DEFAULT_TOOL_PROFILE;
}
