---
'@inkeep/openknowledge': minor
---

A device skill move now returns the brain's own error (`BRAIN_BUSY`, `BRAIN_IMPORTING`, `STORAGE_FULL`, `PAYLOAD_TOO_LARGE`) instead of `400`. Moving a skill into a blocked `.agents/skills` answers `409 NOT_A_FOLDER`. Restoring a version where restore is unsupported answers `501 NOT_IMPLEMENTED` instead of `503`.
