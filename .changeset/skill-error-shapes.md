---
'@inkeep/openknowledge': patch
---

When resolving a skill fork stops partway, the `503` answer lists the trashed copies as `trashEntries: [{ trashEntryId }]` instead of `trashEntryIds`. Moving a Global skill file onto an existing file now answers `409` `DOCUMENT_ALREADY_EXISTS` instead of `400`, and a missing file answers `404`.
