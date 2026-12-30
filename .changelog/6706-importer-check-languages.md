---
section: Fixed
audience: user
area: blockers
---

- **An edit now checks the importers of C#, Dart and Vue files too.** Dart follows `import` (deferred and conditional too), `export` and `part`; a file that imports a barrel is checked too, files further away are not. C# finds callers of uniquely named methods and classes, classes built with `new Name(...)` (not target-typed `new()`), and base classes, interfaces and records named in a base list (not a qualified or generic record base that takes arguments, which the grammar cannot parse); enum members and other type mentions (a parameter or field type) are not followed. A `.vue` file is found through its `<script>` imports, not `<script src>`. Svelte and Kotlin importers are still not checked. A class that declares its own constructor is now found by name in C#, C++ and Java too. (refs #6706)
