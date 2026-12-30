/**
 * The LSP 3.18 rules pi-lens's verdicts depend on, as data: the diagnostics
 * path, and since #6247 slice 2 every method the client sends or handles.
 *
 * The client follows the specification by default. A server that behaves
 * otherwise declares a deviation from a named rule here, with what was
 * observed and where it was measured; an undeclared server is read as
 * conformant. The nightly conformance probe (`scripts/probe-lsp-conformance.mjs`)
 * iterates {@link RULE_IDS}: every installed server gets one matrix row per
 * rule the server decides, one client row holds the rules marked
 * `decidedBy: "client"`, and a rule whose probe has not landed yet reads
 * `pending`.
 *
 * `defaultHandler` names the client behaviour that implements the rule for a
 * conformant server. The names are the keys of the client's handler table;
 * the client does not dispatch on them yet, and the per-server flags in
 * `server-traits.ts` and `wait-policy/strategies.ts` still decide behaviour
 * until they move onto deviations. The edit family (#6247 slice 3) has no
 * flags: its rules are implemented for every server by
 * `answerWorkspaceEdit` and the edit parser in `edits.ts`, which name the
 * rule ids at each site.
 *
 * `sends` and `handles` name the methods a rule governs. The method census
 * (`tests/config/lsp-method-census.test.ts`) holds both lists to the code: a
 * method the client sends or handles with no rule refuses, and so does a rule
 * naming a method the client neither sends nor handles.
 *
 * This module imports nothing, so the built twin under `dist/` is importable
 * from scripts and tests without loading the client.
 */

/** A specification version a rule's behaviour was introduced in. */
export type SpecVersion =
	| "3.0"
	| "3.6"
	| "3.13"
	| "3.14"
	| "3.15"
	| "3.16"
	| "3.17"
	| "3.18";

/** The probes the nightly runs; `pending` marks a rule with none yet. */
export type ProbeKey =
	| "resend-identical"
	| "initialize-raw"
	| "publish-version"
	| "republish-on-change"
	| "workspace-edit-shape"
	| "apply-edit-answer"
	| "first-publish"
	| "stale-after-burst"
	| "save-changes-answer"
	| "save-after-change-order"
	| "workdone-progress"
	| "rules-refreshed"
	| "document-analyzed"
	| "resource-operation-order"
	// #6279 slice 3.
	| "watched-files-notice"
	| "initialized-once"
	| "shutdown-then-exit"
	| "open-close-balanced"
	| "close-after-open"
	| "change-version-increases"
	| "cancel-request"
	| "pull-unchanged"
	| "pull-related-documents"
	| "diagnostic-refresh"
	| "server-cancelled-retrigger"
	| "position-encoding"
	// #6279 slice 4.
	| "midwrite-recovery"
	| "server-status-ready"
	| "content-modified-retry"
	| "configuration-answer"
	| "configuration-push"
	| "workspace-folders-answer"
	| "capability-gated-request"
	| "dynamic-registration"
	| "dynamic-unregistration"
	| "progress-create-answer"
	| "show-message"
	| "telemetry-event"
	// #6279 slice 5.
	| "versioned-edit-stale"
	| "execute-command-edits"
	| "rename-result"
	| "code-action-resolve"
	| "will-rename-edit"
	| "file-operation-notices"
	| "location-result-shapes"
	| "null-is-no-result"
	| "document-symbol-shapes"
	| "workspace-symbol-shapes"
	| "call-hierarchy-two-step";

