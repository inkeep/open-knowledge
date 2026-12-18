---
'@inkeep/openknowledge': patch
---

In the Cloud API, getting a deleted brain still answers `404`. The error now includes `data.deletedAt` if OpenKnowledge can confirm you could open the brain when it was deleted.
