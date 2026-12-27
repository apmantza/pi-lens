import type {
	LSPOperationSupport,
	LSPWorkspaceDiagnosticsSupport,
} from "../client.js";
import type { LspLaunchVariant } from "../server-traits.js";

/**
 * Capability inventory consumed by incumbent wait policy for attached
 * sessions (#822). This contract is process-neutral and must remain free of
 * session-local state.
 */
export interface LSPCapabilitySnapshot {
	serverId: string;
	root: string;
	customServer?: boolean;
	/** True after this server published diagnostics for any document this session. */
	diagnosticsPublished?: boolean;
	/** True after the session's bounded first-contact wait proved no diagnostics path. */
	diagnosticsUnsupported?: boolean;
	/** #6175: the selected server definition declares it publishes no diagnostics
	 *  (`deviations.noDiagnostics`). Read only after negotiated capabilities show
	 *  no pull provider and no observed publish. */
	noDiagnosticsDeclared?: boolean;
	operationSupport: LSPOperationSupport;
	workspaceDiagnosticsSupport: LSPWorkspaceDiagnosticsSupport;
	/** Commands the server advertised for workspace/executeCommand (the allowlist) */
	advertisedCommands: string[];
	/** Top-level keys of the raw ServerCapabilities advertised at initialize. */
	rawCapabilityKeys: string[];
	/** #3407: what `textDocumentSync.save` asked for — `none` (no didSave is
	 *  sent), `save`, or `save+text` (`includeText`). Absent when the client
	 *  predates the accessor, which consumers must read as unknown. */
	textDocumentSave?: "none" | "save" | "save+text";
	/** See `LSPServerInfo.spawn`'s `launchVariant` (server.ts) — which concrete
	 *  binary/protocol variant this server instance is actually running (e.g.
	 *  classic typescript-language-server vs TS7's native `tsc --lsp --stdio`,
	 *  both under server id "typescript"). Undefined = single-variant server or
	 *  an older client that predates this marker; consumers (the #458 cascade
	 *  tier classifier) must treat that as classic/default behavior. */
	launchVariant?: LspLaunchVariant;
}
