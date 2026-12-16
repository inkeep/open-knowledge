---
'@inkeep/openknowledge': minor
---

The local `apply-integrations` reply renames two fields: `actions[].kind` is now `actions[].method` and `conflicts[].kind` is now `conflicts[].code`. Values are unchanged. Update clients that read the old names.
