export interface ServerSaid {
	kind: string;
	text: string;
}
export function textOfMessage(message: unknown): ServerSaid | undefined;
export function frameReader(
	onMessage: (message: unknown) => void,
): (chunk: Uint8Array | string) => void;
