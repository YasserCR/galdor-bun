---
type: Attested Computation
title: MRR total
description: Total monthly recurring revenue for a month, per Finance's definition.
tags: [finance, mrr]
runtime: bigquery
parameters:
  - { name: month, type: date, required: true }
executor:
  resource: /references/attesters/run_on_bq.md
  receipt: [job_id, executed_sql, result]
attester:
  resource: /references/attesters/sql_equality.py
generated: { by: metrics_agent/2.0, at: "2026-06-04T10:10:00Z" }
verified: { by: "human:dana", at: "2026-06-06T09:00:00Z" }
---

# Computation

```sql
SELECT SUM(mrr_amount) AS mrr
FROM analytics.subscriptions
WHERE status IN ('active', 'past_due') AND month = @month
```

Sums the [subscriptions](../tables/subscriptions.md) table.
