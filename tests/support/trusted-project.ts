/**
 * Import for its side effect: each case runs in a project that pi trusts, the
 * answer `session_start` and `turn_start` latch in a real host. A test that
 * drives a turn end, a session start or a full report without a host has no
 * answer, and then no analyzer that can run project code starts.
 */
import { beforeEach } from "vitest";
import { setProjectTrustState } from "../../clients/project-trust.js";

beforeEach(() => {
	setProjectTrustState("trusted");
});
