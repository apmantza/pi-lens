/**
 * Centralized accessor for `vscode-jsonrpc`. See ./typescript.ts for the
 * rationale. The runtime values live on the `./node` subpath (v9 `exports` map);
 * the connection type comes from the package root.
 */
export type {
	Message,
	MessageConnection,
	MessageReader,
	MessageWriter,
} from "vscode-jsonrpc";
export {
	CancellationTokenSource,
	createMessageConnection,
	StreamMessageReader,
	StreamMessageWriter,
	Trace,
	TraceFormat,
} from "vscode-jsonrpc/node";
