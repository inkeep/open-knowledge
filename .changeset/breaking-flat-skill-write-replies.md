---
'@inkeep/openknowledge': minor
---

In the OpenKnowledge API, brain skill writes other than delete, and Global skill writes other than delete and move-scope, return the skill itself, unwrapped. `from`, `to`, `created` (HTTP status `201` marks a new skill) and copies of `path` and `symlinkedHosts` are gone. Restore discarded fork copies by `trashEntries[].id`.
