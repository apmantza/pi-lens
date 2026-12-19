/**
 * #6008 new-seam literal rows, split from env-boolean-knob-literals.test.ts so
 * the PI_LENS_SKIP_WARM_CACHE behavioural red on master is not masked by the
 * missing exports these rows import.
 */
import { afterEach, describe, expect, it } from "vitest";
import { isPublishDebugEnabled } from "../../clients/env-utils.js";
import { shouldForceFirstSessionQuick } from "../../clients/runtime-session.js";

const saved = new Map<string, string | undefined>();

function setKnob(key: string, value: string | undefined): void {
	if (!saved.has(key)) saved.set(key, process.env[key]);
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

afterEach(() => {
	for (const [key, value] of saved) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	saved.clear();
});

const RAW_VALUES: ReadonlyArray<
	readonly [label: string, raw: string | undefined]
> = [
	["unset", undefined],
	["blank", ""],
	["zero", "0"],
	["one", "1"],
	["false", "false"],
	["off", "off"],
	["true", "true"],
];

describe("#5419 PILENS_PUB_DEBUG flips only on its literal", () => {
	it.each(RAW_VALUES)(
		"PILENS_PUB_DEBUG reads %s as the contract says",
		(_label, raw) => {
			setKnob("PILENS_PUB_DEBUG", raw);
			expect(isPublishDebugEnabled()).toBe(raw === "1");
		},
	);
});

describe("#5419 the startup-mode env check accepts only literal modes", () => {
	const MODES: ReadonlyArray<
		readonly [label: string, raw: string | undefined, forcesQuick: boolean]
	> = [
		["unset", undefined, true],
		["blank", "", true],
		["zero", "0", true],
		["one", "1", true],
		["false", "false", true],
		["off", "off", true],
		["true", "true", true],
		["full", "full", false],
		["minimal", "minimal", false],
		["quick", "quick", false],
		["normalized quick", " QUICK ", false],
	];

	it.each(MODES)(
		"PI_LENS_STARTUP_MODE reads %s as the literal-mode contract says",
		(_label, raw, forcesQuick) => {
			const env: NodeJS.ProcessEnv =
				raw === undefined ? {} : { PI_LENS_STARTUP_MODE: raw };
			expect(shouldForceFirstSessionQuick({ env })).toBe(forcesQuick);
		},
	);
});
