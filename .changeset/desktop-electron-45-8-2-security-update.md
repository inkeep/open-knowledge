---
'@inkeep/openknowledge': patch
---

The desktop app includes V8, Chromium, and FFmpeg security fixes from Electron 45.8.2. After updating, reconnect editors that use the desktop app's MCP server and restart any server you started with `openknowledge start`, because a connection or server opened before the update keeps running the earlier version.
