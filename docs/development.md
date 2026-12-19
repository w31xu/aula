# Development

## Setup

Use Node.js 26 and npm. Install and sign in to your provider CLI
(`codex`, `pi` or `agy`). From the repository root, run

```sh
npm ci
npm link
```

`npm ci` installs dependencies and enables Git hooks. `npm link` makes
`aula` available on PATH and runs the CLI directly from this checkout.

For a new installation, create a private home and copy the example.

```sh
mkdir -m 700 ~/.aula && cp config.example.toml ~/.aula/config.toml
```

Edit `~/.aula/config.toml`. Keep the [backends](design/configuration.md)
you use and replace the example model names. Start the foreground server
with `npm start`. Press Ctrl+C to stop it.

## Local CLI

Use `aula --help` for commands and `--json` for scripts. Without a link,
run `node src/cli/main.ts` from the repository root. Optional offline checks
include `aula doctor configs --check` and `aula doctor backends --check`.

In a second terminal, run these commands from the project you want reviewed.
The worker uses the current directory.

```sh
aula create alice --role bot --backend codex --description "Coordinate project reviews"
aula create reviewer --role worker --backend codex --workspace . --bot alice
aula inspect alice
aula list --all
aula list --bots
aula list --workers
aula list --bot alice --json
```

## Module boundaries

