import type { MessageConnection } from "vscode-jsonrpc";

export function openTrackedConnection(): {
	connection: MessageConnection;
	written: Array<Record<string, unknown>>;
};
