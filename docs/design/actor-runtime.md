# Actor Runtime

Aula runs TypeScript actors in one Node.js process. Each actor handles one
message at a time. While one handler awaits I/O, other actors can run.

A **message** is an immutable value. A **delivery** records the work of
processing that message. Each actor has a **mailbox** of deliveries ordered
by arrival. The **dispatcher** chooses whose turn runs next. The
**supervisor** creates and restarts actor instances independently.

## Actor contract

```typescript
type ActorRef = Readonly<{ id: string }>;
type Receipt = Readonly<{ id: string; sequence: number }>;

type Outgoing = Readonly<{
  receiver: ActorRef;
  content: string;
  inReplyTo?: string;
}>;

type Reply = Readonly<{ type: 'reply'; content: string }>;

type Message = Readonly<
  Outgoing & {
    id: string;
    sender: ActorRef | null;
    createdAt: number;
    causationId?: string;
    localInputId?: string;
    originalContent?: string;
    outcome?: 'reply' | 'silent' | 'discarded';
  }
>;

type ActorContext = Readonly<{
  self: ActorRef;
  attempt:number;
  signal: AbortSignal;
  request: (operationKey: string, message: Outgoing) => Receipt;
  send: (operationKey: string, message: Outgoing) => Receipt;
  spawn: (operationKey: string, behaviorKey: string) => ActorRef;
}>;

type Behavior = (message: Message, context: ActorContext) => Promise<Outgoing | Reply | { type: 'defer' } | void>;
type BehaviorFactory = (self: ActorRef) => Behavior;
```

A factory synchronously creates one behavior. It runs before the runtime
claims the message, so it must not perform business side effects.

A behavior can cache data in private memory. Correctness must never depend
on that memory surviving between turns. Replacing an instance preserves the
actor ID and mailbox.

Only the runtime accesses its SQLite tables. Business state uses separate
transactions, so an update can commit before the runtime acknowledges
the message. Use the input message ID to deduplicate or reconcile business
effects across attempts.

Inside a handler, `send` and `spawn` commit immediately or throw. The context
expires when the handler settles. Return a `Reply` to answer the current input,
an `Outgoing` envelope for a final send to an explicit receiver, or nothing
to acknowledge without output. Handle incoming replies in later turns.

## One message from acceptance to completion

### Accept

The host calls `send(requestId, message)` or `spawn(requestId, behaviorKey)`.
A receipt confirms durable acceptance. Processing may still be pending.

Each operation has a stable identity. Reuse it when retrying the same work.

| Origin | Identity |
| --- | --- |
| External request | External, operation kind, request ID |
| Handler call | Internal, input message ID, operation kind, operation key |
| Final send | Final, input message ID |

Check committed operations first. Identical requests return the original
receipt or reference, even if the target has since stopped or filled up.
Conflicting arguments fail. Attempts share the same keys. Changing a key
can repeat an effect.

Require well-formed Unicode for behavior keys, content, and reply references.
For a new immediate send, copy the envelope and reject blank or oversized content,
unknown or disabled targets, and mailboxes at their ordinary input limit.
Never wait for capacity. In one transaction, store the message, pending
delivery, operation identity, and receipt. Assign a unique message ID,
creation time, and increasing sequence per receiver.

The runtime supplies the sender and triggering input ID (`causationId`).
External input has a null sender. The caller can identify a different
request being answered with `inReplyTo`. Deliver a frozen copy, including
nested references.

