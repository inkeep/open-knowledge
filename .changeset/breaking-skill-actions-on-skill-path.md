---
'@inkeep/openknowledge': minor
---

Moving a skill between a brain and Global on this computer now takes the skill name in the path: `POST /v1/local/device/skills/{name}/move-scope` replaces `POST /v1/local/device/skills/move-scope` with `name` in the body.
