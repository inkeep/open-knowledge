---
'@inkeep/openknowledge': minor
---

A person's own ID is now `id` in every reply, including `GET /v1/me`, so read `user.id` instead of `user.userId`. Brain document shares now put `kind` and `user` on each share instead of under `person`. Requests and paths still take `userId`.
