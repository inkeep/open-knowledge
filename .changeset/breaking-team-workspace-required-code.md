---
'@inkeep/openknowledge': minor
---

In OpenKnowledge Cloud, the API error `PERSONAL_WORKSPACE` is now `TEAM_WORKSPACE_REQUIRED`, and its reason `personal_workspace` is now `team_workspace_required`. The CLI and MCP error `personal-workspace` is now `team-workspace-required`. Clients that match the old code, reason or error name must match the new ones.
