export interface ServerSaid {
	kind: string;
	text: string;
}
export function textOfMessage(message: unknown): ServerSaid | undefined;
export function lineReader(onLine: (line: string) => void): {
	push(chunk: Uint8Array | string): void;
	end(): void;
};
export function frameReader(
	onMessage: (message: unknown) => void,
): (chunk: Uint8Array | string) => void;
