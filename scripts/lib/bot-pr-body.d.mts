// Type declarations for bot-pr-body.mjs (untyped .mjs imported from .ts tests).

export interface BotPrBody {
	summary: readonly string[];
	refs: readonly number[];
	remaining?: { issue: number; text: string };
	notes: readonly string[];
	outline: readonly string[];
	tests: readonly string[];
	classSweep: readonly string[];
	observability: readonly string[];
	foldCheck: readonly string[];
	trailer?: readonly string[];
}

export function renderBotPrBody(body: BotPrBody): string;
