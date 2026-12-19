---
'@inkeep/openknowledge': patch
---

When `openknowledge exec` or a forwarded MCP tool call receives an HTML 403 response, OpenKnowledge now flags a possible proxy or firewall block and shows the Cloudflare Ray ID when available.
