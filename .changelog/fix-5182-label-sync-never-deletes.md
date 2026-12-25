---
section: Fixed
audience: internal
---

- **The label sync no longer deletes labels.** It creates and updates the labels in `.github/labels.yml`. It never removes one, so a label the manifest omits, such as `review:synopsis`, stays on the repository. Run 51803488041 deleted six live labels on 2026-12-25. (refs #5182, #2553, #2614)
