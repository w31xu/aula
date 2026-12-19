# Agent implementation plan

Use the [agent design](../design/agent.md) as the contract.
Deliver each phase as a tested commit. The first milestone is a direct
request with a durable result in the [actor runtime](../design/actor-runtime.md).

## Module boundaries

Keep the contract in `src/agent/types.ts` and the behavior factory in
`src/agent/behavior.ts`. Put Codex, Pi, and Antigravity adapters under
`src/agent/backends/`. Each turn owns one process. Keep provider session
details out of the behavior and the actor runtime tables.

Use `node:test` under `test/agent/`. Exercise the real runtime with temporary
databases and use local child processes to simulate protocol responses.
Keep live CLI checks separate so the default suite needs no credentials,
network access, or model quota.

## 1. Agent behavior

- [x] Register `createAgentBehavior` with a controlled backend. Pass the
  actor ID, instructions, input message, and cancellation signal after claim.
- [ ] Return a valid `reply` to the runtime and acknowledge explicit `silent`
  without output. Hold exceptions and malformed results.

Read an external reply by request ID. For an internal reply, verify both
message references. Stop the calling actor before delivery, then reapply
the prepared reply and count one backend call. Only an explicit retry
can run a failed input again.

## 2. Durable conversation bindings

- [x] Let the host provision a new agent before its first request. Keep
  bindings keyed by agent ID on a host-owned SQLite connection.
  Repeating provisioning must preserve an existing binding.
- [x] Persist the provider reference before sending the first prompt.
  Refuse missing records, uncertain writes, and unavailable bound sessions.
- [x] Coordinate replacement with stop, inspection, and restart. Defer
  replacement unless the stopped mailbox is empty or its head is pending
  with zero attempts.

Reopen storage after provisioning and after binding. Prove that only a
confirmed new record permits creation. Verify that a pending retry stays
with its original session and an uncertain replacement leaves the agent
stopped until the binding is confirmed.

## 3. Codex App Server

- [x] Implement the first complete adapter. Start the configured executable
  in the assigned workspace, initialize it, open the thread, and send one
  prompt. Apply the instructions, model, and permission settings.
- [x] Match events to the active thread and turn. Validate the complete
  final JSON result. Handle cancellation and wait for process exit on
  both success and failure.

Verify that an unavailable thread after a crash before the first prompt
fails without creating a replacement. Race interruption against completion
and use the terminal outcome. Run the live checks below with Codex.

## 4. Pi RPC

- [x] Let Pi choose its session directory. Persist the session ID and
  exact file path before the first prompt.
  Restore by file and verify both values before submitting input.
- [x] Handle Pi completion and cancellation events. Extract shared process
  or result handling only where both adapters have identical requirements.

Remove a saved file and verify that Pi cannot silently start fresh under
the old ID. Simulate a failed turn with an earlier answer in history and
confirm that the answer is never returned. Run the live checks with Pi.

## 5. Antigravity ACP

- [x] Check session loading support, create or load the conversation, and
  select the configured model on every turn.
- [x] Ignore replayed history. Collect only current response chunks and
  validate both the stop reason and the resulting JSON. Forward cancellation.

Simulate a restored session with a different default model. Verify model
selection precedes the prompt. Reject a quota warning even when ACP reports
`end_turn`. Run the live checks with Antigravity.

## 6. Isolation and crash recovery

- [x] Run two agents concurrently on one backend. Cancel one while the
  other finishes. Check that replies, sessions, and process cleanup stay
  independent.
- [x] Verify recovery after binding and after prompt submission.
- [ ] Terminate the host on either side of the direct reply commit.
  Reopen both stores and check delivery state and prompt counts.

| Interruption | Expected result |
| --- | --- |
| Binding saved, prompt not yet sent | Hold the claimed input and verify the binding before retry |
| Prompt sent, result unknown | Hold for reconciliation without automatic replay |
| External reply written before commit | Hold the input with no visible reply |
| Reply or silent acknowledgment committed | Recover the result without another prompt |

## Live checks for each adapter

Use an isolated workspace and synthetic input. Send a random label directly
to the agent, then ask for it in a second turn. Verify the child process
changed, the conversation stayed the same, and the reply contains the
label. Request `silent` and check that the mailbox drains without a reply.
Cancel an active turn and verify the child exits. Record any unavailable
check separately from passing tests.

Previous adapter checks used Codex CLI 0.180.0,
Pi 1.10.0, and Antigravity 1.5.31 with Claude Sonnet 5.5. The crash tests
use simulated providers to reproduce the same failure points offline.

Run `npm run format` and `npm run check` for each phase. Run `npm run knip`
when dependencies or exports change.
