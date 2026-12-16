---
section: Fixed
audience: user
area: install
---

- **A git install without a build now says so.** On pnpm 12 a `pi install git:` skips the build step and used to report success while pi loaded nothing. pi now fails to load pi-lens with "pi-lens was installed without its build; reinstall with npm, or run `npm run build:dist` in the clone", and the install log records it. The error stops pi itself, not only pi-lens, at startup in `-p` and rpc modes, and in interactive mode once the project is trusted, until you rebuild, reinstall or remove the package (`pi -ne` still starts). Git installs stay supported on npm, Bun and pnpm 10 and 11. (refs #6210)
