# Aula User Guide

## Setup

Use Node.js 26 and npm. Install and sign in to the provider CLI you plan
to use (`codex`, `pi` or `agy`).

### Install the CLI

From the Aula repository root, run

```sh
npm ci
npm link
aula --version
```

`npm ci` installs dependencies and enables Git hooks. `npm link` puts
`aula` on PATH and runs it directly from this checkout. Without a link,
run `node src/cli/main.ts` from the repository root.

### Configure Aula

For a new installation, create a private home and copy the example.
If you already have a configuration, edit it in place.

```sh
mkdir -m 700 ~/.aula && cp config.example.toml ~/.aula/config.toml
```

Edit `~/.aula/config.toml`. Keep the [backends](design/configuration.md)
you use and replace the example model names. The default permissions
allow direct requests. Review [tool permissions](design/configuration.md#tool-permissions)
before enabling delegation.

Optionally check the configuration and provider commands offline.

```sh
aula doctor configs --check
aula doctor backends --check
```

### Start the server

Run `npm start` from the repository root. Keep this terminal open.
Press Ctrl+C to stop the server. For a different installation, run
`npm start -- --home PATH` and pass the same `--home PATH` to the CLI.

## Send a request

In another terminal, create a bot and send it a message. Replace `codex`
with your configured backend.

```sh
aula create alice --role bot --backend codex --description "Coordinate project reviews"
aula send alice "What can you help me with?"
```

By default, `send` waits for a reply. For longer tasks, add `--detach` and
keep the returned request ID. Use `aula show REQUEST_ID` for a snapshot or
`aula show REQUEST_ID --follow` to wait. If the request is blocked, follow
the diagnostic guidance before sending more work.

## Link a worker

Run the following from the project directory.

```sh
aula create reviewer --role worker --backend codex --workspace . --bot alice
aula list --bot alice
aula inspect alice
```

Send requests to the bot. See [collaboration](design/collaboration.md#workspaces)
for workspace and delegation instructions. Use `aula --help` for commands
and `--json` for scripts.

## Aula skill

Load the [Aula skill](../skills/aula/SKILL.md) in an external agent that
can run `aula` on PATH. For example, launch Pi from any project directory
with the absolute path to the skill in your checkout.

```sh
pi --skill /path/to/aula/skills/aula
```

Ask the agent to find a bot, delegate a task or follow an existing request.
If it skips the skill, ask it to read `skills/aula/SKILL.md` from the Aula
checkout before acting. Loading the skill does not start the server or
change tool permissions.
