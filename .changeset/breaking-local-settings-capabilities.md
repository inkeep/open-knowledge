---
'@inkeep/openknowledge': minor
---

Local settings now report edit access in `capabilities.change`, blocked groups in `problem`, and unreadable files with `source: "unreadable"`. Update scripts that read `canChange`, `changeBlocked`, or the exit code or `error.data.reason` of a refused `update_device`, restart the app, and reconnect your MCP clients.
