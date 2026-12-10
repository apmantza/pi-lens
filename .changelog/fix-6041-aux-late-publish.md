---
section: Fixed
audience: user
area: lsp
---

- **A slow opengrep scan no longer confirms the next edit with the previous edit's findings.** When opengrep's scan outlived its wait, its late findings could land during the next edit and read as that edit's confirmed answer, even on content that no longer had them. Opengrep's answers carry no version, so an edit now refuses one while opengrep still owes an answer for an earlier send of different content: opengrep is named unconfirmed and its cached findings stay out. A send opengrep never answers stops counting five minutes after it went out. (refs #6041)