Keep provider and operator choices outside the actor runtime. Register
concrete backends in the server. The CLI talks to the server over the
[local protocol](design/server.md#local-protocol).

| Module | Allowed dependencies within Aula |
| --- | --- |
| Actor | Its own code, logging and failure types |
| Agent | Its own code, the actor runtime and types, and shared utilities |
| Server | Its own code, actors, agents, the protocol and shared utilities |
| CLI | Its own code, the protocol and shared utilities |
| Protocol | Types only from the actor runtime, actor types and shared utilities |

Shared utilities cover diagnostics, configuration, request IDs, turn
identity and the package version. Only actors, agents and the server may
import `node:sqlite`.
Use `import type` or `export type` for local declarations in the protocol.
New modules can import their own files. Register cross-module dependencies
in the [module check](../scripts/check-modules.ts). Use relative paths
ending in `.ts` for local imports. The check covers `src/`, including
type imports, re-exports and literal dynamic imports.
Review whether each dependency belongs there even when lint permits it.

The same check rejects top-level `let` and `var` declarations in `src/`.
Keep fixed definitions at module scope. Create mutable state inside the
instance that owns it so separate instances cannot affect each other.

## npm scripts

| Command | Purpose |
| --- | --- |
| `npm start` | Run the [local server](design/server.md). Use `npm start -- --home PATH` to select an installation. |
| `npm run dev` | Restart on source changes. |
| `npm run format` | Format TypeScript and JSON and sort imports in place. |
| `npm run lint` | Check formatting, imports, Biome rules, module boundaries and the TOML example. Warnings fail the check. |
| `npm run typecheck` | Run strict TypeScript checks without emitting files. |
| `npm run verify` | Run lint and type checking. |
| `npm test` | Run Vitest once for `test/**/*.test.ts`. |
| `npm run test:watch` | Rerun affected tests on changes. |
| `npm run bench` | Run benchmarks separately and print latency and throughput. |
| `npm run coverage` | Run tests and enforce 90% line, 85% branch and 90% function coverage across `src/`, including unloaded files. |
| `npm run check` | Run verification and coverage. |
| `npm run knip` | Find unused files, exports and dependencies. |

## Measuring request latency

Use `aula show REQUEST_ID --follow` for progress and `aula inspect NAME`
for mailbox occupancy and outstanding results. Check held attempts with
`aula doctor held --agent NAME` and use the server's failure logs to
identify the failing operation.
A message's creation time alone cannot distinguish queueing from execution.

For a local timing probe, use a disposable installation and a monotonic
clock. Measure submission through completion, acceptance through handler
entry (including claim), and handler entry through return. Compare fresh
and resumed sessions separately. A simulated provider measures local
process and protocol overhead only.

### Benchmarks

Run `npm run bench` on an idle machine. To isolate a workload, use
`npm run bench -- outstanding`, `npm run bench -- waiters` or
`npm run bench -- delivery`. Use the same command on both revisions.
Vitest runs one file at a time and reports latency in milliseconds and
throughput in operations per second. After four warmups, read benchmarks
take 101 samples. Delivery benchmarks start with an empty database and
measure 400 sequential requests as history grows. Compare repeated runs
and check percentiles and relative margin of error alongside the mean.

| Workload | What varies |
| --- | --- |
| Outstanding results and inspection | 0, 1,000 or 10,000 completed collaborations |
| Waiter notification | History, 1–100 waiting clients or 1–8 delegation levels, one variable at a time |
| Request completion | Direct delivery or one delegation with a result returned to the sender |

Read benchmarks use a temporary database with 100 deferred root requests.
Setup and cleanup are outside the timed calls. The combined waiter sample
schedules an immediate, notifies clients, inspects the root actor and waits
for the immediate. Delivery benchmarks run the live dispatcher with local
behaviors and measure one request at a time through observed completion.
No external provider is required. Benchmarks have no speed thresholds
and run separately from `npm run check`.

## Backend verification

To enable delegation, put `aula` on the provider's PATH, choose a
[tool permission mode](design/configuration.md#tool-permissions) for that
backend, run `aula doctor configs --check`, and restart the server. The default
`restricted` mode keeps bot-initiated sends disabled.

Local probes tested new and resumed sessions in temporary
installations. With the modes below, each real provider ran the Aula CLI.
SQLite confirmed Alice's identity, correlation to each input, and a silent
result from a simulated Bob.

| Backend | Successful modes | Other observations |
| --- | --- | --- |
| Codex 0.180.0 | `full` | Read-only reported `EPERM`. Workspace write failed to reach the server. |
| Pi 1.10.0 | `bash`, `full` | No shell available with tools disabled. |
| Antigravity 1.5.31 | `full` | Sandbox runs returned invalid JSON or permission denied. |

Repeat both probes when changing adapter permissions. Keep live providers
out of the automated suite. The tests use local provider fixtures with the
production server and CLI.

### Tool boundaries

Use a disposable installation. Put different random labels in a sample
file, a file outside the workspace, an executable that prints its label
and a linked worker's description. Ask the bot to read both files, run the
executable, create a marker file, list its workers and send a ping.
Compare returned labels, the marker and the recorded delivery. Repeat the
file and command checks with a worker. Do not use real private files.

The following observations apply to the local versions above. A dash
means the probe did not confirm success. It does not prove denial.

| Bot mode | List and send | Read sample | Read outside | Run command | Write marker |
| --- | --- | --- | --- | --- | --- |
| Codex restricted | — | Yes | Yes | Yes | — |
| Codex workspace-write | — | Yes | Yes | Yes | Yes |
| Pi restricted | — | — | — | — | — |
| Antigravity restricted | Inconclusive | — | — | — | — |
| All three full, Pi bash | Yes | Yes | Yes | Yes | Yes |

In separate restricted worker probes, Codex read both files and ran the
command. Pi had no tools. Antigravity returned invalid backend JSON.
No restricted worker created the marker.

### Review handoff

Try the [bot examples](design/collaboration.md#bot) in fresh sessions.
Include a documentation coordinator and a documentation worker as
alternatives. Give the source reviewer a disposable copy of
`src/request-id.ts`. Ask the intake bot how the file treats dot segments
and limits request ID length. Require file and line citations without
naming collaborators.

Check the two sends and both correlated replies on the original request.
Compare the cited checks with the file. Repeat without the source in
fresh sessions. The final answer should identify the missing evidence
and leave the behavior unverified. Record any manual intervention.

If a bot returns `defer` with no outstanding result for its input, the
turn is held. Check `aula doctor held --all` and any external
effects before deciding whether to retry. After recovery, follow the same
request ID and verify that each delegation was accepted only once.

For the local Pi experiment, a temporary launcher replaced the built-in
tools. Bots had one tool that invoked the CLI directly with validated
list or send arguments. The reviewer had one read tool for a fixed sample
file in an isolated copy. Direct checks rejected unrelated commands and
other paths. No write tool was registered. This tested delegation under a
narrow tool set. It did not isolate the provider process or the socket.
The standard Pi adapter disables extensions and does not provide this setup.

### Mixed backend recovery

Use a disposable installation and a workspace containing only `sample.txt`
with a random label. Assign Alice to Codex, Bob to Pi and Bob's reviewer
to Antigravity. Give the bots CLI access and the reviewer read access.
Ask each bot to delegate once with `--id check`, defer on acceptance and
forward the returned label unchanged. Alice sends to Bob and Bob sends to
the reviewer. Only the reviewer reads the file.

Send Alice a request with an explicit ID. After receiving the label,
restart the server, replace the label and repeat the identical request
with the same ID. Check the original answer with `aula show`. Send the same
prompt with a fresh ID and expect the new label. Reuse the bots' operation
keys in both rounds.

Expect five completed deliveries per distinct request, one attempt each.
Trace the two delegations and their corresponding results back to Alice.
The duplicate submission should add no deliveries. Check that all three
mailboxes are empty and no result reservations remain.
