---
section: Changed
audience: internal
---

- Split the SonarCloud master quality gate out of the nightly `tool-smoke` job into its own job, so a Sonar ERROR no longer reds the LSP job, and added a weekly `tool-smoke-windows.yml` that runs a named subset of the live smoke rows (the bundled TypeScript rows and the servers pi-lens installs or launches through `.cmd` shims, `.exe` binaries and archives) on `windows-latest`, filing a tracking issue on a red week. (refs #5944)
