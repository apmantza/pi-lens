---
section: Fixed
audience: user
area: install
---

- **The first start after installing pi-lens from npm no longer takes 7 to 9 seconds.** The pi
  extension loader used to transform the whole pi-lens bundle, which also took about 1.2 GB
  of memory. It now reads only a small entry file, and Node loads the rest directly, so the
  first start took 0.7 seconds where 4.7.0 took 9.3. (refs #6473)
