import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	_resetHostVersionFloorForTests,
	checkHostVersionFloor,
	hostVersionRefusal,
	MIN_SUPPORTED_PI_VERSION,
} from "../../clients/host-version.js";
import { _seedProcessSingletonCellForTests } from "../../clients/process-singletons.js";

describe("supported pi host floor (#6362)", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		_resetHostVersionFloorForTests();
	});

	it("names the floor and the found version for a pre-1.8 host", () => {
		const refusal = hostVersionRefusal("1.7.9");
		expect(refusal).toContain(MIN_SUPPORTED_PI_VERSION);
		expect(refusal).toContain("1.7.9");
		// #5905: the operator reads what the older host loses.
		expect(refusal).toContain("findings");
	});

	it("admits the floor and newer hosts", () => {
		expect(hostVersionRefusal("1.8.0")).toBeUndefined();
		expect(hostVersionRefusal("1.10.0")).toBeUndefined();
	});

	it("admits build suffixes on the floor and a newer prerelease", () => {
		expect(hostVersionRefusal("1.8.0+build.7")).toBeUndefined();
		expect(hostVersionRefusal("v1.8.0")).toBeUndefined();
		expect(hostVersionRefusal("1.9.0-rc.1")).toBeUndefined();
	});

	it("orders a prerelease of the floor below the floor by SemVer precedence", () => {
		for (const version of ["1.8.0-rc.1", "1.8.0-rc.9", "1.8.0-alpha"]) {
			const refusal = hostVersionRefusal(version);
			expect(refusal).toContain(MIN_SUPPORTED_PI_VERSION);
			expect(refusal).toContain(version);
		}
	});

	it("does not guess a refusal from an unreadable or malformed version", () => {
		expect(hostVersionRefusal(undefined)).toBeUndefined();
		expect(hostVersionRefusal("not-a-version")).toBeUndefined();
		expect(hostVersionRefusal("1.7.9garbage")).toBeUndefined();
		expect(hostVersionRefusal("1.8.0garbage")).toBeUndefined();
	});

	it.each(["01.8.0", "1.8.0-rc.01"])(
		"rejects the SemVer-invalid version %s",
		(version) => {
			expect(hostVersionRefusal(version)).toBeUndefined();
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-host-bad-"));
			try {
				fs.writeFileSync(
					path.join(dir, "package.json"),
					JSON.stringify({
						name: "@earendil-works/pi-coding-agent",
						version,
					}),
				);
				vi.stubEnv("PI_PACKAGE_DIR", dir);
				const notice = checkHostVersionFloor();
				expect(notice.refusal).toBeUndefined();
				expect(notice.unreadable).toContain("not a version");
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	it("re-reads a verdict that 4.8.0 cached under its own floor", () => {
		// RECURRENCE GUARDED: #6567 C1. 4.8.0 cached "supported" for pi 1.7;
		// after `/reload` into a build with a higher floor no warning appeared.
		_seedProcessSingletonCellForTests("host-version-floor", {
			schema: "pi-lens/process-singleton@1",
			version: 2,
			value: {
				checked: true,
				refusal: undefined,
				unreadable: undefined,
				release: "1.7.9",
				delivered: false,
			},
		});
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-floor-"));
		try {
			fs.writeFileSync(
				path.join(dir, "package.json"),
				JSON.stringify({
					name: "@earendil-works/pi-coding-agent",
					version: "1.7.9",
				}),
			);
			vi.stubEnv("PI_PACKAGE_DIR", dir);
			expect(checkHostVersionFloor().refusal).toContain("1.7.9");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("falls back to the package candidates when process.argv[1] is absent", () => {
		vi.stubEnv("PI_PACKAGE_DIR", "");
		const saved = process.argv[1];
		(process.argv as unknown[])[1] = undefined;
		try {
			_resetHostVersionFloorForTests();
			expect(() => checkHostVersionFloor()).not.toThrow();
			const notice = checkHostVersionFloor();
			expect(notice.unreadable).toBeUndefined();
			expect(notice.refusal).toBeUndefined();
		} finally {
			if (saved === undefined) delete process.argv[1];
			else process.argv[1] = saved;
		}
	});

	it("records a JSON-null manifest with its own unreadable reason", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-host-null-"));
		try {
			fs.writeFileSync(path.join(dir, "package.json"), "null");
			vi.stubEnv("PI_PACKAGE_DIR", dir);
			const notice = checkHostVersionFloor();
			expect(notice.refusal).toBeUndefined();
			expect(notice.unreadable).toContain("not a JSON object");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("records a JSON-array manifest with its own unreadable reason", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-host-array-"));
		try {
			fs.writeFileSync(path.join(dir, "package.json"), "[]");
			vi.stubEnv("PI_PACKAGE_DIR", dir);
			const notice = checkHostVersionFloor();
			expect(notice.refusal).toBeUndefined();
			expect(notice.unreadable).toContain("not a JSON object");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
