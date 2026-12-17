---
'@inkeep/openknowledge': minor
---

The OpenKnowledge API now returns the deleted symlink or local theme directly, and adding brain members returns the assigned roles in `items`. Clients must read the resource fields directly and use `items` instead of `members` in the reply.
