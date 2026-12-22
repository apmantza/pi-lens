export declare const RELEASE_TARBALL: string;
export declare const RELEASE_RECORD: string;
export interface TarballRecord {
	name: string;
	version: string;
	sha512: string;
}
export declare function recordTarball(dir: string): TarballRecord;
export declare function verifyTarball(
	dir: string,
	expected: { name: string; version: string },
): TarballRecord;
export declare function main(argv: string[]): number;
