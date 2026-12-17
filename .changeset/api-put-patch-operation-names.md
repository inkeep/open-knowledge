---
'@inkeep/openknowledge': patch
---

`/v1` operation names now follow one rule: PATCH operations end in `update`, and PUT operations end in `replace` or the verb for their action. Integrations that call operations by name need the new names; paths are unchanged.
