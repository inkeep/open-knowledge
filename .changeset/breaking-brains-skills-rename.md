---
'@inkeep/openknowledge': minor
---

The brain API operation that renames a skill is now `brains_skills_rename` at `POST /v1/brains/{brainId}/skills/{name}/rename`, replacing `brains_skills_move` at `.../move`, on both Cloud and local brains. Update callers to the new path.
