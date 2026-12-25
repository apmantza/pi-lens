---
section: Fixed
audience: user
area: runners
---

- **A Java check no longer leaves class files in your project.** When pi-lens checked a standalone `.java` file with `javac`, stray `.class` files appeared next to the source. The compiler now writes to a temporary folder that is removed after the check. (refs #6584)
