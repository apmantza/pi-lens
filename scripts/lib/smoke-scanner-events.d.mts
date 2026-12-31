/** See `smoke-scanner-events.mjs`; only what a test reads is declared. */
export const SCANNER_EVENTS: Record<string, { liveAdvisories?: boolean }>;
export declare function scannerNames(): string[];
export declare function nightlyNames(): string[];
export const SCANNER_DEFECTS: Record<string, { issue: number; got: string }>;
