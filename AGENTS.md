# Aula

- Use npm and run TypeScript directly on Node.js 26. Include `.ts` in relative imports.
- Put application code in `src/`, tooling in `scripts/`, and Vitest tests in `test/**/*.test.ts`.
- Follow `biome.json` for style and complexity limits.
- Write code, comments, and documentation in English. Use a single-line commit message in the form `type: description`.
- Keep secrets out of logs, examples, tests, and version control.
- Use TOML tables for configuration scope and snake_case for keys. Put units after the quantity and bounds (`min` or `max`) last. Keep `config.example.toml` complete.

## Design

- Keep the core small. Use the simplest solution that meets a current need. Prefer Node.js built-ins.
- Respect [module boundaries](docs/development.md#module-boundaries). Use registration when several callers would otherwise select the same implementation.
- Prefer durable messages and asynchronous events. Allow eventual consistency when intermediate states are safe.
- Avoid locks where possible. Use short transactions when partial writes would break an invariant.
- Optimize only after observing a problem through user experience or measurements. Compare the same workload before and after. Keep Vitest benchmarks in `bench/**/*.bench.ts` and run them separately with `npm run bench`.
- Choose consistent, descriptive names and straightforward control flow. Omit redundant comments. Explain only non-obvious reasons.
- Keep common CLI tasks short. Use names in operator workflows, show meaningful progress and give an actionable recovery step.
- Update the relevant design document when a contract changes. Keep each change and its tests focused on one problem.

## Verification

- Cover behavior changes with tests, including relevant failure paths.
- Enforce objective rules in lint or tests. Use review for trade-offs and readability. Avoid splitting code solely to satisfy a limit.
- Run `npm run format` after editing and `npm run check` before handoff.
- Run `npm run knip` when changing dependencies or exports.

## Diagnostics

- Use `logFailure` for runtime failures. Keep CLI output and startup messages at the process boundary. Never log raw exceptions, stacks, prompts or replies.
- Throw an `Error` with a safe message. Use named error types for expected failures and `{ cause }` when wrapping. Never branch on exception text.
