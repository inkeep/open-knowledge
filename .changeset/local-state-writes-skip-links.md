---
'@inkeep/openknowledge': patch
---

OpenKnowledge no longer writes its removed-pages journal, agent launch-failure log or desktop exit record through a symbolic link in a brain's local state folder, and no longer refreshes a skill's copies from links that reach outside the brain or into its private state.
