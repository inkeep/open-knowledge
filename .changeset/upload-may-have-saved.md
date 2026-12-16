---
'@inkeep/openknowledge': patch
---

`upload` no longer offers a retry when a file may have saved. A lost reply after sending now exits 1 with `write-outcome-unknown`, a save is reported as saved, an interrupt after a save exits 0, and a permission refusal says nothing was uploaded.
