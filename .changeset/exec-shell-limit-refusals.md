---
'@inkeep/openknowledge': patch
---

When `exec` refuses a command for a shell limit, it now discards that command's earlier edits even if a later step succeeds or hides the error. Commands that build very large text values can now be refused; process large inputs in smaller pieces.
