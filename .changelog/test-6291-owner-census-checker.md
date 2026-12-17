---
section: Changed
audience: internal
---

- The census that keeps the server identity out of the diagnostic evidence owner now follows the owner's client state through the TypeScript checker instead of matching spellings. Any owner value that is or may be the state may flow only to an admitted target, wherever that target is declared. The census decides this from the value's type, whatever syntax produced it (a `yield` included). Both `open()` and `holdsParameter()` fail closed: a type counts as closed only when the checker classifies it as holding no free type parameter (walking anonymous and project-source object properties, call/construct signatures minus their own bound parameters, index infos, template-literal/string-mapping types, and aliased mapped types: a lib or `.d.ts` alias by its arguments alone, an inline or project-declared alias by its arguments and its template) and the state is not assignable to it. Each plant from the review rounds is a committed fixture. (refs #6291)
