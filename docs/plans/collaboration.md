# Agent collaboration implementation plan

Use the [collaboration design](../design/collaboration.md) as the contract.
Deliver each phase as a tested commit. The first milestone is creating and
inspecting a bot and a worker. The final check follows one operator request
through Alice, Bob, and Reviewer with a single execution slot.

## Scope and verification

Keep roles, links, and admission in `src/server/`. The actor runtime owns
durable delivery, capacity, and scheduling. Agent adapters carry turn
context and translate results. The CLI never opens SQLite.

Use fresh installations, real sockets, SQLite, and local provider processes.
Extend the existing tests under `test/`. Start each behavior change with a
failing test. Update help, examples, and the affected design documents in
the same phase. Run `npm run format` and `npm run check`, plus
`npm run knip` for dependency or export changes. Review the diff, request
independent review, then verify any corrections before marking it done.

Probe Codex, Pi, and Antigravity early in a temporary installation with a
nondefault home. Have each launch a harmless CLI that checks the resolved
home and three turn identifiers, then contacts the test socket. Repeat
after resuming the session. Record versions, permissions, and results.
Pi currently disables tools by default. Keep these live probes separate
from the credential-free test suite. Use the results in phase 6.

## 1. Create agents with role-specific workspaces

- [x] Require `--role` and validate the [creation options](../design/collaboration.md#workspaces).
  Remove the backend workspace setting from configuration, diagnostics,
  the example TOML, and fixtures. Resolve worker paths in the CLI.
- [x] Persist the role with the definition. Initialize bot files after
  obtaining the actor ID and before publication. Show role and workspace
  in agent details and role in the list. Reject external worker requests
  at the server, including detached sends and direct HTTP calls.
- [x] Save the bot's first successful instruction snapshot per session
  before invoking the backend. Keep worker instructions independent.
  Leave skill discovery and tool permissions unchanged.

Create a bot and an unlinked worker under a custom home. Interrupt bot
creation after spawn and after writing the first file. Recover one bot
without overwriting edits. Exercise empty and unreadable `SOUL.md`, retry,
restart, and reset. Only a new session picks up edited instructions.

Through the CLI and HTTP, verify the worker's saved instructions, untouched
project, and refusal of external sends without a receipt or delivery.
Use the behavior factory to test independent worker instructions and a
missing workspace. Exercise real worker turns through a bot in phase 6.

## 2. Link workers to bots

- [x] Support `create --bot`, `link WORKER --to BOT`, and `unlink WORKER`.
  Store links by permanent ID. Validate roles, allow at most one bot per
  worker, and show both directions in `inspect`.
- [x] Keep link changes and retirement consistent across interrupted
  creation, concurrent commands, and restart. Preserve peer state,
  workspaces, and session bindings. Keep operator management available.

Race two bots for one worker. Verify a single link survives restart.
Reject replacement without unlinking. Retire and recreate a bot under
the same name and confirm it inherits no links. Exercise plain text,
JSON, missing arguments, and help for each command.

## 3. Reserve and deliver collaboration results

- [x] Define collaboration requests, local input references, and results
  in the initial SQLite schema. Include `deferred` in the delivery status
  constraint and exclude it from the mailbox index and head queries.
  Phase 4 enables deferral. Preserve ordinary
  [final delivery](../design/actor-runtime.md#complete).
- [x] In the send transaction, charge the receiver's ordinary capacity
  and reserve the sender's result slot. Reconstruct both counts from
  durable records. Return both in `GET /agents/:id` and display them in
  plain text and JSON from `aula inspect NAME`.
- [x] Commit request completion and its one correlated result together.
  Cover replies, silent completion, operator confirmation, and discard.
  Only the runtime may use a reservation. Enqueue in FIFO order even for
  a stopped or failed sender. Release the slot on committed consumption.

Use controlled actors. Fill each limit separately. A rejected send changes
neither count. Replay a committed operation with the same key, then with
conflicting arguments. Verify one receipt and one slot. Reopen SQLite
after a lost commit response and verify one result, no recursive receipt,
and no double release. A held or retried result retains its slot.

## 4. Continue a request across turns

- [x] Enable `defer` in the runtime and agent result parser. Advertise
  it only to bots. Hold a worker's `defer` as invalid output. Verify a
  deferred input survives restart outside the queue and releases its
  ordinary slot.
- [x] Record the local input behind each collaboration request. Resolve
  `inReplyTo` through that request. Provide the bot with the result and
  the input it is answering. Keep follow-up sends on the same input.
- [x] Commit result consumption, the decision on the local input, and
  any answer together. Apply the same rules to manual resolution. Settle
  queued and late results for closed inputs without running the bot.
- [x] Reject reset or removal with deferred inputs or outstanding results.
  Prevent unlinking while the worker owes that bot an answer.

Use controlled actors and backend fixtures until phase 6.
Run the [capacity example](../design/collaboration.md#reserving-room-for-results)
with `N = 1`. A follow-up send during result processing needs another
slot. At higher capacity, interleave two operator requests, reverse the
order of worker results, and verify neither answer crosses requests.
Hold an invalid defer when only the current or unrelated results remain.

Crash after a send before defer, after defer, and after committing an
answer before notification. Reopen the database at each boundary. Confirm
that closing the original input releases queued and later results even
while stopped. Retry a held result without rerunning the worker.

## 5. Wait for results without polling

- [x] Derive the status of an open request from its delivery and the work
  it depends on. Report the actual blocking head or disabled agent.
  Keep `show` and the waiting response consistent.
- [x] Register a waiter and check status synchronously. Recheck after
  commits, holds, and lifecycle changes. Release waiters on disconnect or
  shutdown. Preserve immediate receipts for `--detach`.
- [x] Wait for a final result in JSON mode. For [text progress](../design/server.md#following-progress),
  resume from the last cursor and report changes to the running agents.

Complete a request before registration and immediately after registration.
Both cases must finish without periodic reads. Attach two waiters to one
request, disconnect one, and verify the other receives the result. Use
controlled actors to hold, stop, or fail a downstream agent and check
the reported blocker. Shut down with a waiter connected. Restart and read
the saved outcome by ID without resubmitting.

## 6. Send from a live agent turn

- [x] Pass the resolved home, `agentId`, `messageId`, and the committed
  claim's `attempt` to the backend process. Route CLI calls to that home.
  Match the identifiers to a live actor context and expire the match at
  settlement. Follow the [shared socket contract](../design/collaboration.md#sending-from-a-turn).
- [x] Return on durable acceptance for bot sends. Use `--id` as the
  operation key across retries of the same input. Check new sends against
  role and link changes without yielding between validation and admission.
  Reject management requests with turn context at the server.
- [x] Exercise the real CLI from provider fixtures. For unverified backend
  paths omit send instructions and reject bot sends. Verify bots can still
  be created and answer direct requests. Document verified support and
  limits in [development](../development.md).

Run two isolated installations with identical agent names. Verify that
both name lookup and submission reach the originating socket. Reject a
conflicting `--home`, partial context, mismatched identifiers, and expired
turns. Test management denial through the CLI and direct HTTP. An old
attempt cannot send during a retry. A valid retry with the same key
recovers the receipt without another reservation.

Reject worker-initiated sends and access to another bot's worker. Race
unlink against acceptance. Confirm worker execution uses the project's
directory and its own instructions.

Run the [Alice, Bob, and Reviewer example](../design/collaboration.md#one-request-across-several-turns)
in a separate server process at concurrency one. Pause Bob's fixture after
sending C. Begin graceful shutdown to stop dispatch, then let Bob defer.
Reopen with A and B deferred and C pending. Verify Reviewer runs once,
both bots answer the correct inputs, and the operator can retrieve one
final answer by the original ID. Check both capacity counts return to zero
and `show` returns the same answer after another restart.
