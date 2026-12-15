---
'@inkeep/openknowledge': patch
---

Removed the `POST /api/create-folder`, `/api/duplicate-path`, `/api/rollback` and `/api/agent-undo` routes. Use the `/v1` folder, duplicate, version restore and undo operations instead ([how to migrate](https://docs.openknowledge.com/migrate/v0-to-v1#http-api-and-custom-client-changes)).
