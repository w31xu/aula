# Agent

An agent is an actor that delegates work to an `AgentBackend`. Its actor ID
is its identity. The [actor runtime](actor-runtime.md) owns the mailbox,
schedules turns, and recovers deliveries. The agent behavior passes each
message to the backend and routes the result.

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
Keep `reviewer-v1` registered for existing reviewers. Changes to the
instructions or backend semantics require a new key.

The host configures the workspace and permissions. The backend and its
execution environment enforce those permissions for tools and subprocesses.
Several agents can share a backend, so it must handle concurrent calls
while keeping each agent's execution state separate.

## Processing a message

Every turn starts with a message. The host sends scheduled checks and
external events through the same mailbox. External sends have no sender,
so any request that may produce a reply must go through an entry actor
that forwards the request and consumes the response.

After the runtime claims the message, the behavior calls `run` once with
the actor ID, registered instructions, original message, and cancellation
signal. The backend can take multiple steps within the turn. It receives
no actor context and cannot choose the reply recipient.

```typescript
type RunInput = Readonly<{
  agentId: string;
  instructions: string;
  message: Message;
  signal: AbortSignal;
}>;

type RunResult =
  | Readonly<{ type: 'reply'; content: string }>
  | Readonly<{ type: 'silent' }>;

interface AgentBackend {
  run(input: RunInput): Promise<RunResult>;
}
```

For `reply`, the behavior returns a final envelope addressed to
`message.sender` with `inReplyTo` set to `message.id`. The runtime records
`causationId`. For `silent`, the behavior completes without sending a
message. The caller receives no completion notice.

The backend can report a failed test or denied operation as a normal
result. It must throw if execution leaves external effects uncertain.

An exception, a missing or invalid result, or a reply without a sender
leaves the input held for review. A crash before the runtime saves the
result can leave the same uncertainty. Reconcile external effects using
`message.id` before retrying the input.

Once the runtime saves a reply, recovery only concerns delivery. If the
recipient is stopped or its mailbox is full, the runtime holds the prepared
reply for [resolution](actor-runtime.md#resolve-a-held-delivery). Reapplying
it never calls the backend again.

## Managing conversations

The host passes an open, file-backed SQLite connection to `createBindings(db)`.
The binding store manages only its own table. The host owns the connection
and closes it after all users finish, including when initialization fails.

For a stateful backend, provision a durable record for each new agent
before accepting work. Only a record
marked as new permits initial creation. The backend saves the provider's
conversation ID before sending the first prompt. The ID alone cannot
prove that the prompt ran or that the provider saved any history.

All clients of one installation share the same authority and conversation
history. Fail explicitly if the record is missing or
the conversation cannot be safely restored. Never fall back to the most
recent conversation in the workspace.

The host serializes session replacement with other lifecycle operations.
The binding store's `replaceSession(runtime, id)` performs these steps.

1. Await `runtime.stop(id)`. Proceed only if `runtime.inspect(id)` reports
   a stopped actor and either an empty mailbox or a pending head with zero
   attempts. This keeps retries in their original conversation.
2. Persist a fresh local binding with no provider reference. If the outcome
   is uncertain, keep the actor stopped and check the stored session ID
   before retrying.
3. Call `runtime.start(id)` once the new binding is confirmed. Queued
   messages now run in the fresh conversation.

A fresh conversation starts without prior dialogue or derived summaries.
The agent keeps its identity, mailbox, and workspace files. Switching
sessions leaves stored history and previous external effects intact.

## CLI backends

Codex, Pi, and Antigravity use one child process per turn. Each adapter
starts the configured executable in the assigned workspace, opens the
conversation over stdio, applies the model and instructions, and sends
the input once. Only the saved conversation carries context across runs.

Require a successful terminal event and parse the current turn's final
assistant response as a single JSON object matching `RunResult`. Ignore
history, progress, and tool output. Empty text fragments contribute nothing.
Reject empty responses, blank replies, and malformed results.

If the signal is already aborted, skip execution and throw. Otherwise,
forward cancellation to the active turn. A successful result can race
with cancellation, so follow the terminal outcome. Throw on cancellation
or premature exit. Always close the child and await exit before settling
`run`.

### Codex

Use [Codex App Server](https://developers.openai.com/codex/app-server/)
with developer instructions. Initialize the client, then call
`thread/start` or `thread/resume` with the saved thread ID. A new thread
may have no resumable history until its first turn runs. Match events to
the thread and turn returned by `turn/start`, check `turn/completed`, and
use both IDs for `turn/interrupt`.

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
