---
'@inkeep/openknowledge': minor
'@inkeep/openknowledge-core': minor
---

Workspace billing and plan prices now use Stripe's field names and status values. Update API clients that read billing or prices, and send Checkout's `interval` instead of `period`.
