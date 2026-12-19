# Development

## Setup

Use Node.js 26 and npm. Run `npm ci` to install the locked dependencies and enable Git hooks in a Git checkout.

## Local CLI

Run `npm link` once from the repository root to make `aula` available on
your PATH. The command uses this checkout and works from any directory.
You can also run `node src/cli/main.ts` from the project root. Each command
shows help with no arguments, `-h`, or `--help`. Use `--json` in scripts.

```sh
aula doctor configs --check
aula doctor configs --home /path/to/installation
aula create alice --role bot --backend codex
aula create reviewer --role worker --backend codex --workspace . --bot alice
aula inspect alice
aula list --all
aula list --all --json
```

Copy [config.example.toml](../config.example.toml) to `~/.aula/config.toml`
and edit the backend settings. See [Configuration](design/configuration.md) for the file format and
diagnostic output. The offline check requires no running services.

## npm scripts

| Command | Purpose |
| --- | --- |
| `npm start` | Run the [local server](design/server.md). Use `npm start -- --home PATH` to select an installation. |
| `npm run dev` | Restart on source changes. |
| `npm run format` | Format TypeScript and JSON and sort imports in place. |
| `npm run lint` | Check formatting, imports, Biome rules and the TOML example. Warnings fail the check. |
| `npm run typecheck` | Run strict TypeScript checks without emitting files. |
| `npm run verify` | Run lint and type checking. |
| `npm test` | Run Node.js tests matching `test/**/*.test.ts`. |
| `npm run coverage` | Run tests and enforce 90% line, 85% branch and 90% function coverage across `src/`, including unloaded files. |
| `npm run check` | Run verification and coverage. |
| `npm run knip` | Find unused files, exports and dependencies. |
