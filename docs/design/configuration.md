# Configuration

An installation has one home directory and one required file, `config.toml`.
The [configuration module](../../src/config.ts) owns validation, defaults,
path resolution, and source tracking. It can run without a server or a
database. See the [implementation plan](../plans/configuration.md) for
the checks that cover this contract.

Configuration declares the supported backend names and permission modes.
The CLI uses those names for help, and the example check requires a table
for every supported backend. The server registers one factory per name,
checked by TypeScript. Only the server loads the adapters. Each adapter
translates permissions into provider-specific settings.

Each agent gets its [workspace](collaboration.md#workspaces) at creation.

## Installation layout

```text
~/.aula/
├── config.toml
├── bots/
├── aula.sock
└── db/
    └── aula.db
```

Reserve `db/` for SQLite files. Providers manage their own session storage.
Aula stores [session bindings](agent.md#managing-conversations).

Keep the home directory private (`chmod 700 ~/.aula`).
Use `--home PATH` to select a different installation. Relative paths resolve
from the caller's working directory. `resolvePaths(home)` returns absolute
paths without reading the file or creating directories. A client can
locate the socket even if the configuration file has become invalid.

## Settings

Copy [config.example.toml](../../config.example.toml) to
`~/.aula/config.toml`. Keep the backends you use and replace the example
model names. Both [offline checks](#offline-check) work before startup.

Use TOML tables for scope and lowercase snake_case for keys. Put units
after the quantity and any `min` or `max` suffix last. Unknown tables and
keys are errors. The configuration module maps file keys to TypeScript
values. Source paths use the original TOML names.

| Field | Required | Rule |
| --- | --- | --- |
| `backends` | Yes | Configure at least one of `codex`, `pi`, or `agy`. |
| `backends.<name>.model` | Yes | Supply a nonblank model name. |
| `backends.<name>.permissions` | No | Select a [tool permission mode](#tool-permissions). Defaults to `restricted`. |
| `runtime.concurrency` | No | Limit concurrent actor turns to a positive safe integer. Defaults to 1. |
| `runtime.handler_timeout_ms` | No | Request cancellation after 1–2,147,483,647 ms. Defaults to 1,800,000 ms (30 minutes). |

Aula reads no settings from environment variables. Executable paths
and provider credentials stay outside this file.

## Tool permissions

Aula enforces [collaboration rules](collaboration.md#roles-and-links)
for each turn. The backend and its execution environment control tool
access. Operators choose a mode for each backend based on the workloads
they trust. Aula rejects new collaboration requests made with a worker's
turn identity even when the backend has `full` access.

Set `permissions` in the backend table. The default is `restricted`.
The server validates the mode at startup. Restart it to apply changes to
all bots and workers on that backend, including existing sessions.
Removing a backend table returns its saved agents to `restricted`.
Their saved models stay in use.

| Backend | Mode | Provider setting | Bot can send |
| --- | --- | --- | --- |
| Codex | `restricted` | `read-only` | No |
| Codex | `workspace-write` | `workspace-write` | No |
| Codex | `full` | `danger-full-access`, approvals disabled | Yes |
| Pi | `restricted` | `--no-tools` | No |
| Pi | `bash` | `--tools bash` | Yes |
| Pi | `full` | Default built-in tools | Yes |
| Antigravity | `restricted` | `--sandbox` | No |
| Antigravity | `full` | `--dangerously-skip-permissions`, sandbox off | Yes |

Grant `full` or Pi's `bash` only to trusted workloads. Both allow shell
commands and file changes with the server user's access. Pi extensions,
MCP, and skill loading remain disabled in all modes.

A single mode per backend keeps the policy simple. Aula provides no
per-agent overrides, tool allowlists or separate sandbox. `SOUL.md` and
worker instructions guide behavior. A workspace sets the working directory
without confining file reads. The [shared socket](collaboration.md#sending-from-a-turn)
assumes trusted local processes. If you need isolation, enforce it in the
execution environment and [verify it](../development.md#tool-boundaries).

During [collaboration](collaboration.md#sending-from-a-turn),
the server passes its resolved home to the CLI as part of a live turn.
This routes calls to the originating installation without changing the
startup configuration or the operator's home selection.

## Offline check

```sh
aula doctor configs --check
aula doctor backends --check
```

Both commands show help without arguments. Use `--home PATH` to check
another installation. Neither opens the socket or database or runs a provider.

`doctor backends` looks for each configured executable on the caller's PATH.
It exits with code 1 if any is missing. With `--json` it reports a boolean
per backend. It cannot verify credentials, models or the server's PATH.

`doctor configs` shows the values and sources a new server would load.
A running server may still use an earlier snapshot. Use `aula inspect NAME`
to check an agent's current permissions and delegation access.
Use `--json` for the fields below.

| JSON field | Contents |
| --- | --- |
| `values` | Validated settings with defaults applied. |
| `sources` | One entry per setting, keyed by field path. |
| `paths` | Absolute paths for `home`, `file`, `socket`, and `database`. |

The example explicitly sets `concurrency = 1`, so
`sources["runtime.concurrency"]` is `file`. Omit that line and the source
becomes `default` while the effective value stays the same.

## Startup and agent creation

Call `loadConfig(home)` once before opening storage or accepting work.
It validates required fields, rejects unknown keys, applies defaults, and
returns an immutable snapshot. Callers use `values` and `paths` directly.
Only diagnostics need `sources`. If reading or validation fails, stop
startup. Errors identify the file, the affected field when applicable,
and the rule that failed. They omit supplied values.

At creation, `resolveAgentConfig` selects the configured model and validates
the role. Both roles accept an optional public `--description`. Require one
nonblank line of at most 200 Unicode code points without control characters.
Save it with the definition, using null when omitted. The description is
fixed at creation and independent of tool permissions and session instructions.

The server provisions a [bot workspace](collaboration.md#workspaces)
using the actor ID. Workers require `--workspace PATH` pointing to an
existing directory. Use `--workspace .` for the current project. The CLI
rejects a missing or empty path before looking up a linked bot and resolves
relative paths before submission. The server validates the directory.
Optional worker instructions default to empty text and cannot contain
null characters. Saved definitions keep the selected model across restarts.
