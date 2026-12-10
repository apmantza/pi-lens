export declare const SAFE_SPECIFIERS: readonly string[];

export interface PlatformTouchVerdict {
	verdict: "free" | "touch" | "unknown";
	reason: string;
}

export declare function classifyPlatformTouch(
	testFiles: readonly string[],
	options?: { readFile?: (file: string, encoding: "utf8") => string },
): Promise<Map<string, PlatformTouchVerdict>>;
