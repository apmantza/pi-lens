---
section: Fixed
audience: user
area: runners
---

- **A test run that ran no test is no longer reported as passed.** A green cargo, Maven, Gradle, Go, RSpec or Minitest run with zero executed tests now tells the agent that no test ran. It adds no commit hold and lifts none. (refs #6797)
