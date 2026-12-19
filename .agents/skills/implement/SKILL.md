---
name: implement
description: Implement an Aula feature, bug fix, refactor, or planned phase in small, tested increments. Use when the user requests code changes.
---

# Implement

Read the relevant contract, code, and tests. If a plan exists, use its
acceptance criteria for the requested scope. Check the current implementation
before relying on a completed checkbox.

For a behavior change, write a focused test first and confirm it fails for
the expected reason. For a refactor, establish passing tests for the behavior
to preserve. Make the smallest change that passes, then simplify while
keeping the tests green.

Test the guarantee at the boundary where it can fail. Control asynchronous
ordering with promises. For persistence, reopen a temporary database and
check durable results. Use a child process when the claim depends on process
exit or exclusive ownership.

Keep decisions in their owning modules. When changing a command, exercise
it as an operator and check both the output and exit status. For performance
work, repeat the baseline measurement under the same conditions.

Repeat for the requested scope. Run the checks in `AGENTS.md` before handoff.
Mark a plan item complete only when its acceptance criteria have been
verified. Report any remaining gaps and which checks passed.
