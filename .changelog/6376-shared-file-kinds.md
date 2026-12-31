---
section: Fixed
audience: user
area: tools
---

- **Workspace module discovery now includes all registered code kinds.** This covers Java, C#, Kotlin, PHP, Swift, Vue/Svelte, Helm templates, and other registered kinds; the five migrated checks in `workspace-modules.ts`, `import-resolvers.ts`, `dead-code-client.ts`, `rust-client.ts`, and `implicit-scope.ts` now delegate to `clients/file-kinds.ts`. (refs #6376)
