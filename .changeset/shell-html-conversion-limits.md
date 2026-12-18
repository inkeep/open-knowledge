---
'@inkeep/openknowledge': patch
'@inkeep/openknowledge-core': patch
'@inkeep/openknowledge-server': patch
---

When HTML is too complex for `html-to-markdown`, or would produce too much Markdown, `exec` now stops the conversion and leaves all files unchanged. If a conversion that worked before is refused, split the HTML into self-contained sections and convert each separately.
