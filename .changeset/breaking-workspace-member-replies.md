---
'@inkeep/openknowledge': minor
---

Changing a workspace member's role now returns the member as `workspaces_members_get` shows them, instead of only `userId` and `role`; its `role` can be `null`. Removing a member returns the removed member the same way, plus `takenOverBrains`, and no longer returns `quarantinedBrains`, which was always empty.
