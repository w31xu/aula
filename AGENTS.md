# Aula

- Use npm and run TypeScript directly on Node.js 26. Include `.ts` in relative imports.
- Put application code in `src/`, tooling in `scripts/`, and Node.js tests in `test/**/*.test.ts`.
- Follow `biome.json` for style and complexity limits.
- Write code, comments, and documentation in English. Use a single-line commit message in the form `type: description`.
- Keep secrets out of logs, examples, tests, and version control.
- Use TOML tables for configuration scope and snake_case for keys. Put units after the quantity and bounds (`min` or `max`) last. Keep `config.example.toml` complete.

## Design

- Prefer the simplest solution that meets the current requirements. Use Node.js built-ins when they suffice.
- Add abstractions only when they solve a concrete problem.
- Keep the implementation and its design document consistent. Update both when a contract changes.

## Verification

- Cover behavior changes with tests, including relevant failure paths.
- Run `npm run format` after editing and `npm run check` before handoff.
- Run `npm run knip` when changing dependencies or exports.

## Diagnostics

- Use `logFailure` for runtime failures. Keep CLI output and startup messages at the process boundary. Never log raw exceptions, stacks, prompts or replies.
- Throw an `Error` with a safe message. Use named error types for expected failures and `{ cause }` when wrapping. Never branch on exception text.
