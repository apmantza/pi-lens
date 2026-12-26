import * as fs from "node:fs";
import {
	AUXILIARY_LSP_PROFILES,
	enabledAuxiliaryLspServerIds,
} from "../../clients/dispatch/auxiliary-lsp.js";

const specifier = "../../scripts/lib/drive-edit.mjs";
const { createEditDriver } = (await import(specifier)) as {
	createEditDriver: (
		seams: unknown,
	) => (...args: unknown[]) => Promise<unknown>;
};

/**
 * The nightly edit driver over an `LSPService` double, for cells whose test
 * scripts `touchFile`: the post-write sync and the dispatcher are inert, and
 * the runner is one touch in the runner's shape. `smoke-tools-self-test` and
 * `drive-edit` run the real ones.
 */
const traceSource = (args: unknown[]) =>
	(args[2] as { traceSource?: string } | undefined)?.traceSource;

export function editDriverDouble(
	lsp: () => unknown,
	/** The latency rows a lane reads around its own calls (#6627). */
	laneRows: () => unknown[] = () => [],
) {
	const driveEdit = (...args: unknown[]) => {
		const service = lsp() as {
			touchFile: (...touch: unknown[]) => Promise<unknown>;
		};
		return createEditDriver({
			lsp: service,
			resyncLspFile: async () => {},
			createDispatchContext: (filePath: string, cwd: string, pi: unknown) => ({
				filePath,
				cwd,
				pi,
			}),
			lspRunner: {
				run: async (ctx: {
					filePath: string;
					pi: { getFlag: (flag: string) => unknown };
				}) => {
					const auxiliaryServerIds = enabledAuxiliaryLspServerIds(
						(flag) => ctx.pi.getFlag(flag) as boolean | undefined,
						ctx.filePath,
					);
					return service.touchFile(
						ctx.filePath,
						fs.readFileSync(ctx.filePath, "utf8"),
						{
							diagnostics: "document",
							collectDiagnostics: true,
							clientScope:
								auxiliaryServerIds.length > 0 ? "with-auxiliary" : "primary",
							auxiliaryServerIds,
							source: "dispatch-lsp-runner",
							saved: true,
						},
					);
				},
			},
			FactStore: class {},
			// The rows a real touch logs: one, naming the touch, with no auxiliary
			// wait, so the primary's time is the edit's own.
			rows: {
				mark: async () => 0,
				since: async () => [
					{
						phase: "lsp_touch_file",
						durationMs: 0,
						metadata: {
							source: traceSource(args) ?? "dispatch-lsp-runner",
							clientScope: "primary",
							serverIds: [],
						},
					},
				],
			},
			profiles: AUXILIARY_LSP_PROFILES,
		})(...args);
	};
	return Object.assign(driveEdit, {
		rows: { mark: async () => 0, since: async () => laneRows() },
		auxiliaryIds: new Set(AUXILIARY_LSP_PROFILES.map((p) => p.serverId)),
	});
}
