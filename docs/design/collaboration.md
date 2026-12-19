# Agent collaboration

This design extends the [agent](agent.md) and [server](server.md) contracts.
Bot-initiated sends require a [tool permission mode](configuration.md#tool-permissions)
that supports the CLI. The default mode permits direct conversations only.
See [backend verification](../development.md#backend-verification) for tested versions.

A bot can ask another agent for help, release its turn, and answer the
original request later. A result arrives as a message in the bot's
existing mailbox. The [actor runtime](actor-runtime.md) schedules the
next turn even when the installation has only one execution slot.

## Roles and links

Each agent has one permanent role, its own mailbox, and an independent
session and lifecycle. Bots are the entry point for external requests.

| Caller | May send new requests to |
| --- | --- |
| Operator | Bots only |
| Bot | Other bots and its linked workers |
| Worker | Nobody. It can only reply to its linked bot. |

A bot can link to many workers. A worker can link to at most one bot
and accepts no requests while unlinked. Operators can still inspect
workers, manage their lifecycle, and resolve held deliveries.

The server rejects direct operator requests to workers before enqueueing
a message or issuing a receipt. This applies to both the CLI and the
[local protocol](server.md#local-protocol), including detached sends.

```sh
aula create alice --role bot --backend codex
aula create bob --role bot --backend pi
aula create reviewer --role worker --backend codex --bot bob \
  --workspace ~/projects/aula --instructions "Review changes and report defects."
```

An operator can ask Alice to review a change. Alice can ask Bob for
help. Only Bob can send the request to Reviewer.

Only the operator changes links. Omit `--bot` to create an unlinked
worker. To switch bots, run `aula unlink WORKER` before
`aula link WORKER --to BOT`.

Check the link when accepting a request. Reject unlinking while a request
from that bot to the worker remains open. Once the result is queued for
the original bot, changing the link cannot redirect it.

Links grant no lifecycle control. Starting, stopping, or resetting an
agent preserves its links. Retiring it clears its links without affecting
its peers' lifecycles. Relinking preserves the worker's project and session,
including context from the previous bot. Use `aula reset reviewer` before
relinking if the next collaboration needs a fresh session.

Use names in the CLI and permanent actor IDs in stored links. Reusing a
name never restores a link. In `inspect NAME`, show the role, description,
absolute workspace, and either `Workers` or `Bot`. Show `none` when a bot has
no workers and `unlinked` when a worker has no bot. JSON keeps the empty
array or null.

## Finding collaborators

An operator can give either role a short public `--description` at creation.
Describe what the agent offers. Keep private instructions in `SOUL.md` or
`--instructions`. The [directory](server.md#agents-and-conversations) shows
the same agents and fields to everyone, including the caller, unlinked
workers and stopped or failed agents.

For example, Alice can find Bob by his description in `aula list --bots`.
Bob can use `aula list --bot bob` to choose a reviewer for the project.
Alice can also see Reviewer in `aula list --workers` and ask the linked bot
to coordinate the review. Reading the directory never reserves a slot
or grants permission to send.

Check the current link on each new send. If a bot addresses another
bot's worker, name the linked bot in the refusal so the caller can ask
it for help. If the worker has no current bot, report that instead. Never
redirect a request automatically.

## Workspaces

Require `--role` at creation. Each agent's role determines its workspace.
Backend settings in `config.toml` select the model.

### Bot

Aula creates a private workspace under the [installation home](configuration.md#installation-layout).
With `--home PATH`, the root is `PATH/bots/`. The default layout is

```text
~/.aula/bots/<agent-id>/
├── SOUL.md
└── skills/
```

Reject `--workspace`, `--instructions`, and `--bot` for bots. During
[creation](server.md#creation-and-retirement), obtain the actor ID, create
an empty `SOUL.md` and `skills/` directory, then publish the bot. Recovery
reuses the same ID and creates only missing entries.

Edit `SOUL.md` to define the bot's identity and working style. On the
first turn of each [session](agent.md#managing-conversations), save its
contents with the session ID before contacting the backend. A blank file
adds no instructions. A failed read fails the turn. Retry the read only
if no snapshot was saved.

Reuse the snapshot across turns, retries, and restarts. To apply edits,
run `aula reset alice`. The next turn loads the file and starts a new
provider conversation. A resumed thread may retain its original instructions.

For a project review, copy the [intake instructions](../examples/intake/SOUL.md)
and [review coordinator instructions](../examples/review-coordinator/SOUL.md)
into the respective workspaces before the first turn. Give the coordinator
a public description such as “Coordinate source code reviews” and link a
worker that can cite the project source. The examples leave collaborator
selection to the bots. Check the [tool boundaries](configuration.md#tool-permissions)
before granting access.

The bot can store skills in `skills/`. Support for discovery and execution
requires verifying each backend's loading rules and tool permissions.

### Worker

Require `--workspace` to name an existing project directory. Resolve relative
paths from the CLI's working directory. Aula creates no project files during
setup. The backend controls discovery of project instructions and skills.

Several workers can share a project. Each can have its own standing
`--instructions`, saved with its definition. Workers never inherit the
bot's instructions or skills. Aula supplies the communication protocol
separately for both roles.

For both roles, a missing workspace after publication fails the turn.
Never recreate it or switch directories silently. Reset and retirement
preserve workspace files.

## One request across several turns

Alice asks Bob for a review. Bob delegates to Reviewer.

```text
Operator ── request A ──► Alice ── request B ──► Bob ── request C ──► Reviewer
         ◄── answer A ──       ◄── result B ──     ◄── result C ──
```

1. Alice receives A, sends B, and returns `defer`. The runtime marks A
   `deferred` and releases the mailbox head and execution slot.
2. Bob sends C while answering B and defers B. Both bots can now process
   other messages. Neither polls for a result.
3. Reviewer's result for C wakes Bob. Bob answers B, which queues a
   result for Alice. Alice answers A. The operator reads the answer from
   A's original delivery.

### Sending from a turn

A bot runs `aula send NAME CONTENT [--id KEY]`. The command returns on
durable acceptance or reports refusal immediately. The server checks the
role and link for new sends and uses the live [actor context](actor-runtime.md#actor-contract).

The server passes the resolved installation home and the turn's
`agentId`, `messageId`, and `attempt` through the backend process environment
to the CLI as `AULA_TURN_HOME`, `AULA_AGENT_ID`, `AULA_MESSAGE_ID`, and
`AULA_ATTEMPT`. Use that home for every call, including name lookup. Reject a
conflicting `--home` before connecting. Match the three identifiers to a
live turn in that installation. The match expires when the handler
settles. A retry gets a new attempt number.

Reject partial, stale, or mismatched context even for reads. A live turn
may list agents, including during a worker turn or with restricted tool
permissions if the CLI is reachable. Only bots with delegation access may submit
requests. Reject all other routes with turn context, including direct HTTP
calls. Only calls without turn context follow the operator path.

The receipt ID is a message ID. Match it to `inReplyTo` on the result.
Only operator requests have a request ID for `show`.

Use `--id` as the [operation key](actor-runtime.md#accept). Reusing the
same key and arguments for the same input returns the original receipt
without reserving another slot. Conflicting reuse fails. The attempt number
never enters the key. Different inputs can reuse the same key.
Omitting `--id` generates a fresh key each time, so
repeating the command can send twice.

Enable bot sends only after verifying that the backend can run the CLI,
preserve context, and reach the correct socket in new and resumed sessions.
Otherwise omit the send instructions and reject bot sends through that
adapter. Bot creation and direct conversation remain available.

**Trust boundary.** This phase covers caller identification and message
correlation only. A process with access to the [shared socket](server.md#local-protocol)
can omit or forge context and bypass restrictions. We accept this risk
in a trusted local installation. Authentication, temporary credentials,
and socket isolation are outside this phase's design and implementation.

### Returning a result

Every accepted collaboration request produces one result message when
it ends. A hold or retry leaves the request open. A result never requires
a receipt from the bot that consumes it.

| Decision | Effect on the request | Result for the calling bot |
| --- | --- | --- |
| `reply` | Complete with an answer | `reply` with the text |
| `silent` or operator confirmation without output | Complete without an answer | `silent` |
| Operator discard | Abandon the request | `discarded` |
| `defer` | Leave the request open | None yet |

A result event carries the original request in `input`. The fields
`inReplyTo` and `from` identify the delegated request and its responder.
Use `result` and `content` to answer `input`. A `silent` or `discarded`
result supplies no answer. If the caller needs one, explain the gap
or seek more information.

When Reviewer finishes C, Bob resumes B. Bob returns
`{"type":"reply","content":"..."}` and Aula delivers the answer to Alice.
Running `aula send alice "Review the report"` opens a separate request.
If Bob then returns
`silent`, B closes without an answer. Use `send` only for new work.
A follow-up delegation during this turn also belongs to B.

Process results individually. Offer `defer` only to bots. A bot may defer
only when another result for the same input is in flight or queued.
Exclude the current result and results for unrelated inputs. Treat a
worker's `defer` or a bot's empty wait as invalid output and hold the turn.

## Reserving room for results

**Accepting a collaboration request reserves one slot at the sender until
it consumes the result.** A reservation takes no queue position or
execution slot. The result joins the same FIFO as ordinary requests when
it arrives.

Apply the existing mailbox limit `N` independently to two counts. Show
both in `inspect`. A mailbox can contain up to `N` ordinary inputs and
`N` results.

| Count | Charge one slot | Release it |
| --- | --- | --- |
| Ordinary inputs | The receiver accepts a request. | The request ends or becomes deferred. |
| Outstanding results | The bot sends a collaboration request. | The bot commits consumption of its result. |

Check both limits in the send transaction. Reject a new request immediately
if either side lacks room. The accepted request records the reservation.
Only the runtime can use it, once, for the matching result. External
requests need no return slot.

With `N = 1`, Alice can accept new work while waiting for Bob.

| Event at Alice | Ordinary inputs | Outstanding results |
| --- | --- | --- |
| Alice sends B and defers A. | 0/1 | 1/1 |
| A new user request arrives. | 1/1 | 1/1 |
| Bob's result arrives behind the new request. | 1/1 | 1/1 |
| Alice finishes the new request. | 0/1 | 1/1 |
| Alice consumes Bob's result and answers A. | 0/1 | 0/1 |

A queued, running, held, or retried result keeps its slot. A follow-up
send needs its own slot, so Alice cannot send again until the last step
in this example. Skipping a late result or discarding a held result also
releases its slot.

## Completion and recovery

Commit the request outcome and its result together. A reserved result
has a guaranteed recipient and capacity, so it skips the
[prepare and apply steps](actor-runtime.md#complete) that protect ordinary
final sends from refusal. For an operator, store the answer on the
original delivery.

For a bot, append the result at the next mailbox sequence, even if the
bot is stopped or failed. Dispatch waits until the bot is enabled.

When a result turn finishes, commit consumption and the decision on the
local input together. For example, Bob consumes C's result, completes B,
and queues Alice's result in one transaction. An operator completing or
discarding a held result turn also closes the local input and returns the
corresponding outcome to its caller.

When a local input closes, consume any remaining queued results for it
in the same commit. Record later arrivals as consumed on arrival. Both
paths release their slots immediately, even for a stopped bot, without
running a turn or changing the answer. This also covers an operator
closing an input after a crash between sending and deferring.

Notify waiters and schedule actors only after commit. On restart, recover
deferred inputs and capacity counts from durable requests and deliveries.
A deferred input never schedules itself. Timeouts and lost notifications
never release reservations. Reject reset and removal while an agent has
deferred inputs or outstanding results.

### Waiting in the CLI

The operator's `aula send` waits for the answer unless given `--detach`.
Replace periodic lookups with one waiting request. Read the durable status
and register the waiter synchronously without yielding. Recheck on relevant
changes. Return the outcome or report the blocker when progress depends
on a held delivery or a stopped or failed agent anywhere in the chain.
Disconnecting drops only the waiter. Use `show REQUEST_ID` to check the
saved result after reconnecting.
