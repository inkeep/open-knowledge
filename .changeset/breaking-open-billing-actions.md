---
'@inkeep/openknowledge': minor
---

Update workspace billing clients to use `POST /v1/workspaces/{workspaceId}/billing/open-checkout` for Stripe Checkout and `POST /v1/workspaces/{workspaceId}/billing/open-portal` for the customer portal. Both still return a short-lived URL.
