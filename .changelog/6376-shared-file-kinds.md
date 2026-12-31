---
section: Fixed
audience: user
area: tools
---

- **A change in one package now reaches dependent packages in more languages.**
  In an npm, pnpm, Cargo or Go workspace, pi-lens skipped Vue, Svelte, Java, C#,
  Kotlin, PHP and Swift files when it looked for code that a change could
  break. (refs #6376)
