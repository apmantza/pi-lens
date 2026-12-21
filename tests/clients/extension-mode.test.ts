import { describe, expect, it } from "vitest";
import {
	modeSuppressionNote,
	readExtensionMode,
	suppressesUserNotify,
	supportsTuiWidget,
} from "../../clients/extension-mode.js";

describe("readExtensionMode (#1334 S2)", () => {
	it("passes through the four documented host modes", () => {
		for (const mode of ["tui", "rpc", "json", "print"] as const) {
			expect(readExtensionMode({ mode })).toBe(mode);
		}
	});

	it("keeps a fail-open tui posture for an unrecognized or non-string mode", () => {
		expect(readExtensionMode({ mode: "holodeck" })).toBe("tui");
		expect(readExtensionMode({ mode: 3 })).toBe("tui");
	});
});

describe("mode-derived behavior predicates", () => {
	it("mounts the TUI widget only in tui", () => {
		expect(supportsTuiWidget("tui")).toBe(true);
		// rpc has hasUI:true (dialogs) but no terminal component surface.
		expect(supportsTuiWidget("rpc")).toBe(false);
		expect(supportsTuiWidget("json")).toBe(false);
		expect(supportsTuiWidget("print")).toBe(false);
	});

	it("suppresses notify chatter only in the one-shot output modes", () => {
		expect(suppressesUserNotify("print")).toBe(true);
		expect(suppressesUserNotify("json")).toBe(true);
		expect(suppressesUserNotify("tui")).toBe(false);
		expect(suppressesUserNotify("rpc")).toBe(false);
	});

	it("names the mode in its suppression note", () => {
		expect(modeSuppressionNote("print")).toContain("print");
	});
});
