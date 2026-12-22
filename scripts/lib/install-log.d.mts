export function appendInstallLog(
	event: string,
	entry: Record<string, unknown>,
	env?: Record<string, string | undefined>,
): void;

export declare const INSTALL_LOG_MAX_LINES: number;