export interface SpecRule {
	/** Stable id. A deviation and a matrix row name the rule by it. */
	readonly id: string;
	/** Anchor of the rule's section in the 3.18 specification page. */
	readonly section: `#${string}`;
	/** The `@since` of the behaviour the rule relies on. */
	readonly since: SpecVersion;
	/**
	 * The 3.18 text the rule rests on, verbatim from the page except that
	 * typographic quotes are written as ASCII ones. For a `policy` rule, the
	 * text whose silence the policy fills.
	 */
	readonly quote: string;
	/** Methods the client sends that this rule governs. */
	readonly sends?: readonly string[];
	/** Methods the client handles (server to client) that this rule governs. */
	readonly handles?: readonly string[];
	/**
	 * `wire`: vscode-jsonrpc sends the method, so no source line names it. The
	 * census finds it from the sends that pass a cancellation token, and its
	 * probe reads the wire.
	 */
	readonly census?: "wire";
	/**
	 * `spec`: `expected` restates what the 3.18 text at `section` requires or
	 * permits. `policy`: what pi-lens's verdicts assume where the specification
	 * says nothing; a server that differs breaks no spec rule, so a `no` cell
	 * there is a fact for a handler to absorb, never a spec departure.
	 */
	readonly kind: "spec" | "policy";
	/** What a conformant server does, in the specification's terms. */
	readonly expected: string;
	/** The client behaviour for a server that follows the rule. */
	readonly defaultHandler: string;
	/** The matrix probe that measures the rule, or `pending`. */
	readonly probe: ProbeKey | "pending";
	/**
	 * `client`: the outcome is what the client sends or answers, the same on
	 * every server, so the nightly reports the rule once in its client row
	 * instead of once per server (#6279), judged on every measured server's
	 * trace (slice 3). Absent: the server decides it, or the outcome depends
	 * on the server, as with a push sent only to servers with settings or a
	 * notice sent only for registered filters.
	 */
	readonly decidedBy?: "client";
}

