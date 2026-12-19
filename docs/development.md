# Development

## Setup

Use Node.js 26 and npm. Run `npm ci` to install the locked dependencies and enable Git hooks in a Git checkout.

## Local CLI

Run `npm link` once from the repository root to make `aula` available on
your PATH. The command uses this checkout and works from any directory.
You can also run `node src/cli/main.ts` from the project root. Each command
shows help with no arguments, `-h`, or `--help`. Use `--json` in scripts.

Create a private `~/.aula` directory with mode `700`. For a new installation,
copy [config.example.toml](../config.example.toml) to `~/.aula/config.toml`
and edit the [backend settings](design/configuration.md). Check the file
offline, then start the server from the project root.

```sh
aula doctor configs --check
npm start
```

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

Shared utilities cover diagnostics, configuration, request IDs and turn
identity. Only actors, agents and the server may import `node:sqlite`.
Use `import type` or `export type` for local declarations in the protocol.
New modules can import their own files. Register cross-module dependencies
in the import check. Use relative paths ending in `.ts` for local imports. The
[import check](../scripts/check-imports.ts) covers `src/`, including
type imports, re-exports and literal dynamic imports.
Review whether each dependency belongs there even when lint permits it.

## npm scripts

| Command | Purpose |
| --- | --- |
| `npm start` | Run the [local server](design/server.md). Use `npm start -- --home PATH` to select an installation. |
| `npm run dev` | Restart on source changes. |
| `npm run format` | Format TypeScript and JSON and sort imports in place. |
| `npm run lint` | Check formatting, imports, Biome rules, module boundaries and the TOML example. Warnings fail the check. |
| `npm run typecheck` | Run strict TypeScript checks without emitting files. |
| `npm run verify` | Run lint and type checking. |
| `npm test` | Run Node.js tests matching `test/**/*.test.ts`. |
| `npm run coverage` | Run tests and enforce 90% line, 85% branch and 90% function coverage across `src/`, including unloaded files. |
| `npm run check` | Run verification and coverage. |
| `npm run knip` | Find unused files, exports and dependencies. |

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
