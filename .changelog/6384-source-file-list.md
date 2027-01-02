---
section: Fixed
audience: user
area: runners
---

- **Duplicate checks and startup counts no longer miss some source files.** A
  project with only `.rake`, `.gemspec`, `.ru`, `.phtml` or less common C++ files
  such as `.hh`, `.inl` and `.cppm` now gets a duplicate scan. Startup counts
  `.pyi` and `.rake` files, and an edited `.pyi` file selects pytest. (refs #6384)
