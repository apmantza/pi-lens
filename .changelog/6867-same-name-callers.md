---
section: Fixed
audience: user
area: tools
---

- **A second function of the same name no longer hides the real caller.** After
  an edit, a Rust file that names the function in a `use` line, and a C# file
  that calls it as `ClassName.method()`, are checked again. A JS/TS function that
  awaits a module by a computed name into a variable is now named in the note. (refs #6867)
