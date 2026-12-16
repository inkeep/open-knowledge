---
'@inkeep/openknowledge': patch
---

`upload --json` errors now always include `retryable`, set as the MCP `upload` tool sets it, which now marks sign-in refusals and `507` as not retryable and a reopening or setting-up brain as retryable, and a permission refusal prints Cloud's reason and remedy, then says nothing was uploaded.