export const SPEC_RULES = [
	{
		id: "INITIALIZE_RAW",
		section: "#initialize",
		since: "3.0",
		quote: "The capabilities the language server provides.",
		sends: ["initialize"],
		kind: "spec",
		expected:
			"the initialize result carries the server's capabilities (`InitializeResult.capabilities`, required); `serverInfo` is optional (since 3.15)",
		defaultHandler: "NEGOTIATE_FROM_CAPABILITIES",
		probe: "initialize-raw",
	},
	{
		id: "PUBLISH_VERSION",
		section: "#textDocument_publishDiagnostics",
		since: "3.15",
		quote:
			"Optionally, the version number of the document the diagnostics are published for.",
		handles: ["textDocument/publishDiagnostics"],
		kind: "spec",
		expected:
			"a publish may omit `version` ('Optionally, the version number of the document the diagnostics are published for'); a version it carries names that document's version",
		defaultHandler: "BIND_BY_VERSION",
		probe: "publish-version",
	},
	{
		id: "REPUBLISH_ON_CHANGE",
		section: "#textDocument_publishDiagnostics",
		since: "3.0",
		quote:
			"When a file changes, it is the server's responsibility to re-compute diagnostics and push them to the client. If the computed set is empty, the server has to push the empty array to clear former diagnostics.",
		handles: ["textDocument/publishDiagnostics"],
		kind: "spec",
		// The one statement of the reading the probe measures. The 3.18 text
		// ("When a file changes, it is the server's responsibility to
		// re-compute diagnostics and push them to the client") makes no
		// exception for a result equal to the last push, so a server silent
		// after a clean-to-clean change departs from the rule. A maintainer
		// who overrules it edits this text and makes `classifyRepublishOnChange`
		// leave the `cleanAgainVersion` change out of the cell.
		expected:
			"when a file changes the server re-computes diagnostics and pushes them, also when the result equals the last push; an empty set is pushed as the empty array",
		defaultHandler: "COUNT_OWED_PUBLICATION",
		probe: "republish-on-change",
	},
	{
		id: "FIRST_PUBLISH",
		section: "#textDocument_publishDiagnostics",
		since: "3.0",
		quote:
			'Diagnostics are "owned" by the server, so it is the server\'s responsibility to clear them if necessary.',
		kind: "policy",
		expected:
			"the first publish after didOpen is the answer for the opened content",
		defaultHandler: "FIRST_PUBLISH_IS_ANSWER",
		probe: "first-publish",
	},
	{
		id: "STALE_AFTER_BURST",
		section: "#textDocument_didChange",
		since: "3.15",
		quote:
			"The version number points to the version after all provided content changes have been applied.",
		kind: "spec",
		expected:
			"after two changes in a row, no publish for the older content arrives stamped as the newer version",
		defaultHandler: "DROP_SUPERSEDED_VERSION",
		probe: "stale-after-burst",
	},
	{
		id: "RESEND_IDENTICAL_ANSWERED",
		section: "#textDocument_didChange",
		since: "3.0",
		quote:
			"The document change notification is sent from the client to the server to signal changes to a text document.",
		kind: "policy",
		expected:
			"a change that carries the bytes the server already holds is still a change: the server publishes for the new version",
		defaultHandler: "RESEND_EXPECTS_ANSWER",
		probe: "resend-identical",
	},
	{
		id: "SAVE_CHANGES_ANSWER",
		section: "#textDocument_didSave",
		since: "3.0",
		quote:
			"The document save notification is sent from the client to the server when the document was saved in the client.",
		kind: "policy",
		expected:
			"the answer for synced content does not wait for didSave; a save adds no new content",
		defaultHandler: "ANSWER_WITHOUT_SAVE",
		probe: "save-changes-answer",
	},
	{
		id: "PULL_UNCHANGED",
		section: "#textDocument_pullDiagnostics",
		since: "3.17",
		quote: "A server can only return `unchanged` if result IDs are provided.",
		sends: ["textDocument/diagnostic", "workspace/diagnostic"],
		kind: "spec",
		expected:
			"a server returns an `unchanged` report only for a pull that carried a previous result id; otherwise a full report",
		defaultHandler: "REUSE_ON_UNCHANGED",
		probe: "pull-unchanged",
	},
	{
		// #6231 measured 2026-12-17: rust-analyzer 1.99.1 on a two-file crate
		// returned no relatedDocuments in any textDocument/diagnostic report,
		// with relatedDocumentSupport omitted or declared; no declaration ships.
		id: "PULL_RELATED_DOCUMENTS",
		section: "#diagnosticClientCapabilities",
		since: "3.17",
		quote:
			"Whether the clients supports related documents for document diagnostic pulls.",
		kind: "spec",
		expected:
			"with relatedDocumentSupport declared, a pull report may carry relatedDocuments, each replacing that document's diagnostics",
		defaultHandler: "APPLY_RELATED_DOCUMENTS",
		probe: "pull-related-documents",
	},
	{
		// #6231 measured 2026-12-17: rust-analyzer 1.99.1 sent 4
		// workspace/diagnostic/refresh requests (after crate graph build and
		// didChange, plus flycheck) with refreshSupport declared and 1 without
		// (flycheck only), so the client declares refreshSupport.
		id: "DIAGNOSTIC_REFRESH",
		section: "#diagnostic_refresh",
		since: "3.17",
		quote:
			"The workspace/diagnostic/refresh request is sent from the server to the client.",
		handles: ["workspace/diagnostic/refresh"],
		kind: "spec",
		expected:
			"with refreshSupport declared, the server asks the client to pull again with workspace/diagnostic/refresh",
		defaultHandler: "REPULL_ON_REFRESH",
		probe: "diagnostic-refresh",
	},
	{
		id: "SERVER_CANCELLED_RETRIGGER",
		section: "#textDocument_pullDiagnostics",
		since: "3.17",
		quote:
			"A server can return a DiagnosticServerCancellationData to indicate whether the client should re-trigger the request. If no data is provided, it defaults to { retriggerRequest: true }",
		kind: "spec",
		expected:
			"a pull cancelled with ServerCancelled (-32802) is asked again when data.retriggerRequest is true or absent",
		defaultHandler: "RETRIGGER_ONCE",
		probe: "server-cancelled-retrigger",
	},
	{
		id: "POSITION_ENCODING",
		section: "#positionEncodingKind",
		since: "3.17",
		quote:
			"The server can pick one of the encodings offered by the client and signals that encoding back to the client via the initialize result's property capabilities.positionEncoding.",
		kind: "spec",
		expected:
			"positions in both directions use the encoding the server chose from the client's offer",
		defaultHandler: "CONVERT_NEGOTIATED_ENCODING",
		probe: "position-encoding",
	},
	{
		id: "MIDWRITE_RECOVERY",
		section: "#textDocument_publishDiagnostics",
		since: "3.0",
		quote:
			"Newly pushed diagnostics always replace previously pushed diagnostics. There is no merging that happens on the client side.",
		handles: ["textDocument/publishDiagnostics"],
		kind: "spec",
		expected:
			"newly pushed diagnostics replace every earlier push for the document; nothing merges",
		defaultHandler: "REPLACE_ON_PUBLISH",
		probe: "midwrite-recovery",
	},
	{
		id: "WORKDONE_PROGRESS_READY",
		section: "#workDoneProgress",
		since: "3.15",
		quote:
			"Work done progress is reported using the generic $/progress notification.",
		handles: ["$/progress"],
		kind: "policy",
		expected:
			"analysis reported through work-done progress is finished when its `end` arrives",
		defaultHandler: "WAIT_FOR_PROGRESS_END",
		probe: "workdone-progress",
	},
	// #6247 slice 2: every other method the client sends or handles, by family
	// in order of risk. Each row is `pending` until its probe lands.
	//
	// Edits that write files.
	{
		id: "WORKSPACE_EDIT_SHAPE",
		section: "#workspaceEdit",
		since: "3.0",
		quote:
			"The edit should either provide changes or documentChanges. If the client can handle versioned document edits and if documentChanges are present, the latter are preferred over changes.",
		handles: ["workspace/applyEdit"],
		kind: "spec",
		expected:
			"an edit carries `changes` or `documentChanges`; when both are present, `documentChanges` is applied and `changes` is not",
		defaultHandler: "PREFER_DOCUMENT_CHANGES",
		probe: "workspace-edit-shape",
	},
	{
		id: "RESOURCE_OPERATION_ORDER",
		section: "#workspaceEdit",
		since: "3.13",
		quote:
			"If resource operations are present, clients need to execute the operations in the order in which they are provided.",
		kind: "spec",
		expected:
			"create, rename and delete operations and the text edits around them apply in the order the edit lists them; an invalid sequence fails the edit, and a failure at change i leaves exactly the changes before i applied (the nightly reads the answer to each edit carrying a resource operation; the real-handler tests pin the bytes)",
		defaultHandler: "APPLY_OPERATIONS_IN_ORDER",
		probe: "resource-operation-order",
	},
	{
		id: "VERSIONED_EDIT_STALE",
		section: "#textDocumentEdit",
		since: "3.16",
		quote:
			"The text document is referred to as an OptionalVersionedTextDocumentIdentifier to allow clients to check the text document version before an edit is applied.",
		kind: "spec",
		expected:
			"a text document edit names the document version it was computed for, so the client can check that version before the edit is applied",
		defaultHandler: "REFUSE_STALE_EDIT",
		probe: "versioned-edit-stale",
	},
	{
		id: "APPLY_EDIT_ANSWER",
		section: "#workspace_applyEdit",
		since: "3.0",
		quote:
			"The workspace/applyEdit request is sent from the server to the client to modify resource on the client side.",
		handles: ["workspace/applyEdit"],
		kind: "spec",
		expected:
			"a client that answers applyEdit declares `workspace.applyEdit`; every request gets `applied`, and a refusal carries `failureReason`, plus the index of the failing change in `failedChange` under the client's declared `failureHandling` (the nightly reads `applied` and the reason; the real-handler tests pin `failedChange`)",
		defaultHandler: "ANSWER_APPLIED_OR_REASON",
		probe: "apply-edit-answer",
	},
	{
		id: "EXECUTE_COMMAND_EDITS",
		section: "#workspace_executeCommand",
		since: "3.0",
		quote:
			"In most cases, the server creates a WorkspaceEdit structure and applies the changes to the workspace using the request workspace/applyEdit, which is sent from the server to the client.",
		sends: ["workspace/executeCommand"],
		kind: "spec",
		expected:
			"a command is sent only when the server listed it in `executeCommandProvider.commands` or registered it; its edits arrive as applyEdit requests while it runs",
		defaultHandler: "ADVERTISED_COMMANDS_ONLY",
		probe: "execute-command-edits",
	},
	{
		id: "RENAME_RESULT",
		section: "#textDocument_rename",
		since: "3.0",
		quote:
			"null should be treated the same as WorkspaceEdit with no changes (no change was required).",
		sends: ["textDocument/rename"],
		kind: "spec",
		expected:
			"the result is a WorkspaceEdit or null, and null means no change is required",
		defaultHandler: "NULL_RENAME_IS_NO_CHANGE",
		probe: "rename-result",
	},
	{
		id: "CODE_ACTION_RESOLVE",
		section: "#textDocument_codeAction",
		since: "3.16",
		quote:
			"The server capability codeActionProvider.resolveProvider signals that a server will offer a codeAction/resolve route.",
		sends: ["textDocument/codeAction", "codeAction/resolve"],
		kind: "spec",
		expected:
			"codeAction/resolve goes only to a server whose codeActionProvider declares resolveProvider",
		defaultHandler: "RESOLVE_ONLY_WHEN_PROVIDED",
		probe: "code-action-resolve",
	},
	{
		id: "WILL_RENAME_EDIT",
		section: "#workspace_willRenameFiles",
		since: "3.16",
		quote:
			"The request can return a WorkspaceEdit which will be applied to the workspace before the files are renamed.",
		sends: ["workspace/willRenameFiles"],
		kind: "spec",
		expected:
			"the returned WorkspaceEdit, when any, is applied before the rename; a slow or failing answer may be dropped",
		defaultHandler: "APPLY_BEFORE_RENAME",
		probe: "will-rename-edit",
	},
	{
		id: "FILE_OPERATION_NOTICES",
		section: "#workspace_didRenameFiles",
		since: "3.16",
		quote:
			"The did rename files notification is sent from the client to the server when files were renamed from within the client.",
		sends: ["workspace/didRenameFiles", "workspace/didCreateFiles"],
		kind: "spec",
		expected:
			"after the client renames or creates a file, the server is told with didRenameFiles or didCreateFiles",
		defaultHandler: "NOTIFY_FILE_OPERATIONS",
		probe: "file-operation-notices",
	},
	// Lifecycle and sync.
	{
		id: "INITIALIZED_ONCE",
		section: "#initialized",
		since: "3.0",
		quote:
			"The initialized notification is sent from the client to the server after the client received the result of the initialize request, but before the client is sending any other request or notification to the server.",
		sends: ["initialized"],
		kind: "spec",
		expected:
			"initialized goes once, after the initialize result and before any other request or notification",
		defaultHandler: "SEND_INITIALIZED_ONCE",
		probe: "initialized-once",
		decidedBy: "client",
	},
	{
		id: "SHUTDOWN_THEN_EXIT",
		section: "#shutdown",
		since: "3.0",
		quote:
			"Clients should also wait with sending the exit notification until they have received a response from the shutdown request.",
		sends: ["shutdown", "exit"],
		kind: "spec",
		expected:
			"shutdown first, exit after its response, and nothing but exit after shutdown",
		defaultHandler: "SHUTDOWN_BEFORE_EXIT",
		probe: "shutdown-then-exit",
		decidedBy: "client",
	},
	{
		id: "OPEN_CLOSE_BALANCED",
		section: "#textDocument_didOpen",
		since: "3.0",
		quote:
			"An open notification must not be sent more than once without a corresponding close notification send before.",
		sends: ["textDocument/didOpen"],
		kind: "spec",
		expected: "a document is opened at most once until it is closed",
		defaultHandler: "BALANCE_OPEN_CLOSE",
		probe: "open-close-balanced",
		decidedBy: "client",
	},
	{
		id: "CLOSE_AFTER_OPEN",
		section: "#textDocument_didClose",
		since: "3.0",
		quote:
			"A close notification requires a previous open notification to be sent.",
		sends: ["textDocument/didClose"],
		kind: "spec",
		expected: "only an open document is closed",
		defaultHandler: "CLOSE_ONLY_OPEN",
		probe: "close-after-open",
		decidedBy: "client",
	},
	{
		id: "CHANGE_VERSION_INCREASES",
		section: "#versionedTextDocumentIdentifier",
		since: "3.0",
		quote:
			"The version number of a document will increase after each change, including undo/redo. The number doesn't need to be consecutive.",
		sends: ["textDocument/didChange"],
		kind: "spec",
		expected:
			"every didChange carries a version greater than the document's previous one",
		defaultHandler: "INCREASE_VERSION_PER_CHANGE",
		probe: "change-version-increases",
		decidedBy: "client",
	},
	{
		id: "SAVE_AFTER_CHANGE_ORDER",
		section: "#messageOrdering",
		since: "3.0",
		// #6222: fsautocomplete 0.87.0 handled a didSave before the didChange
		// sent ahead of it (`didSaveOvertakesChange` in strategies.ts).
		quote:
			"The server may do so as long as this reordering doesn't affect the correctness of the responses.",
		sends: ["textDocument/didSave"],
		kind: "spec",
		expected:
			"a server handles a didSave after every didChange sent ahead of it, so the saved text is the text the last change produced",
		defaultHandler: "SEND_SAVE_AFTER_CHANGE",
		probe: "save-after-change-order",
	},
	{
		id: "CANCEL_REQUEST",
		section: "#cancelRequest",
		since: "3.0",
		quote:
			"A request that got canceled still needs to return from the server and send a response back.",
		sends: ["$/cancelRequest"],
		census: "wire",
		kind: "spec",
		expected:
			"a cancelled request still gets a response, an error or a partial result; the client does not wait for it",
		defaultHandler: "RELEASE_ON_CANCEL",
		probe: "cancel-request",
	},
	{
		id: "CONTENT_MODIFIED_RETRY",
		section: "#implementationConsiderations",
		since: "3.16",
		quote: "Clients can resend the request if they know how to do so.",
		kind: "spec",
		expected:
			"a request that errors with ContentModified (-32801) may be resent",
		defaultHandler: "RETRY_ONCE_ON_CONTENT_MODIFIED",
		probe: "content-modified-retry",
	},
	{
		id: "CONFIGURATION_ANSWER",
		section: "#workspace_configuration",
		since: "3.6",
		quote:
			"If the client can't provide a configuration setting for a given scope, then null needs to be present in the returned array.",
		handles: ["workspace/configuration"],
		kind: "spec",
		expected:
			"one answer per requested item, in item order, and null for a setting the client cannot provide",
		defaultHandler: "ANSWER_PER_ITEM",
		probe: "configuration-answer",
		decidedBy: "client",
	},
	{
		id: "CONFIGURATION_PUSH",
		section: "#workspace_didChangeConfiguration",
		since: "3.0",
		quote:
			"A notification sent from the client to the server to signal the change of configuration settings.",
		sends: ["workspace/didChangeConfiguration"],
		kind: "spec",
		expected:
			"the client tells the server its settings with didChangeConfiguration",
		defaultHandler: "PUSH_SETTINGS_AFTER_INITIALIZED",
		probe: "configuration-push",
	},
	{
		id: "WATCHED_FILES_NOTICE",
		section: "#workspace_didChangeWatchedFiles",
		since: "3.0",
		quote:
			"The watched files notification is sent from the client to the server when the client detects changes to files and folders watched by the language client",
		sends: ["workspace/didChangeWatchedFiles"],
		kind: "spec",
		expected:
			"a change the client makes to a file on disk reaches the server as a watched-files event",
		defaultHandler: "NOTIFY_OWN_WRITES",
		probe: "watched-files-notice",
	},
	{
		id: "WORKSPACE_FOLDERS_ANSWER",
		section: "#workspace_workspaceFolders",
		since: "3.6",
		quote:
			"The workspace/workspaceFolders request is sent from the server to the client to fetch the current open list of workspace folders.",
		handles: ["workspace/workspaceFolders"],
		kind: "spec",
		expected: "the answer lists the client's open workspace folders",
		defaultHandler: "ANSWER_ONE_ROOT",
		probe: "workspace-folders-answer",
		decidedBy: "client",
	},
	// Capability gating.
	{
		id: "CAPABILITY_GATED_REQUEST",
		section: "#capabilities",
		since: "3.0",
		quote:
			"As an example, a server announces that it can handle the textDocument/hover request, but it might not handle the workspace/symbol request.",
		kind: "spec",
		expected:
			"a request goes only to a server that advertised its capability, statically or by registration",
		defaultHandler: "UNSUPPORTED_NOT_EMPTY",
		probe: "capability-gated-request",
		decidedBy: "client",
	},
	{
		id: "DYNAMIC_REGISTRATION",
		section: "#client_registerCapability",
		since: "3.0",
		quote:
			"The client/registerCapability request is sent from the server to the client to register for a new capability on the client side.",
		handles: ["client/registerCapability"],
		kind: "spec",
		expected:
			"a registration adds its method's capability after initialize, so the initialize result alone is not the capability set",
		defaultHandler: "TRACK_REGISTRATIONS",
		probe: "dynamic-registration",
	},
	{
		id: "DYNAMIC_UNREGISTRATION",
		section: "#client_unregisterCapability",
		since: "3.0",
		quote:
			"The client/unregisterCapability request is sent from the server to the client to unregister a previously registered capability.",
		handles: ["client/unregisterCapability"],
		kind: "spec",
		expected:
			"an unregistration withdraws the capability its registration added; a request it gated then reads unsupported",
		defaultHandler: "WITHDRAW_ON_UNREGISTER",
		probe: "dynamic-unregistration",
	},
	{
		id: "PROGRESS_CREATE_ANSWER",
		section: "#window_workDoneProgress_create",
		since: "3.15",
		quote:
			"The window/workDoneProgress/create request is sent from the server to the client to ask the client to create a work done progress.",
		handles: ["window/workDoneProgress/create"],
		kind: "spec",
		expected:
			"the client answers the request, after which the server reports against the token",
		defaultHandler: "ACCEPT_PROGRESS_TOKEN",
		probe: "progress-create-answer",
		decidedBy: "client",
	},
	{
		id: "SHOW_MESSAGE",
		section: "#window_showMessage",
		since: "3.0",
		quote:
			"The show message notification is sent from a server to a client to ask the client to display a particular message in the user interface.",
		handles: ["window/showMessage"],
		kind: "spec",
		expected:
			"a notification the client may display; it answers nothing and changes no document state",
		defaultHandler: "OBSERVE_SHOW_MESSAGE",
		probe: "show-message",
		decidedBy: "client",
	},
	{
		id: "TELEMETRY_EVENT",
		section: "#telemetry_event",
		since: "3.0",
		quote:
			"The protocol doesn't specify the payload since no interpretation of the data happens in the protocol.",
		handles: ["telemetry/event"],
		kind: "spec",
		expected:
			"the payload is the server's own; the protocol gives it no meaning",
		defaultHandler: "READ_TELEMETRY_AS_VENDOR_DATA",
		probe: "telemetry-event",
		decidedBy: "client",
	},
	{
		id: "SERVER_STATUS_READY",
		section: "#clientCapabilities",
		since: "3.0",
		quote: "Experimental client capabilities.",
		handles: ["experimental/serverStatus"],
		kind: "policy",
		expected:
			"a server the client offered `experimental.serverStatusNotification` (rust-analyzer) reports `quiescent`; an empty answer before it is not clean",
		defaultHandler: "HOLD_UNTIL_QUIESCENT",
		probe: "server-status-ready",
	},
	{
		id: "RULES_REFRESHED",
		section: "#notificationMessage",
		since: "3.0",
		quote:
			"A processed notification message must not send a response back. They work like events.",
		handles: ["semgrep/rulesRefreshed"],
		kind: "policy",
		expected:
			"opengrep's notice that its rules loaded; an empty publish before it is not an answer",
		defaultHandler: "HOLD_EMPTY_UNTIL_RULES",
		probe: "rules-refreshed",
	},
	{
		id: "DOCUMENT_ANALYZED",
		section: "#notificationMessage",
		since: "3.0",
		quote:
			"A processed notification message must not send a response back. They work like events.",
		handles: ["fsharp/documentAnalyzed", "$/lean/fileProgress"],
		kind: "policy",
		expected:
			"fsautocomplete's notice that it checked a version, and Lean's fileProgress with nothing processing; an empty publish for that version before it is not an answer",
		defaultHandler: "HOLD_EMPTY_UNTIL_ANALYZED",
		probe: "document-analyzed",
	},
	// Read-only navigation.
	{
		id: "LOCATION_RESULT_SHAPES",
		section: "#textDocument_definition",
		since: "3.14",
		quote:
			"The result type LocationLink[] got introduced with version 3.14.0 and depends on the corresponding client capability textDocument.definition.linkSupport.",
		sends: [
			"textDocument/definition",
			"textDocument/declaration",
			"textDocument/typeDefinition",
			"textDocument/implementation",
		],
		kind: "spec",
		expected:
			"the result is Location, Location[], LocationLink[] or null; LocationLink[] only for a client that declared linkSupport",
		defaultHandler: "READ_LOCATION_OR_LINK",
		probe: "location-result-shapes",
	},
	{
		id: "NULL_IS_NO_RESULT",
		section: "#languageServerProtocol",
		since: "3.0",
		quote:
			"Please also note that a response return value of null indicates no result. It doesn't tell the client to resend the request.",
		sends: [
			"textDocument/references",
			"textDocument/hover",
			"textDocument/signatureHelp",
		],
		kind: "spec",
		expected: "null and an empty array both mean the server found nothing",
		defaultHandler: "NULL_READS_EMPTY_FAILURE_DOES_NOT",
		probe: "null-is-no-result",
	},
	{
		id: "DOCUMENT_SYMBOL_SHAPES",
		section: "#textDocument_documentSymbol",
		since: "3.0",
		quote:
			"Servers should whenever possible return DocumentSymbol since it is the richer data structure.",
		sends: ["textDocument/documentSymbol"],
		kind: "spec",
		expected:
			"the result is DocumentSymbol[] (a hierarchy), SymbolInformation[] (flat, no hierarchy to infer) or null",
		defaultHandler: "READ_BOTH_SYMBOL_SHAPES",
		probe: "document-symbol-shapes",
	},
	{
		id: "WORKSPACE_SYMBOL_SHAPES",
		section: "#workspace_symbol",
		since: "3.17",
		quote: "It is recommended that you use the new WorkspaceSymbol.",
		sends: ["workspace/symbol"],
		kind: "spec",
		expected:
			"the result is SymbolInformation[], WorkspaceSymbol[] or null; a WorkspaceSymbol location may lack a range only for a client with resolveSupport",
		defaultHandler: "READ_BOTH_WORKSPACE_SYMBOL_SHAPES",
		probe: "workspace-symbol-shapes",
	},
	{
		id: "CALL_HIERARCHY_TWO_STEP",
		section: "#callHierarchy_incomingCalls",
		since: "3.16",
		quote:
			"It is only issued if a server registers for the textDocument/prepareCallHierarchy request.",
		sends: [
			"textDocument/prepareCallHierarchy",
			"callHierarchy/incomingCalls",
			"callHierarchy/outgoingCalls",
		],
		kind: "spec",
		expected:
			"incoming and outgoing calls are asked only for an item prepareCallHierarchy returned, of a server that provides call hierarchy",
		defaultHandler: "PREPARE_THEN_RESOLVE_CALLS",
		probe: "call-hierarchy-two-step",
	},
] as const satisfies readonly SpecRule[];

