---
section: Fixed
audience: user
area: lsp
---

- **A slow opengrep scan no longer confirms the next edit with the previous edit's findings.** When opengrep's scan outlived its wait, its late findings could land during the next edit and read as that edit's confirmed answer, even on content that no longer had them. Opengrep's answers carry no version, so pi-lens now takes one as an edit's answer only when every scan it may answer was of that edit's content. Otherwise opengrep is named unconfirmed and those findings stay out, on that edit and on a later check of the same content. Opengrep reports each scan it drops, and pi-lens counts it for the one file that owes an answer. When two files both lost a scan, neither is credited: the lost file reads unconfirmed, never clean, until its edits pause for 5 minutes. (refs #6041)
