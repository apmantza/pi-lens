---
section: Fixed
audience: user
area: runners
---

- **Duplicate checks no longer skip some source files.** Ruby `.rake`/`.gemspec`/`.ru`, Dart, Lua, Scala, Kotlin `.kts`, C/C++ variants such as `.m`, `.mm`, `.cc`, `.hxx` and `.cxx`, and PHP aliases now trigger duplicate scanning and are re-scanned after edits, and `.pyi` files count as Python at startup and select pytest. (refs #6384)
