---
'@inkeep/openknowledge-server': patch
---

A link reached by a path through another folder link is now handled as when named directly: `/api/delete-path` removes only the link, and `/api/rename-path` and `/api/duplicate-path` answer 404 instead of moving or copying the folder it points to.
