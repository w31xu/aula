# Server implementation plan

Use the [server design](../design/server.md) as the contract. Deliver each
phase as a tested commit. Reuse the [configuration module](../design/configuration.md),
offline CLI, and binding store. The first milestone is `aula list --all`
against a running server.

The [runtime reply contract](actor-runtime.md#3-replies-and-final-delivery)
and [direct agent requests](agent.md#1-agent-behavior) are prerequisites
for phase 3. Their implementation and crash tests belong to those plans.

## Module boundaries

- `src/main.ts` starts the server. `src/server/` owns the socket, database
  lifetime, agent definitions, and agent lifecycle.
- `src/actor/` owns scheduling, receipts, and delivery queries.
  `src/agent/` owns conversation bindings and provider adapters.
- `src/cli/` handles arguments, local diagnostics, HTTP requests, and output.
  It never opens SQLite or launches a server.

Use temporary homes, a real Unix socket, SQLite, and the existing runtime.
Run local provider fixtures without credentials. Run `npm run format` and
`npm run check` for each phase, plus `npm run knip` when exports or
dependencies change.

## 1. One database and a local listener

- [x] Let the runtime borrow the server's exclusive connection and defer
  dispatch until startup succeeds.
  Keep standalone ownership and automatic dispatch when given a file path.
- [x] Start the server in the foreground. Load configuration
  before opening storage. Serve the registry over the private socket.
  Wire `aula list --all` using `resolvePaths`. Update the development guide.
- [x] Drain active work on shutdown. Release the socket before closing the
  connection. Propagate fatal storage errors to the server.

Reopen a mailbox with pending work. Yield during recovery and verify zero
claims. On success, dispatch once. On recovery or listen failure, run no
handler. Verify runtime shutdown leaves a borrowed connection usable.

Start a second server while the first is idle. It must fail and the first
must still answer. Kill the owner and race two restarts. Exactly one must
serve requests. Preserve an ordinary file or unrelated listener at the
socket path even when the database lock is available.

## 2. Create and inspect agents

- [x] Resolve a relative workspace in the CLI. Use `resolveAgentConfig`
  with the startup snapshot. Reserve the name and save the definition.
- [x] Register the agent factory. Spawn once per creation ID, provision
  the binding, and publish the agent. Resume interrupted creation before
  dispatch. Fail recovery if a published binding is missing.
- [x] Implement `create` and `inspect`. Resolve names once per command.
  Show actor state without starting a provider process.

Interrupt creation after spawning and after provisioning. Recover one
visible agent, one actor, and one binding. Reject duplicate names. Use
another agent's UUID as a name and verify the CLI selects by name.

Change defaults while running. Create one agent before restart and another
afterward. Only the latter uses the new defaults. Verify the CLI still
reaches a running server if the configuration file becomes invalid.

## 3. Send a request and read its result

- [x] Send external requests directly to the selected bot. Check for an
  existing request with `runtime.request(requestId)` before admission.
  Query recent external requests by actor.
- [x] Derive [results](../design/server.md#results) from the delivery and
  mailbox. Wire `send`, `--detach`, `--id`, and both forms of `show`.

Disconnect after acceptance. Retry with the original IDs and verify one
backend call. Reject conflicting reuse. Fill the mailbox, verify that a
duplicate still succeeds, and confirm reading a result consumes no slots.
Test silent completion, list order, and filtering before the limit.

## 4. Manage existing agents

- [x] Serialize management per agent and reject new work during changes.
  Use runtime `stop` and `start`.
- [x] Check the [reset precondition](../design/server.md#resetting-a-conversation)
  before stopping the actor. Keep the original agent and session IDs
  in the CLI diagnostic on disconnect. Do not retry or query again.
- [x] Record retirement before stopping the actor. Finish interrupted
  removals before dispatch. Keep original IDs and receipts.

Stop during a live turn and confirm its reply commits. Restart a failed
actor without replaying held inputs. Verify an unattempted input survives
reset and an attempted input stays in its original conversation.

Drop the reset response, let queued work run, then restart the server.
Replay the original request and expect HTTP 409. Check that the session,
provider binding, and actor state remain unchanged. Reject a missing
precondition with HTTP 400. Race two resets against the same session and
verify only one replacement commits.

Interrupt retirement before releasing the name, restart, then reuse the
name. Old requests remain queryable by request ID. A delayed command must
never reach the replacement.

## 5. Diagnose and resolve held work

- [x] Expose held inputs through `doctor held --all` and `--agent NAME`.
  Include the blocking message, revision, and permitted decisions.
- [x] Serialize `doctor resolve` with management. Pass decisions to the
  runtime and report the observed outcome.

Hold an earlier input and verify the next request reports the correct
blocker. Reject stale or live decisions. Only `retry` reruns the handler.
Check that `complete` and `discard` leave no reply. Disconnect during a
decision and confirm the CLI never repeats it.

## 6. Verify the complete server

- [x] Run the CLI against a separate server process. Exercise help at every
  command level, argument errors, output streams, and bounded request bodies.
- [x] Restart with pending, processing, and completed requests. Preserve
  stopped and failed agents. Resume eligible pending work and hold
  interrupted inputs. Read committed replies without rerunning the backend.
- [x] Exercise SIGINT, SIGTERM, abrupt exit, and a fatal storage error.
  Interrupt a draining turn again and verify it finishes without claiming
  the next input. Confirm logs omit message bodies and raw provider errors.

Use one temporary home for the full sequence. Create an agent, send two
turns across a restart, retrieve the first reply by ID, reset, send a third
turn, then remove the agent. Confirm the conversation resumes only before
reset and historical results remain readable after removal.
