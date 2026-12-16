---
'@inkeep/openknowledge': minor
---

API errors no longer include `defined` or `instance`; quote the `x-request-id` header when reporting a failure. A brain's `updatedAt` now changes only when its name, alias, description, audience or members change, and a site build's `errorCode` is one of five documented values.
