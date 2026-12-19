# Configuration implementation plan

Use the [configuration design](../design/configuration.md) as the contract.
Keep configuration independent of the server, SQLite, and provider processes.
Exercise the module with temporary directories and the CLI in a child process.

## 1. Installation and settings

- [x] Resolve installation paths without reading or creating files.
- [x] Validate `config.example.toml` in lint, including scoped snake_case keys and complete coverage of supported settings.
- [x] Load and validate `config.toml`, apply defaults, and return immutable
  values, sources, and paths. Remove application environment settings.

Check default and relative homes with a missing or malformed file. Verify
that an explicit default has source `file` and that a reload leaves previous
snapshots unchanged. Reject invalid settings without echoing their values.

## 2. Agent settings

- [x] Read the model from the configured backend. Validate the role and
  [workspace rules](../design/collaboration.md#workspaces). Only workers
  accept a project directory and explicit instructions.

Change the file after loading. Confirm resolution uses the original snapshot,
accepts a worker project and rejects an unavailable directory,
an unconfigured backend, or malformed creation options. Keep persistence
and provider execution outside this module.

## 3. Offline diagnostics

- [x] Check effective settings with `doctor configs` and executable access
  with `doctor backends`. Support the default home and `--home PATH`.
- [x] Support help at each level and separate usage errors from invalid files.

Check the JSON report, output streams, and exit codes with an isolated home.
Verify help skips validation and diagnostics leave the installation untouched.
Run `npm run format`, `npm run check`, and `npm run knip` before committing.
