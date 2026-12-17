---
section: Fixed
audience: user
area: lsp
---

- **The Java language server now roots a Kotlin-DSL Gradle subproject at its own `build.gradle.kts`.** Under a Groovy `build.gradle` at the repository root, jdtls used to start at the root while the Java runners ran in the subproject; every tool, formatter and language server now reads its project root from one rule table. (refs #6086)
