---
'@inkeep/openknowledge': minor
---

Skill routes take a `folderId` to pick one copy of a skill. A skill delete without it answers `409` `SKILL_FORKED` when the skill has more than one copy, listing each copy's `folderId`. Resolve fork takes `folderId` in place of `keep`.
