---
'@inkeep/openknowledge': minor
---

When you delete a brain skill through the OpenKnowledge API, use `trashEntry.id` to restore its folder, just as you would for a document, folder or asset. If there’s no trash entry, the API returns `trashEntry: null`.
