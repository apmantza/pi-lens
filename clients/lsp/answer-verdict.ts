/**
 * May a server's answer for one file be read as clean? `lsp_diagnostics`, the
 * per-edit `lsp` runner and the `lens_diagnostics mode=full` sweep ask here
 * (#6758). The sweep asks only about the project: its stale look runs after the
 * loop and covers cached answers, which never come here, and its report names a
 * content-binding mismatch as its own reason.
 */
import { primaryServerId, resolveLspCwdForFile } from "./config.js";
import type { BoundToCurrentDisk } from "./diagnostic-binding.js";
import type { LspRootFallback } from "./server-roots.js";

export type AnswerVerdict = {
	/** `undefined`: findings, and nothing says the read was incomplete. */
	confirmation: "clean" | "unconfirmed" | undefined;
	/** #1095: the answer is bound to bytes that are no longer on disk. */
	boundMismatch: boolean;
	rootFallback: LspRootFallback | undefined;
	staleRisk: boolean;
};

export async function judgeAnswer(
	file: string,
	cwd: string,
	answer: {
		/** What the read itself concluded, before anything below lowers it. */
		confirmation: "clean" | "unconfirmed" | undefined;
		/** The rows the answer carries, from any server. */
		rows: readonly { serverId?: string | undefined }[];
		primaryUnavailable?: boolean;
		boundToCurrentDisk?: BoundToCurrentDisk | undefined;
		/** #4535: see `lookBeforeAnswer`. */
		mayBeStale?: boolean;
	},
): Promise<AnswerVerdict> {
	let { confirmation } = answer;
	// #1095: a result whose content binding demonstrably mismatches disk is
	// demoted, however many diagnostics it carries (the #1092 re-cementing
	// path). "unknown"/true bindings leave the verdict untouched.
	const boundMismatch = answer.boundToCurrentDisk === false;
	if (boundMismatch) confirmation = "unconfirmed";
	// #3750: a server that was given no project analyses nothing. An auxiliary's
	// findings are not its answer, so they do not prove the file either.
	const primaryId = primaryServerId(file);
	const primarySilent =
		confirmation === "clean" ||
		(confirmation === undefined &&
			!answer.rows.some((row) => (row.serverId ?? primaryId) === primaryId));
	let rootFallback: LspRootFallback | undefined;
	if (primarySilent || answer.primaryUnavailable) {
		// The seam that records the `lsp:server-root-fallback` degradation
		// answers this, not a second marker check. Only a server that needs a
		// project is demoted; see `requiresProjectRoot`.
		await resolveLspCwdForFile(file, cwd, (fallback) => {
			if (fallback.requiresProjectRoot) rootFallback = fallback;
		});
	}
	if (rootFallback) confirmation = "unconfirmed";
	// #4535: findings do not prove the answer either: with an auxiliary's alone
	// the primary still read clean, and the primary's own may lack the new one.
	const staleRisk =
		answer.mayBeStale === true && confirmation !== "unconfirmed";
	if (staleRisk) confirmation = "unconfirmed";
	return { confirmation, boundMismatch, rootFallback, staleRisk };
}
