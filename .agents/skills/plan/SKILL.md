---
name: plan
description: Plan an Aula feature, fix, or refactor when the user asks for an implementation approach, phased work, or acceptance criteria.
---

# Plan

Read the relevant design, existing plan, code, and tests. Identify what
already works and what the request changes. Keep planning read-only unless
the user asks to save the plan or implement it.

Identify the concrete problem and the smallest observable outcome. For a
performance issue, record the symptom or metric and a repeatable workload.
For a CLI change, sketch the operator's path through success and recovery.

If an assumption could change the design, propose a focused experiment
and state what result would settle the choice. For example, verify exclusive
database ownership by starting a second process while the first is idle.

Order work by dependency. Give each phase a working outcome and a check
that demonstrates it. Include the failure most likely to break a required
guarantee. Keep a small change in one step when that is enough.

When saving a plan, follow the existing format in `docs/plans/`. Link to
the design for contract details. Update an existing plan for the same scope
and preserve verified progress.
