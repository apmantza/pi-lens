---
section: Fixed
audience: user
area: runners
---

- **A test failure already delivered no longer comes back after the next test run.** When the agent was shown a turn-end test failure while the next batch was still running, a batch that proved no test passed restored the old failure as current, so the `pilens_turn_end` MCP tool could deliver it a second time. A subagent session's turn end no longer runs tests at all; it shared the project's one test result with the main session and could overwrite it. (refs #6208)