`context.request` accepts a [collaboration request](collaboration.md#reserving-room-for-results).
It reserves space at the sender
for the eventual result while preserving FIFO order. A reserved result
can enter a stopped or failed actor's mailbox. See the
[completion rules](collaboration.md#completion-and-recovery) for atomic
result delivery and late arrivals.

### Dispatch

The head is the earliest pending, processing, or prepared delivery by
sequence. Deferred inputs stay outside the queue. Only a `pending`
head is eligible. An older `processing` or `prepared` delivery blocks every
later message, including after a restart.

Use an Akka-style shared ready queue. With one execution slot, actors A and B
ready in that order, and mailboxes `[A1, A2]` and `[B1]`, the order is **A1, B1, A2**.

1. Queue an enabled actor once at the tail if its head is pending and it
   has no active turn. Never invoke a handler from `send` or `spawn`.
2. On a later event-loop turn, reserve a slot and recheck eligibility.
   Release the slot if the actor is no longer eligible. Otherwise reuse
   the behavior or create it now. If initialization fails, release the slot
   and leave the head pending.
3. Claim the head by marking it `processing` and incrementing its attempt
   number in one transaction. Invoke the handler once after confirmation.
4. Release the slot when the turn ends. Recheck affected mailboxes after
   every turn, lifecycle change, and operator decision. Always recheck the
   receiver when a send is confirmed, including by readback or duplicate
   request.

### Complete

```text
pending ──claim──► processing ──acknowledge──► completed
                       │                           ▲
                    prepare                      apply
                       │                           │
                       └────────► prepared ────────┘
```

A turn owns its input through the completion writes. No other turn or
operator decision can intervene. Invalid output, including a reply that
exceeds the message size limit, counts as handler failure.

- A `defer` leaves the local input open outside the queue. It requires
  another outstanding result for that input. A result turn consumes its
  own result even when it defers the input again. Otherwise completing or
  discarding a result closes both deliveries atomically.
- A void return acknowledges the input without output.
- A reply to external input commits the reply text and acknowledgment
  in one update to the delivery. It creates no message or mailbox work.
- Completing a collaboration request commits a reserved result even
  for a silent outcome. It skips prepare and apply.
- A reply to an ordinary actor message becomes a final send to the sender.
  The input ID supplies both `inReplyTo` and `causationId`.

The host can call `runtime.request(requestId)` to read the original external
message, delivery status, and reply. An unknown send returns `undefined`.
A null reply means no reply has committed. Check the status to distinguish
unfinished work, discard, and completion without output.

A valid final envelope takes two commits so a rejected send can be retried
without running the handler again.

1. **Prepare** saves the envelope and its final message ID on the source
   delivery. This records intent only.
2. **Apply** uses that same ID to commit all send records and complete the
   source together. A self-send can use the mailbox capacity freed by the
   departing input.

If the target refuses the send, keep the output prepared and record the
target and reason. No receipt exists. Release the execution slot and hold
the head for an explicit decision. Stopping the source does not cancel its
output. A stopped target still rejects new sends.

## Actor lifecycle

The runtime persists one of three states per actor. Only `enabled` actors
accept new messages and begin turns. The supervisor creates a behavior
only when dispatching a pending head.

- **Spawn** commits a never-reused actor ID, registered behavior key,
  `enabled` state, and operation result together. Return the reference.
- **Stop** (`await runtime.stop(id)`) persists `stopped`, waits for the active
  turn, then drops the instance. Pending deliveries stay in the mailbox.
- **Start** (`runtime.start(id)`) rejects an active turn and leaves an enabled
  actor alone. For a stopped or failed actor, require a factory and persist
  `enabled`. Held inputs still need review. Both calls reject unknown IDs
  and new lifecycle changes during shutdown.

Following Erlang/OTP's approach to isolation, a handler failure affects
only its actor. Drop the instance and hold the input for review. Create a
fresh instance on the next eligible dispatch. If the factory is missing or
throws, mark the actor `failed`. Keep persisted keys registered. Version 1
has no key migration.

## Storage and recovery

A standalone runtime owns its SQLite connection. When embedded in the
[server](server.md#persistence-and-recovery), it borrows the server's
connection. In both cases, use one synchronous connection in exclusive
locking mode per database. Acquire the file lock with an exclusive
transaction before enabling lock retention or accessing the schema.
Refuse a second owner and retain the lock until the connection closes.

Create new databases with the current schema. Reopen databases with the
same schema for recovery. Cross-version schema migration is unsupported.

Keep transactions short. Never invoke application code or await I/O inside
a transaction. Confirm each write and update scheduling state before yielding.

### When a write fails

Each runtime write transaction replaces a single SQLite row with a unique token.
If commit reports an error and the transaction has ended, read that row
immediately. A matching token confirms all writes in the transaction,
including the operation result or delivery revision. The exclusive owner
performs this check before another write can replace the token.

Roll back any still-open transaction. Retry only a confirmed rollback
caused by SQLite busy or locked errors, at most three attempts in total.
An unreadable token leaves the outcome unknown. Never retry a business
rejection automatically.

Keep the slot through a claim or completion retry. Reuse the same result
and IDs. Never rerun a handler to recover a write.

If a storage error persists or the outcome cannot be established, stop
dispatch and reject further operations across the runtime. Report the
failure to the host. Resume only in a fresh process after recovery.

### Restore from SQLite

At startup, reconcile every mailbox before dispatch. Standalone runtimes
then dispatch automatically. The server defers dispatch until startup
succeeds, including across asynchronous recovery steps. Recovery requires no
behavior instance. Even a stopped or failed source can have its saved output
applied or its held input resolved.

| Head | Action |
| --- | --- |
| Pending | Schedule when eligible. |
| Processing | Hold for review. The handler may have run or the process may have died before invocation. |
| Prepared | Apply the saved output unless a rejection was recorded. |
| Completed or discarded | Skip terminal history. |

### Resolve a held delivery

Use `listUnresolved()` to inspect held inputs, attempts, revisions, committed
operations, output, and failure reason. Live turns are excluded. Check
external effects first. Pass the input message ID, the observed revision,
and a lowercase decision to `resolve`. Read the head again after a refusal.
`resolve(messageId, revision, decision)` checks the head, state, and revision
in the same transaction as the decision. Reject stale decisions and heads
owned by a turn. Each change advances the revision, including a refused
reapply.

| Decision | Required head | Result |
| --- | --- | --- |
| Complete | Processing | Confirm success when no required output is missing. |
| Retry | Processing | Return the same head to pending for a new attempt. |
| Reapply | Prepared | Retry only the saved send. |
| Discard | Processing or prepared | Abandon the input and any unsent output. |

For a valid retry or discard, invalidate the instance before committing
the decision. Even if the write rolls back, never reuse that instance.
Complete and reapply preserve a healthy instance. No decision undoes
committed sends or spawns.

Two full mailboxes can reject each other's outputs. Increase capacity and
explicitly reapply both, or discard one and reapply the other once space
is available. Freeing space alone never retries a recorded rejection.

## Operations

- `inspect()` lists all persisted actors, including stopped and failed ones.
  `inspect(id)` adds failure reason, head, pending count, ordinary occupancy, outstanding results, and limit.
- Write one JSON object per runtime failure to stderr with `level` set to
  `error`, a fixed `operation` and `reason`, and actor and message IDs when
  available. Exclude payloads, raw exceptions, and stacks.
- Set `handlerTimeoutMs` to request cancellation through `context.signal`
  once per turn. Use an integer from 1 to 2,147,483,647 milliseconds.
  By default handlers have no deadline. A late return completes normally
  and a throw follows the failure path. Stop and shutdown wait without
  forcing cancellation. A handler that never settles can block either
  call until process exit.
- Graceful shutdown rejects new external work and stops new claims. Committed
  requests still return their original receipts while active turns finish.
  Leave queued messages on disk. Only the owner closes the connection.

Acceptance is durable. Each claim allows at most one handler invocation.
Only an explicit retry permits a new attempt. Business effects can outlive
a crash. Retained history and receipts consume disk even with bounded mailboxes.
