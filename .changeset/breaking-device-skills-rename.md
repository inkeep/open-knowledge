---
'@inkeep/openknowledge': minor
---

The local API operation that renames a Global skill is now `local_device_skills_rename` at `POST /v1/local/device/skills/{name}/rename`, replacing `local_device_skills_move` at `.../move`. Update callers to the new path.