/** A rule id, derived from the list, so a typo is a compile error. */
export type RuleId = (typeof SPEC_RULES)[number]["id"];

/** Every rule id, in list order: the population the nightly measures. */
export const RULE_IDS: readonly RuleId[] = SPEC_RULES.map((rule) => rule.id);

/** The probe that measures a rule, or `pending` when none has landed. */
export function ruleProbeKey(id: RuleId): ProbeKey | "pending" {
	const rule: SpecRule | undefined = SPEC_RULES.find((r) => r.id === id);
	return rule?.probe ?? "pending";
}

/**
 * One server's declared, measured deviation from one rule. `rule` repeats
 * the key it is filed under, so a deviation copied to the wrong rule does not
 * compile.
 */
export interface Deviation<R extends RuleId = RuleId> {
	readonly rule: R;
	/** What the server did instead, with the server version it was seen on. */
	readonly observed: string;
	/** Where it was measured. A deviation with no measurement has no form. */
	readonly measuredIn: {
		readonly probe: ProbeKey;
		readonly server: string;
		/** ISO date of the measurement. */
		readonly asOf: string;
		/** The artifact, wire log or issue that holds the measurement. */
		readonly evidence: string;
	};
}

/**
 * #6247 S6: a measured declaration that a server publishes no diagnostics at
 * all. `rule` names the push-diagnostics rule whose prerequisite the server
 * lacks; `measuredIn` carries the capture. Read through
 * `noDiagnosticsDeclarationFor`, beside the per-rule deviations.
 */
