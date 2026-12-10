---
section: Fixed
audience: user
area: lsp
---

- **A slow opengrep scan no longer confirms the next edit with the previous edit's findings.** When opengrep's scan outlived its wait, its late findings could land during the next edit and read as that edit's confirmed answer, even on content that no longer had them. Opengrep's answers carry no version, so pi-lens now takes one as an edit's answer only when every scan it may answer was of that edit's content. Otherwise opengrep is named unconfirmed and those findings stay out, on that edit and on a later check of the same content. Opengrep reports each scan it drops, and pi-lens counts that report, so a dropped scan no longer holds back the edits after it. (refs #6041)
