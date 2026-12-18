// An in-memory vscode-jsonrpc connection for the conformance-probe wrapper
// test (#6247). It opens no socket or port; the reader and writer are plain
// objects and `listen()` only lets the real connection accept sendRequest.
import { createMessageConnection } from "vscode-jsonrpc/node";

export function openTrackedConnection() {
	const written = [];
	const noEvent = () => ({ dispose() {} });
	const reader = {
		onError: noEvent,
		onClose: noEvent,
		onPartialMessage: noEvent,
		listen: () => ({ dispose() {} }),
		dispose: () => {},
	};
	const writer = {
		onError: noEvent,
		onClose: noEvent,
		write: async (message) => {
			written.push(message);
		},
		end: () => {},
		dispose: () => {},
	};
	const connection = createMessageConnection(reader, writer);
	connection.listen();
	return { connection, written };
}
