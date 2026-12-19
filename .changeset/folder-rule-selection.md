---
'@inkeep/openknowledge': patch
---

Local scans and sync now honor nested rules in reopened folders and may include files previously hidden by empty or indented patterns. Before scanning, remove unintended leading spaces and explicitly exclude folders in their parent’s `.gitignore` if a lone `/` hid them.
