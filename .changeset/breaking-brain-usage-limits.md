---
'@inkeep/openknowledge': minor
---

A Cloud brain read with `includeUsage` now shows the brain's database and asset limits, edit history and trash. The `/v1/brains/{brainId}/usage` and `/uploads/usage` reads and `brains get_usage` are removed; use `brains get` with `includeUsage` and the file list sorted by `sizeWithHistory`. Local brains no longer report usage.
