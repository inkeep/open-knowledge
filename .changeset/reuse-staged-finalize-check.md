---
'@inkeep/openknowledge': patch
'@inkeep/openknowledge-server': patch
'@inkeep/openknowledge-sqlite-storage': patch
---

Retrying a folder sync finalize refused for its manifest now answers without checking every staged page again, and concurrent finalizes of one batch share one check.
