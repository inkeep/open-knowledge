---
'@inkeep/openknowledge': patch
---

Deleting a Global skill on this device takes an optional `host` to pick the copy. A name-only delete of a skill whose copies differ now answers `409` `SKILL_FORKED` and deletes nothing, so a resent delete cannot remove the other copy. TypeScript callers pass `{ params: { name }, query: { host } }`.
