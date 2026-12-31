---
section: Fixed
audience: user
area: blockers
---

- **Secret and Go vulnerability messages now name the right file.** A name such as `app/x.go` lost its first folder when the session folder was also called `app`, so the message could point at a different file. (refs #6375)
