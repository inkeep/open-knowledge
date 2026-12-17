---
'@inkeep/openknowledge': minor
---

In the OpenKnowledge API, skill write replies use the `BrainSkillSummary` schema instead of `SkillWritten`, and `listChanges` on `brains_documents_content_frontmatter_patch` must name at least one property. The skill patch's `listChanges` is unchanged.