export type NoDiagnosticsDeclaration = Deviation<RuleId>;

/** A server's deviations, keyed by the rule each one departs from. */
export type ServerDeviations = {
	readonly [R in RuleId]?: Deviation<R>;
} & {
	/**
	 * #6247 S6: the measured declaration that this server publishes no
	 * diagnostics, so the conformance matrix's push-diagnostics cells can
	 * read `n/a` while the capture agrees (capabilities present, no publish).
	 */
	readonly noDiagnostics?: NoDiagnosticsDeclaration;
};

/** Anything that may declare deviations: a server definition. */
export interface DeviationBearer {
	readonly deviations?: ServerDeviations | undefined;
}

/**
 * The one read path for a deviation. `undefined` means the server declares
 * none for the rule, which is a claim that it follows the rule.
 */
export function deviationFor<R extends RuleId>(
	server: DeviationBearer | undefined,
	rule: R,
): Deviation<R> | undefined {
	return server?.deviations?.[rule] as Deviation<R> | undefined;
}

/**
 * The one read path for a server's no-diagnostics declaration (#6247 S6).
 * `undefined` means the server declares nothing, so a silent capture stays
 * `inconclusive`, never `n/a`.
 */
export function noDiagnosticsDeclarationFor(
	server: DeviationBearer | undefined,
): NoDiagnosticsDeclaration | undefined {
	return server?.deviations?.noDiagnostics;
}
