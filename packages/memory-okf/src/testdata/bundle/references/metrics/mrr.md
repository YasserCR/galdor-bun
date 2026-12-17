---
type: Metric
title: MRR (Monthly Recurring Revenue)
description: Monthly Recurring Revenue from active subscriptions.
tags: [metric, revenue, recurring, mrr]
status: stable
generated: { by: metrics_agent/2.0, at: "2026-06-04T10:00:00Z" }
verified:
  - { by: "process:finance-nightly", at: "2026-06-05T02:00:00Z" }
stale_after: "2027-06-30T00:00:00Z"
---

# Definition

Monthly Recurring Revenue (MRR) is the normalized predictable revenue expected
each month from active subscriptions. It is modeled from the
[subscriptions](../../tables/subscriptions.md) table by summing `mrr_amount`
over subscriptions in the active or past_due state, as
[the MRR computation](/computations/mrr_total.md) does.

# Notes

Do not confuse MRR with recognized revenue; MRR is forward-looking and modeled.
