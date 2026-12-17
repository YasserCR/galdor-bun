---
type: Playbook
title: Run on BigQuery
description: How a runner executes a sanctioned computation on BigQuery and builds its receipt.
generated: { by: metrics_agent/2.0, at: "2026-06-04T10:10:00Z" }
---

# Steps

1. Bind the parameters as query parameters, never by string interpolation.
2. Run the job and return `job_id`, `executed_sql` and `result`.
