---
section: Fixed
audience: user
area: blockers
---

- **An edit now checks the importers of C#, Dart and Vue files too.** C# and Dart edits skipped the check, and a `.vue` file that imports the edited file was never selected. Svelte and Kotlin importers are still not checked. (refs #6706)
