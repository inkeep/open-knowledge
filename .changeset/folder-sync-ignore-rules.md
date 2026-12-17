---
'@inkeep/openknowledge': patch
---

Folder sync now includes local task threads unless ignored, even when existing links resume at startup. Before upgrading or linking a folder, make sure the hidden task directory contains a `.gitignore` with `*` to keep its contents local.
