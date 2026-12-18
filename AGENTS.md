# Aula

- Use npm and run TypeScript directly on Node.js 26. Include `.ts` in relative imports.
- Put application code in `src/`, tooling in `scripts/`, and Node.js tests in `test/**/*.test.ts`.
- Follow `biome.json` for style and complexity limits.
- Write code, comments, and documentation in English. Use a single-line commit message in the form `type: description`.
- Keep secrets out of logs, examples, tests, and version control.

## Design

- Prefer the simplest solution that meets the current requirements. Use Node.js built-ins when they suffice.
- Add abstractions only when they solve a concrete problem.
- Keep the implementation and its design document consistent. Update both when a contract changes.

## Verification

- Cover behavior changes with tests, including relevant failure paths.
- Run `npm run format` after editing and `npm run check` before handoff.
- Run `npm run knip` when changing dependencies or exports.
