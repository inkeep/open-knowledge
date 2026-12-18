---
'@inkeep/openknowledge': patch
---

Updated the local HTTP server adapter (`@hono/node-server`) to `2.1.13` with upstream security fixes. After updating, restart servers and reconnect AI tools that were running before, because they keep the earlier version, and with Slides on, let Slidev download again (about 113 MB) before presenting offline.
