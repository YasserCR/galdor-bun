---
type: Warehouse Table
title: Subscriptions
description: One row per subscription a customer holds, with plan and lifecycle state.
resource: warehouse://acme-prod/analytics/subscriptions
tags: [subscriptions, recurring, billing, mrr]
generated: { by: catalog_agent/1.4, at: "2026-06-02T11:35:00Z" }
verified:
  - { by: "human:dana", at: "2026-06-03T09:00:00Z" }
sources:
  - id: billing-schema
    resource: https://docs.acme.example/billing/schema
    title: Billing export schema
    author: "team:billing"
---

# Overview

Each row is one subscription. The `mrr_amount` column holds the normalized
monthly recurring revenue for that subscription.[^billing-schema] Only rows in the `active` or
`past_due` status contribute to live revenue metrics.

# Schema

| column | type | notes |
|--------|------|-------|
| subscription_id | string | primary key |
| status | string | active, past_due, canceled |
| mrr_amount | number | monthly recurring revenue |

[^billing-schema]: Billing export schema
