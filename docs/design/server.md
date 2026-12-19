# Server

One foreground server owns each Aula installation. It runs the
[actor runtime](actor-runtime.md) and [agent backends](agent.md).
Each agent is one actor. Each external request is one message. The
runtime stores the reply on that message's delivery when it completes.

See the [Aula User Guide](../usage.md) for installation and local CLI usage.

The [role rules](collaboration.md#roles-and-links) limit external requests
to bots. Operators retain management
and recovery access to workers. The examples below use the current CLI.

## Running Aula

Prepare the [configuration](configuration.md) and run `npm start` in the
project directory. In another terminal, create an agent and send a request.

```sh
aula create alice --role bot --backend codex
aula list --all
aula inspect alice
aula send alice "Summarize our conversation"
```

Startup requires a private home directory and rejects an empty path.
To select another installation, use `npm start -- --home PATH` and pass the
same `--home PATH` to the CLI. Clients resolve the socket path without
loading settings or starting a server. Help, `aula --version` (`-V`) and the
[configuration and backend checks](configuration.md#offline-check) work offline.

If the client cannot connect, identify the installation and suggest
checking `--home` and the server. Preserve recovery guidance for operations
with an uncertain outcome.

Every CLI command prints its own help when invoked without arguments,
with `-h`, or with `--help`. Include commands, options, and defaults.
Declare each command's usage and allowed options together. Accept global
options on every command. Reject options from other commands even when
help is requested. On an option error, show help for the recognized command.
Fall back to the command group or the top-level help for unknown commands.
Prefer long options such as `--home PATH` or `--home=PATH`. Reserve short
options for familiar conventions like `-h`. Use `--` to end option parsing.

Use human-readable output by default. Pass `--json` for structured results.
Write help and results to stdout and diagnostics to stderr. Exit with
0 for success, 1 for an operational failure, and 2 for invalid arguments.

## Agents and conversations

The CLI selects agents by name only. Even a UUID-shaped name is a name.
For an existing agent, look up its permanent actor ID once through
`GET /agents`. Keep that ID for the entire operation, including reconnects.
A new command using a reused name selects the new agent. Resolve both
names in `link` from the same directory snapshot. If a lookup fails,
identify the supplied name and expected role, then suggest `list --bots`,
`list --workers` or `list --all` for the same installation. The server
still validates the link when applying the change.

| Command | Effect |
| --- | --- |
| `create NAME --role ROLE --backend BACKEND` | Save a [resolved definition](configuration.md#startup-and-agent-creation) and provision the agent. |
| `link WORKER --to BOT` | Link a worker to one bot. |
| `unlink WORKER` | Clear a link while preserving the session. |
| `list --all` | List all current agents. |
| `list --bots`, `list --workers` | List the selected role. |
| `list --bot NAME` | List the workers currently linked to this bot. |
| `inspect NAME` | Show the definition, links, agent and session IDs, state, failure reason, and both capacity counts. |
| `stop NAME` | Wait for the active turn and preserve queued inputs. |
| `start NAME` | Enable a stopped or failed agent and schedule eligible work. |
| `reset NAME` | Start a fresh conversation with the same identity, files, and unattempted inputs. |
| `remove NAME` | Retire the agent and release its name. Keep history and session bindings. |

Validate the role before looking up a bot or contacting the server.
Only workers accept `--workspace`, `--bot` and `--instructions`. A worker
requires a workspace. Invalid combinations exit with code 2.

Bare `list` shows help. Choose exactly one selector. The CLI filters one
`GET /agents` snapshot by role or linked bot name. An unknown name or
a worker supplied to `--bot` is an error. An empty list prints
`No matching agents.` or `[]` with `--json`.

Sort by name. Always show name, role, backend and status. Include the bot
column when workers are present. Include reason and description only
when populated by at least one row. Use `-` for missing cells. JSON keeps
all fields, including the permanent ID and nulls for missing values.
Never list workspace paths, session details or instructions. All callers
get identical output for the same snapshot and options.

Lead agent details with name, role, status and links. Omit empty optional
text. Report the server's current backend `permissions` and whether the role
and mode allow the agent to initiate collaboration (`canDelegate`). This grant
does not imply that an agent is running or that every target is eligible.
Show ordinary inputs and outstanding results against their separate
limits. Keep agent and session IDs last for reset and handoff checks.
The agent ID is the underlying actor ID. Quote names that could be confused
with placeholders or list separators in text output. JSON keeps the original names.

Read lifecycle state from the runtime. Serialize management and recovery
decisions per agent and reject new submissions during a change. Require
an empty mailbox before retirement. Outstanding results and deferred
inputs prevent both reset and retirement. A worker with an open request
must finish it before unlinking.

### Using a Codex thread outside Aula

`aula inspect NAME` reads the [local binding](agent.md#managing-conversations)
without opening a provider session. Every agent has an Aula `sessionId`.
`backendSessionBound` reports whether Aula has saved a provider reference.
Only Codex exposes the reference as `backendSessionId`. A binding does
not confirm that history exists or that a writer holds the session.

For a planned handoff, wait for `aula stop NAME` to finish. Aula preserves
queued inputs and rejects new requests while stopped. Continue the same
thread in Codex, release its writer, then run `aula start NAME`. The next
eligible turn can use context added outside Aula. External turns never
complete Aula requests. Starting an agent does not resolve a [held input](#recovering-held-work).

### Resetting a conversation

For `reset NAME`, the CLI reads the current local session ID from
`GET /agents/:id` and sends it as `expectedSessionId`. The server checks
it inside the serialized operation, before stopping the actor. Reject a
missing value with HTTP 400 and a mismatch with HTTP 409. Neither changes
the actor or its binding. On a match, follow the
[session replacement rules](agent.md#managing-conversations).

Reset can stop an agent before discovering unresolved work. On rejection,
show the reason and suggest `inspect NAME` to check the state and binding.
Use `start NAME` to resume the existing conversation if stopped. Resolve
any held input separately.

If the reset response is lost or the server returns HTTP 500, the CLI
exits with code 1 and reports the original agent and session IDs. It
does not retry or infer success from a later read. Use `inspect NAME`
and verify the agent ID before comparing sessions. A different Aula
session ID means a replacement occurred. If the agent is stopped, use `start NAME`.
A protocol retry must keep both original IDs. Running `reset NAME`
again is a new request and can replace the conversation again.

## Requests

```sh
request_id=$(aula send alice "Summarize our conversation" --detach)
aula show "$request_id"
aula show --agent alice --limit 5
```

For operator sends, verify that the name identifies a bot before printing
a request ID or submitting work. A bot turn can also target a linked
worker. The server enforces the role and link rules on submission.

For operator requests, the CLI generates a request ID or accepts
`--id REQUEST_ID`. Print it to
stderr before submission. IDs must fit in 512 UTF-8 bytes and cannot be
blank, span lines, contain NUL, or equal `.` or `..`. The request ID identifies
the external send. The runtime assigns a separate message ID for delivery
and recovery.

### Acceptance

Check existing receipts before admission. The same request ID, actor ID,
and content return the original receipt even after retirement. A different
target or content is a conflict.

For a new request, require a published agent with no management operation
in progress. Call `runtime.send` directly without yielding. The runtime
checks actor state and mailbox capacity and commits the input and receipt
together. Client disconnects and Ctrl-C never cancel accepted work.

### Results

`send` waits for completion and prints the reply. Silent completion leaves
stdout empty. With `--detach`, print the request ID to stdout after
acceptance and exit. With `--json`, return the same result as `show`
when waiting, or the request ID and `accepted` status when detached.
A blocked or discarded result still exits with status 1.

Distinguish a rejected submission from a lost receipt. If acceptance is
unknown, check the original request ID. After acceptance, a blocked input
is already stored. Do not send another copy. Recovery targets the blocking
head, which can be an earlier message.

Use `show REQUEST_ID` to retrieve the request, status, and any committed
reply, even after removal. An unknown ID returns HTTP 404. After a
disconnect, check this ID before retrying. Never retry by resolving a
name again. A retry requires the original target ID, request ID, and content.

In text output, lead with the request ID and status. Show the input and
reply as readable text, distinguish silent completion and keep recovery
guidance for blocked requests. Leave the internal message, receiver and
delivery fields in JSON. Empty request lists print `No requests.`

For a running request, `show REQUEST_ID` also prints `Running Agents`.
The JSON field `runningAgents` contains a sorted array of distinct agent
names. Omit it for other statuses. Include only live turns handling this
request, its outstanding delegations or their results. A busy agent doing
unrelated work does not count. Follow delegations from a running turn
even before it defers, since another slot can already be handling them.

For example, when Alice waits for Bob and Bob waits for Reviewer, the
original request shows Reviewer. As each result is handled, the name
changes to Bob and then Alice. Parallel turns appear together. Derive
the names from the current request snapshot without storing a history.

### Following progress

Use `aula show REQUEST_ID --follow` to wait for completion, discard or a
block. Print the current pending or running state and changes to the set of
running agents on stderr. Print the final snapshot once on stdout with the
same exit status as `show`. The flag requires a single request ID.
With `--json`, wait quietly and return one JSON result.

An operator's `send` shows the same progress after acceptance when stdout
and stderr are terminals. Detached sends, turn sends, JSON output and
redirected sends keep their existing behavior. Ctrl-C ends the wait only.
Use the original ID to follow again. Progress is a snapshot and short
transitions may be missed between reads.

### Request status

`show --agent NAME` lists request IDs, submission times, and statuses.
Select external requests for the current actor in descending mailbox
sequence before applying `--limit` (default 10, range 1–100).

Read the request with `runtime.request(requestId)`. Derive the first
matching status from the delivery and current mailbox in one synchronous
read. Store no separate request state.

| Status | Condition |
| --- | --- |
| `completed` | The delivery committed with a reply or no output. |
| `discarded` | An operator discarded the input. |
| `running` | A live turn owns this input or a dependency. |
| `blocked` | No branch can proceed because of a held head or disabled actor. |
| `pending` | The input or a dependency is queued and can proceed. |

Use `GET /requests/:id?wait` to wait quietly for a terminal or blocked state.
For live progress, `GET /requests/:id?follow` returns the current active
status, running names if applicable and an opaque cursor. Pass it back as
`?follow=CURSOR` to wait until the visible snapshot differs. Check on
subscription and on runtime changes, including claim, without a timer.
Always return a full terminal or blocked result without a cursor.
Follow each deferred input to its outstanding requests or queued results.
Stopping a coordinator leaves downstream work free to run. Once a result
queues at the stopped coordinator, that branch is blocked. A turn draining
during `stop` still owns its input until it settles. A running branch takes
priority over queued work. When no branch can proceed, report the blocking actor's
ID and name, the head, and the reason. For a blocked request,
`queuedBehindHead` is true only if the original input is pending behind
another message. A deferred input can wait for a result at the original
agent. Both reads use the same durable state. Disconnecting cancels only
the wait.

For blocked work, `send` and `show` identify the same agent and message
and suggest recovery without resending. A successful `show` exits with
status 0 even when the request is blocked.

## Recovering held work

```sh
aula doctor held --agent alice
aula doctor resolve 972b4b19-099b-4724-9e0d-01cd207398b0 retry --revision 3
```

Use `doctor held --all` for all agents. Read `listUnresolved()` to show the
agent, message ID, revision, attempt, state, reason, input, committed
operations, saved output, and valid decisions. Live turns are excluded.
In text output, show `Status held` and the delivery stage (`processing` or
`prepared`). JSON retains the delivery stage in `status`. Explain each available
decision and print its command with the observed message ID, revision and
installation. The operator chooses one after checking external effects.
Keep the full records in JSON.

`session_in_use` means Codex reported another writer on both resume calls
during the last delivery attempt. Aula sent no prompt on that attempt.
The reason stays visible after the writer exits because Aula does not poll
the lock. JSON keeps the raw reason code.

Check earlier attempts for side effects before retrying. Close any remaining
writer and use the suggested `doctor resolve` command
with the held head's ID and revision. Check the original request with
`show REQUEST_ID`. Sending a new request queues another input behind the
head. A generic `handler_failure` does not establish whether the provider
received the prompt.

The server requests cancellation after the configured `runtime.handler_timeout_ms`.
A successful late result still commits. A failure after the deadline leaves
the input held with `handler_timeout`. Check external effects before retrying.
The deadline starts when the turn runs, excluding time spent in the mailbox.

An earlier input can block a later request. Review external effects and
pass the held message ID and observed revision to
[`resolve`](actor-runtime.md#resolve-a-held-delivery). For a direct request,
`retry` queues another attempt, `discard` abandons the input, and `complete` confirms
success without a reply. Use `complete` only when no reply is required.
Only prepared actor-to-actor sends can be reapplied.

Read back the message state before reporting success. A queued retry does not confirm
that the request finished. On rejection, show the reason. If the response
is lost, report an unknown outcome. In either case, suggest refreshing
`doctor held --all` in the same installation. Never repeat a decision
automatically or implicitly start a stopped agent.

## Persistence and recovery

The server owns one exclusive SQLite connection to `db/aula.db`. It lends
the connection to the runtime and binding store. Each module accesses only
its own tables in short synchronous transactions. The CLI and provider
processes never open the database.

| Owner | Records |
| --- | --- |
| Server | Names, immutable definitions, worker links, actor IDs, and retirement decisions |
| Actor runtime | Actors, messages, deliveries with replies, and operation receipts |
| Agent binding store | Current session IDs, instruction snapshots and provider references |

### Creation and retirement

Reserve a unique name and save the definition under a fresh creation ID.
Use that ID as the spawn key. Save the actor ID and provision its binding
before publishing the agent. Repeat interrupted creation with the same
key. The first turn opens the provider conversation. A missing binding on
a published agent is a recovery error.

Record retirement before stopping the actor. Release the name after it
stops. Retain the retired definition and actor ID for historical requests.

### Startup and shutdown

1. Load the [configuration snapshot](configuration.md#startup-and-agent-creation)
   once. Check the socket path and home permissions before opening the
   database. Acquire [exclusive ownership](actor-runtime.md#storage-and-recovery).
2. Open the runtime with dispatch deferred. Register a versioned factory
   that loads the definition by actor ID and calls `createAgentBehavior`.
3. Finish interrupted creations and retirements, verify published bindings,
   and preserve stopped and failed actors. Pending work must stay idle
   even if recovery yields to the event loop.
4. Remove a stale socket only after confirming it has no listener.
   Preserve other files. Start listening, then enable dispatch.

On startup failure, release acquired resources without running a handler.
Standalone runtimes dispatch by default.

SIGINT and SIGTERM stop admission and dispatch. Repeated signals share
the same shutdown. Release the socket, drain live turns and management
operations, then close the runtime and database. Pending work stays on disk.
On shutdown failure, log `shutdown_failure` once and exit with code 1.

A missing behavior factory rejects start and reset with HTTP 409 before
changing the actor or session. Unexpected request errors return a generic
HTTP 500 without stopping unrelated agents.
The runtime, registry, and binding store share one SQLite connection.
Use `runtime.guardStorage` for synchronous factory and binding operations
inside turns. Report fatal database errors to `runtime.failStorage` even
after a client disconnects. Stop dispatch and reject further storage
operations immediately. Leave interrupted turns for recovery.

## Local protocol

Use HTTP with JSON over an owner-only Unix socket at `<home>/aula.sock`.
Keep the home directory private. All clients share the same authority.
Limit JSON request bodies to 512 KiB. Exclude prompts, replies, and raw
provider errors from logs.

The CLI forwards [turn identity](collaboration.md#sending-from-a-turn)
as `X-Aula-Turn`, the compact JSON array `[agentId,messageId,attempt]`.
Validate the live turn before routing. All live turns can read `GET /agents`
for discovery and name lookup. This endpoint rejects query parameters.
Only a bot with delegation access can also call
`POST /requests`. Reject every other route with this header. A turn send
uses the `requestId` field as a per-input operation key. The receipt
contains the message ID used to correlate the result.
The header identifies the caller in a trusted installation. Anyone with
socket access can omit it.

| CLI | Request |
| --- | --- |
| `create` | `POST /agents` with name, role, backend and optional description, workspace, instructions and `botId` |
| `list`, `inspect` | `GET /agents`, `GET /agents/:id` |
| `stop`, `start` | `POST /agents/:id/{stop,start}` |
| `reset` | `POST /agents/:id/reset` with `expectedSessionId` |
| `remove` | `DELETE /agents/:id` |
| `send` | `POST /requests` with request ID, agent ID, and content |
| `show REQUEST_ID` | `GET /requests/:id` |
| `show REQUEST_ID --follow` | `GET /requests/:id?follow=CURSOR` for text progress, `?wait` for JSON |
| `link WORKER --to BOT` | `POST /agents/:id/link` with `botId` |
| `unlink WORKER` | `POST /agents/:id/unlink` |
| `show --agent NAME` | `GET /requests?agentId=:id&limit=:limit` |
| `doctor held` | `GET /holds` with optional `agentId` |
| `doctor resolve` | `POST /holds/:messageId` with revision and decision |
