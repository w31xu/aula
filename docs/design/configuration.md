# Configuration

An installation has one home directory and one required file, `config.toml`.
The [configuration module](../../src/config.ts) owns validation, defaults,
path resolution, and source tracking. It can run without a server or a
database. See the [implementation plan](../plans/configuration.md) for
the checks that cover this contract.

The [workspace proposal](collaboration.md#workspaces) moves workspace
selection from backend settings to agent creation.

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
model names. Run `aula doctor configs --check`
before starting the server.

Use TOML tables for scope and lowercase snake_case for keys. Put units
after the quantity and any `min` or `max` suffix last. Unknown tables and
keys are errors. The configuration module maps file keys to TypeScript
values. Source paths use the original TOML names.

| Field | Required | Rule |
| --- | --- | --- |
| `backends` | Yes | Configure at least one of `codex`, `pi`, or `agy`. |
| `backends.<name>.model` | Yes | Supply a nonblank model name. |
| `runtime.concurrency` | No | Limit concurrent actor turns to a positive safe integer. Defaults to 1. |
| `runtime.handler_timeout_ms` | No | Request cancellation after 1–2,147,483,647 ms. Defaults to 1,800,000 ms (30 minutes). |

Aula reads no settings from environment variables. Executable paths,
permissions, and provider credentials stay outside this file.

In the [collaboration proposal](collaboration.md#sending-from-a-turn),
the server passes its resolved home to the CLI as part of a live turn.
This routes calls to the originating installation without changing the
startup configuration or the operator's home selection.

## Offline check

```sh
aula doctor configs --check
aula doctor configs --home /path/to/installation
```

The first command checks the default installation. The second checks the
specified directory. With no arguments, `aula doctor configs` prints help.

The check reads the file on disk and prints the settings a new server would
load. A running server may still use an earlier snapshot. The check opens
neither the socket nor the database and never starts a backend.

The default output shows values and sources in a table. Use `--json` for
the fields below.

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
the role. The server provisions a [bot workspace](collaboration.md#workspaces)
using the actor ID. Workers require an existing directory. The CLI resolves
relative paths before submission. Optional worker instructions default to
empty text and cannot contain null characters. Saved definitions keep the
selected model across restarts.
