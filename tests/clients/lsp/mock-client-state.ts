/**
 * Shared connection-double fixtures for LSP client-internals tests.
 *
 * These build an `LSPClientState` whose `connection` is a plain mock object —
 * NOT a wire-protocol server. Tests drive the client by replacing
 * `state.connection.sendRequest` / reading `sendNotification` calls. Extracted
 * from `client-internals.test.ts` (#1667) so a second test file can reuse the
 * same state shape instead of maintaining a parallel copy that drifts every
 * time `LSPClientState` gains a field.
 */

import { EventEmitter } from "node:events";
import { pathToFileURL } from "node:url";
import { vi } from "vitest";
import type { MessageConnection } from "vscode-jsonrpc";
import type { LSPClientState } from "../../../clients/lsp/client.js";
import { createDiagnosticEvidence } from "../../../clients/lsp/diagnostic-evidence.js";
import { getServerById } from "../../../clients/lsp/server.js";
import { createPullRequests } from "../../../clients/lsp/pull.js";
import { OpenDocuments } from "../../../clients/lsp/open-documents.js";
import { answerRulesFor } from "../../../clients/lsp/answer-rules.js";
import { TEXT_DOCUMENT_SYNC_KIND_FULL } from "../../../clients/lsp/sync-kind.js";
import { WatchedFiles } from "../../../clients/lsp/watched-files.js";

function createMockConnection(): MessageConnection {
	return {
		sendNotification: vi.fn().mockResolvedValue(undefined),
		sendRequest: vi.fn().mockResolvedValue(undefined),
		onNotification: vi.fn(),
		onRequest: vi.fn().mockResolvedValue(undefined),
		onError: vi.fn(),
		onClose: vi.fn(),
		listen: vi.fn(),
		dispose: vi.fn(),
	} as unknown as MessageConnection;
}

export function createMockLspProcess() {
	return {
		pid: 12345,
		process: { killed: false, kill: vi.fn() } as unknown as NodeJS.Process,
		stdin: {
			on: vi.fn(),
			off: vi.fn(),
			write: vi.fn(),
		} as unknown as NodeJS.WritableStream,
		stdout: {
			on: vi.fn(),
			off: vi.fn(),
			pipe: vi.fn(),
		} as unknown as NodeJS.ReadableStream,
		stderr: { on: vi.fn(), off: vi.fn() } as unknown as NodeJS.ReadableStream,
	};
}

export function createMockState({
	openDocumentCap,
	...overrides
}: Partial<LSPClientState> & {
	openDocumentCap?: number;
} = {}): LSPClientState {
	const diagnosticEmitter = new EventEmitter();
	diagnosticEmitter.setMaxListeners(50);
	const evidence = createDiagnosticEvidence();
	const state: LSPClientState = {
		isConnected: true,
		isDestroyed: false,
		shutdownRequested: false,
		shutdownPromise: undefined,
		shutdownOptions: undefined,
		exitedAt: undefined,
		connectionDisposed: false,
		connection: createMockConnection(),
		// #6234: the evidence fields, built as createLSPClient builds them.
		get evidence() {
			return evidence;
		},
		pulls: createPullRequests(),
		// #5895 r7: mirrors createLSPClient's own initial state literal — REQUIRED
		// (like the #1669 openDocumentUris note below), so a test exercises the
		// real field-present path the live client runs, not a ?. fallback.
		pendingPushWaits: new Set(),
		diagnosticPublicationCounts: new Map(),
		diagnosticEmitter,
		documents: new OpenDocuments(openDocumentCap),
		// #3310: mirrors createLSPClient's own initial state literal.
		emptyFirstPublishHoldSpent: false,
		// #6077: mirrors createLSPClient's own initial state literal.
		firstEmptyAnswerHeld: false,
		progressTokensOverflowed: false,
		awaitedTitleTimeoutLogged: false,
		diagnosticFences: new Map(),
		projectIdentityProbedFiles: new Set(),
		// #1669: mirrors `createLSPClient`'s own initial state literal, which
		// sets this explicitly rather than leaving it undefined — a test that
		// needs a non-Full kind still overrides it per call.
		syncKind: TEXT_DOCUMENT_SYNC_KIND_FULL,
		workspaceDiagnosticsSupport: {
			advertised: false,
			mode: "push-only",
			workspaceDiagnostics: false,
			diagnosticProviderKind: "none",
		},
		operationSupport: {
			definition: false,
			typeDefinition: false,
			declaration: false,
			references: false,
			hover: false,
			signatureHelp: false,
			documentSymbol: false,
			workspaceSymbol: false,
			codeAction: false,
			codeActionResolve: false,
			rename: false,
			willRenameFiles: false,
			didRenameFiles: false,
			didCreateFiles: false,
			implementation: false,
			callHierarchy: false,
		},
		staticDiagnosticsMode: "push-only",
		positionEncoding: "utf-16",
		dynamicRegistrations: new Map(),
		advertisedCommands: new Set(),
		serverEditsAllowed: 0,
		serverId: "test-server",
		root: "/project",
		// biome-ignore lint/suspicious/noExplicitAny: mock process shape
		lspProcess: createMockLspProcess() as any,
		watched: undefined as unknown as WatchedFiles,
		...overrides,
	};
	// #6230: mirror `createLSPClient`, which resolves the reading's rules from
	// the server's strategy row and its registry row's deviations.
	if (!("answerRules" in overrides)) {
		state.answerRules = answerRulesFor(
			state.serverId,
			state.launchVariant,
			getServerById(state.serverId)?.deviations,
			state.serverRole,
		);
	}
	// #271: mirror production — the owner flushes a batched didChangeWatchedFiles
	// through the (mock) connection. Tests drive it via state.watched.flush().
	if (!state.watched) {
		state.watched = new WatchedFiles({
			serverId: state.serverId,
			root: state.root,
			launchVariant: state.launchVariant,
			role: state.serverRole,
			startedAtMs: state.startedAtMs,
			get resendRecheck() {
				return state.resendRecheck;
			},
			get skipsOwnOpenNotice() {
				return state.skipsOwnOpenNotice;
			},
			get didCreateFilters() {
				return state.fileOperationFilters?.didCreate;
			},
			isAlive: () =>
				state.isConnected &&
				!state.isDestroyed &&
				!state.lspProcess.process.killed,
			isOpen: (path) => state.documents.isOpen(path),
			uri: (filePath, normalizedPath) =>
				state.documents.uri(normalizedPath) ?? pathToFileURL(filePath).href,
			registrations: () => state.dynamicRegistrations.values(),
			canReloadProjects: () => false,
			sendWatchedChanges: async (changes) => {
				await state.connection.sendNotification(
					"workspace/didChangeWatchedFiles",
					{ changes },
				);
				return true;
			},
			sendDidCreate: async (uris) => {
				await state.connection.sendNotification("workspace/didCreateFiles", {
					files: uris.map((uri) => ({ uri })),
				});
				return true;
			},
			reloadProjects: async () => false,
			noteCreations: () => {},
			noteFlushed: () => {},
			noteTold: () => state.pulls.serverTold(),
			noteOwnNotice: () => {},
		});
	}
	return state;
}
