---
name: review
description: Review Aula code, designs, or proposed changes for correctness, failure handling, and unnecessary complexity. Use for independent reviews and for assessing feedback before deciding what to adopt.
---

# Review

Keep the review read-only unless the user also requests changes.

Start with the relevant contract and the current files. Distinguish documented
intent from behavior demonstrated by code or tests. Evaluate each proposed
change independently, including suggestions from earlier reviews.

For stateful work, trace one normal execution and the smallest failure case
that could violate an invariant. Check what survives a crash, what can run
again, and who can resume work. For example, if a send commits before the
caller sees the receipt, check both deduplication and eventual scheduling.

Before adding a mechanism, try removing a state, branch, or dependency.
Recommend removal only if the simpler version preserves the required guarantees.
Could separate instances share mutable state through a module-level
`const` or a write to `globalThis`?

Check the decisions relevant to the diff. Can one module own a choice now
repeated across callers? What invariant needs each lock or transaction?
Can an operator identify the blocked agent and recover without resending?
For performance claims, compare the same workload before and after.

Check names against the terminology in nearby code and the public contract.
Could a caller mistake an ID for an object, misread a unit, or miss a write
behind a predicate? Could a clearer name eliminate a comment or a helper?

Lead with the most consequential findings. For each, cite the relevant
location, show the triggering sequence and impact, and suggest the smallest
correction or a test that would settle the question. Separate confirmed
defects from trade-offs. If no material issues remain, say so and note any
meaningful verification gaps. Stop there.
