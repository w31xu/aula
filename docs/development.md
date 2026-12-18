# Development

## Setup

Use Node.js 26 and npm. Run `npm ci` to install the locked dependencies and enable Git hooks in a Git checkout.

Optionally copy `.env.example` to `.env` and set `LOG_LEVEL` to `info` (default) or `silent`.

## Commands

| Command | Purpose |
| --- | --- |
| `npm start -- Ada` | Print a JSON greeting. |
| `npm run dev` | Restart on source changes. |
| `npm run format` | Format TypeScript and JSON and sort imports in place. |
| `npm run lint` | Check formatting, imports and Biome rules without writing files. Warnings fail the check. |
| `npm run typecheck` | Run strict TypeScript checks without emitting files. |
| `npm run verify` | Run lint and type checking. |
| `npm test` | Run Node.js tests matching `test/**/*.test.ts`. |
| `npm run coverage` | Run tests and enforce 90% line, 85% branch and 90% function coverage across `src/`, including unloaded files. |
| `npm run check` | Run verification and coverage. |
| `npm run knip` | Find unused files, exports and dependencies. |
