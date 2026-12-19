# Actor runtime implementation plan

Use the [runtime design](../design/actor-runtime.md) as the contract. Deliver each phase
as a tested commit. Keep application-specific actors and external SDKs out of scope.

## Module boundaries

Keep the public API in `src/actor/runtime.ts` and shared contracts in `types.ts`.
The dispatcher owns the ready queue and execution slots. Keep `supervisor.ts`
independent. It creates behaviors on demand, invalidates instances, and
isolates failures. Only the storage modules access SQLite.

Use Node.js 26, `node:sqlite`, and `node:test`. Put tests in `test/actor/`.
Use temporary database files for persistence and recovery tests. Control
handler progress with promises so scheduling assertions do not depend on sleeps.

## 1. Persistent storage

- [x] Prove exclusive ownership with two processes before choosing a lock
  implementation. The second process must fail to open the runtime even
  while the first is idle. A new owner must succeed after the first exits.
- [x] Open one synchronous connection. Define actors, messages, deliveries,
  and operations. Enforce unique operation identities and mailbox sequences.
- [x] Implement transactional spawn and send with immutable snapshots,
  admission checks, and lookup of committed results before admission.

Verify that reopening preserves IDs, receipts, and FIFO order. Reject conflicting
keys. Force a rollback and check that no partial records survive.

## 2. Dispatch

- [x] Connect the behavior registry and supervisor to the dispatcher.
  Reserve a slot, initialize the behavior if needed, and claim the pending head.
- [x] Run one handler per turn. Support immediate context operations and
  acknowledge a void result. Recheck affected mailboxes before yielding.

Verify A1, B1, A2 with one slot and overlap across actors with two slots.
Send during a running turn and confirm eventual delivery without concurrent
turns, nested handler calls, or duplicate claims.

## 3. Replies and final delivery

- [x] Store external replies on the original delivery in the acknowledgment
  transaction. Look up a request by its external send key and recover
  the original receipt when reopening a database with the same schema.
- [x] Route internal replies to the sender as correlated final sends.
- [x] Prepare the envelope and stable output ID. Apply the send and source
  acknowledgment atomically. Record target refusals on the source.
- [x] Enforce mailbox capacity for immediate and final sends. Credit a
  departing input only for an atomic self-send.

Verify that prepare creates no receipt, a refused output blocks its mailbox,
and applying a saved result never reruns the handler.

## 4. Lifecycle and isolation

- [x] Implement stop, start, graceful shutdown, and cooperative deadlines.
- [x] Drop failed instances. Hold a failed handler's input for review.
  Leave the head pending and mark the actor failed if its factory throws.

Verify that unaffected actors progress, a stopped actor retains pending work,
and neither failure triggers an automatic retry. Confirm shutdown waits for
active turns and leaves pending messages on disk.

## 5. Recovery and operator decisions

- [x] Reconcile heads on startup before dispatch. Expose inspection and
  unresolved deliveries. Implement complete, retry, reapply, and discard
  with revision checks.
- [x] Read back uncertain commits. Retry only confirmed transient rollbacks
  within a bounded window. Stop the runtime if the outcome remains unknown.

Reject stale decisions and decisions on live turns. Verify instance invalidation
on retry and discard, recovery of two full mailboxes, and receiver scheduling
after a confirmed but initially uncertain send.

## 6. Process crash tests

- [x] Terminate a child process at each boundary and reopen the same database.
  Check persisted records, database integrity, and handler invocations.

| Interruption | Expected result |
| --- | --- |
| Before or after send commit | No records or one accepted delivery |
| After claim or during execution | Processing head awaits review |
| After prepare | Apply the saved output unless already rejected |
| During or after apply | Both the send and acknowledgment commit or neither does |
| After a recorded rejection | Restarting the target still requires explicit reapply |
| Before or after external reply commit ([agent crash tests](../../test/agent/crash.test.ts)) | A held input without a reply or a completed input with the reply |
| After acknowledgment | No replay |

Run `npm run format` and `npm run check` for each phase. Run `npm run knip`
when dependencies or exports change.
