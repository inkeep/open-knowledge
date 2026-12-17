---
"@inkeep/openknowledge": minor
---

Brain member replies now group `id`, `name`, `email` and `image` under `user`. Update API, CLI and MCP clients to read `member.user.id` and the other profile fields from `member.user`. Requests still take `userId`.
