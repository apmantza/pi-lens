---
section: Fixed
audience: user
area: lsp
---

- **A slow opengrep scan no longer confirms the next edit with the previous edit's findings.** When opengrep's scan outlived its wait, its late findings could land during the next edit and read as that edit's confirmed answer, even on content that no longer had them. An edit now checks whether opengrep still owed an answer for an earlier send; if so, opengrep is named unconfirmed for that edit and its cached findings stay out of the result. The next edit after the backlog clears is judged as before. (refs #6041)
