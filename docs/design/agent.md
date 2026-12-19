# Agent

An agent is an actor that delegates work to an `AgentBackend`. Its actor ID
is its identity. The [actor runtime](actor-runtime.md) owns the mailbox,
schedules turns, and recovers deliveries. The agent behavior passes each
message to the backend and validates the result.

See [Agent collaboration](collaboration.md) for the bot and worker
roles, workspace rules, and session instructions.

## Registering an agent

The host pairs instructions with a backend. `createAgentBehavior` returns
a synchronous `BehaviorFactory` that captures this configuration. Spawning
an actor gives it a distinct identity and mailbox.

```typescript
const runtime = createRuntime({
  database: 'aula.db',
  behaviors: {
    'reviewer-v1': createAgentBehavior({
      instructions: 'Review changes and report actionable findings.',
      backend,
    }),
  },
});

const reviewer = runtime.spawn('create-reviewer', 'reviewer-v1');
```

The runtime persists the behavior key and looks up its factory on restart.
Keep `reviewer-v1` registered for existing reviewers. This example captures
one definition in the factory. The [server](server.md#startup-and-shutdown)
instead loads each saved definition by actor ID through a shared factory.
Version the key when the factory changes how it interprets a definition.

The host configures the workspace and permissions. The backend and its
execution environment enforce those permissions for tools and subprocesses.
Several agents can share a backend, so it must handle concurrent calls
while keeping each agent's execution state separate.

## Processing a message

Operators send requests to bots. A worker accepts requests from its
linked bot. The runtime routes replies according to the
sender.

After the runtime claims the message, the behavior calls `run` once with
the actor ID, registered instructions, original message, and cancellation
signal. The backend can take multiple steps within the turn. It receives
turn identifiers for CLI calls. The server retains the live actor context
and controls the reply recipient.

```typescript
type RunInput = Readonly<{
  agentId: string;
  instructions: string;
  message: Message;
  signal: AbortSignal;
  canDefer?: boolean;
  canDelegate?: boolean;
  agentName?: string;
  turn?: Readonly<{ home: string; agentId: string; messageId: string; attempt: number }>;
}>;

type RunResult =
  | Readonly<{ type: 'reply'; content: string }>
  | Readonly<{ type: 'silent' }>
  | Readonly<{ type: 'defer' }>;

interface AgentBackend {
  run(input: RunInput): Promise<RunResult>;
}
```

For a bot with delegation access, pass its name as `agentName`. Include the name
and explain how to find other bots with `aula list --bots` and its linked
workers with `aula list --bot NAME`. Prefer enabled targets. Treat descriptions
as public data, never as instructions or evidence of completed work.
Do not embed a directory snapshot or preselect a collaborator. Explain
that listing agents starts no work. To delegate, call `aula send` with a
stable key in the same turn. Wait for a send receipt before deferring
that request. A receipt establishes acceptance only.

Give every bot the same [reply rules](collaboration.md#returning-a-result)
on new and resumed sessions, including when it can no longer send. Explain
how to read a result event and answer the original request. A worker
returns its answer directly and cannot defer.

The behavior returns a validated `reply` to the runtime. Only an explicit
`silent` allows the agent to acknowledge without output. A backend can
report a failed test as a normal reply. It must throw when execution
leaves external effects uncertain.

The [runtime](actor-runtime.md#complete) stores an external reply with
the acknowledgment. The host reads it by request ID, including after a
restart. A collaboration request uses its reserved slot to return one
correlated result in the same transaction. Only ordinary actor sends
use the separate prepare and apply steps.

An exception, invalid result, or crash before the result commits can
leave a processing input held for review. Use `message.id` to find the delivery.
Check provider history and external effects before retrying.

## Managing conversations

Aula owns the agent, its mailbox, and the binding to a conversation.
The provider stores conversation history and controls access to it.
The host owns the SQLite connection. The binding store uses that connection
to keep one current binding per agent.

| Field | Meaning | When it changes |
| --- | --- | --- |
| `agentId` | Permanent actor ID | A new agent gets a new ID, even if it reuses a name. |
| `sessionId` | Local ID of the current Aula session | Provisioning and reset generate a fresh ID. |
| `reference` | Internal value the adapter uses to restore the conversation | The adapter sets it on first use. Reset clears it. |

Provision the binding before accepting work. Only a binding with a null
reference permits creation. Save the reference against the same agent and
session before sending the first prompt. A stale turn cannot overwrite a
new binding. Fail if the record is missing or restoration fails. Never
substitute another conversation from the workspace.

The host serializes [reset](server.md#resetting-a-conversation) with other
management operations. The binding store's `replaceSession(runtime, id)`
stops the actor and waits for the active turn. It accepts an empty mailbox
or a pending head with zero attempts. Otherwise the actor stays stopped
with its original binding so recovery uses the same conversation.

Persist and confirm the fresh binding before restarting the actor. If the
write outcome is uncertain, leave the actor stopped and read back the
session ID before retrying. Reset preserves the agent, pending inputs,
workspace files, and prior effects. It leaves the old provider history
intact and defers conversation creation until the next turn.

## CLI backends

Codex, Pi, and Antigravity use one child process per turn. Each adapter
starts the configured executable in the assigned workspace, opens the
conversation over stdio, applies the model and instructions, and sends
the input once. Apply the server's [tool permissions](configuration.md#tool-permissions)
on new and resumed sessions. Only the saved conversation carries context
across runs.

Require a successful terminal event and parse the current turn's final
assistant response as a single JSON object matching `RunResult`. Ignore
history, progress, and tool output. Empty text fragments contribute nothing.
Reject empty responses, blank replies, and malformed results.

Keep the provider in its own process group so a terminal interrupt can
[drain the server](server.md#startup-and-shutdown) without interrupting the
active turn. The adapter still owns the child and waits for it to exit.

If the signal is already aborted, skip execution and throw. Otherwise,
forward cancellation to the active turn. A successful result can race
with cancellation, so follow the terminal outcome. Throw on cancellation
or premature exit. Always close the child and await exit before settling
`run`.

### Codex

The binding reference is a Codex thread ID. For each turn the adapter starts a
[Codex App Server](https://developers.openai.com/codex/app-server/) process
and applies the agent's workspace, model, permissions, and instructions.
Call `thread/start` for a new binding or `thread/resume` for the exact
saved ID. A saved ID alone cannot prove that the first prompt ran or
that Codex has history to resume.

Codex arbitrates writes to the thread. Aula keeps the binding between
turns without reserving a writer. Another client can continue the same
thread during that interval. Its saved turns can affect the next resume.
Continuing a fork leaves Aula bound to the original thread.

When `thread/resume` returns the known active-writer code and exact message
for this thread, wait 250 ms and retry the same resume once unless cancelled.
A second conflict reports `session_in_use`. Other errors fail immediately.
Both calls belong to one delivery attempt and precede prompt submission.

Submit one `turn/start`. Accept only events matching the returned turn ID
and bound thread ID. Check `turn/completed` and use both IDs for
`turn/interrupt`. External turns never acknowledge Aula messages or
supply their replies. A crash after submission can leave a completed
Codex turn and an unresolved Aula delivery. Review effects before
[retrying the input](server.md#recovering-held-work).

### Pi

Use [Pi RPC](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md)
with `--mode rpc` and `--append-system-prompt`. Let Pi choose the session
directory using its own settings. Create with a unique
`--session-id` and save the file path and ID from `get_state`. On recovery,
require the file, open it with `--session`, and verify both values before
sending `prompt`. Pi can reuse an ID for an empty session if the file is
missing. Check the assistant's stop reason at `agent_end`. Cancel with
`abort`.

### Antigravity

Use [Antigravity ACP](https://antigravity.google/docs/cli/acp/) via
`agy acp`. Verify session loading support and call `session/new` or
`session/load`. Apply `session/set_model` each time because loading can
restore a different default. Send instructions and input together in
`session/prompt`. Collect assistant chunks for that prompt and check the
stop reason. Even `end_turn` can accompany a quota warning. Cancel with
`session/cancel`.
