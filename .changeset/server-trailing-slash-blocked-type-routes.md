---
'@inkeep/openknowledge': patch
'@inkeep/openknowledge-server': patch
---

Opening or reloading an app address whose last folder or page name ends in a file type the desktop app refuses to open, such as `release.app/` or `deploy.sh/`, now shows the app instead of a not-found page. Names ending in `.html`, `.htm`, `.svg` or `.xml` are unchanged.
