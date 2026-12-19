#!/usr/bin/env node
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError, loadConfig } from '../config.ts';
import { ClientError, call, identify } from './client.ts';

const HELP = new Map([
  ['', 'COMMAND\n\nCommands: create, list, inspect, doctor'],
  ['doctor', 'COMMAND\n\nCommands: configs'],
  ['doctor configs', '[--check]\n\nValidate local settings and print their sources.'],
  ['list', '--all\n\nList current agents.'],
  ['create', 'NAME --backend BACKEND [--workspace PATH] [--instructions TEXT]'],
  ['inspect', 'NAME\n\nShow saved settings and agent state.'],
]);

const OPTIONS = new Map([
  ['list', ['all']],
  ['doctor configs', ['check']],
  ['create', ['backend', 'workspace', 'instructions']],
]);

class UsageError extends Error {}
function usage(command: string, isInvalid = false) {
  const name = command ? `aula ${command}` : 'aula';
  const text = `Usage: ${name} ${HELP.get(command)}

Options:
      --home PATH  Select the installation (default: ~/.aula).
  -h, --help       Show this help and exit.
`;
  if (isInvalid) {
    process.stderr.write(`Invalid arguments.\n${text}`);
    process.exitCode = 2;
    return;
  }
  process.stdout.write(text);
}

function parse() {
  const { values, positionals } = parseArgs({
    options: {
      home: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      all: { type: 'boolean' },
      check: { type: 'boolean' },
      backend: { type: 'string' },
      workspace: { type: 'string' },
      instructions: { type: 'string' },
    },
    allowPositionals: true,
  });
  const command = positionals.splice(0, positionals[0] === 'doctor' ? 2 : 1).join(' ');
  const help = HELP.get(command);
  if (help === undefined) {
    throw new UsageError(command.startsWith('doctor ') ? 'doctor' : '');
  }
  const options = Object.keys(values).filter((key) => key !== 'home' && key !== 'help');
  if (values.home === '' || options.some((key) => !OPTIONS.get(command)?.includes(key))) {
    throw new UsageError(command);
  }
  const hasArgs =
    positionals.length + options.length > 0 ||
    (command === 'doctor configs' && values.home !== undefined);
  return { command, values, args: positionals, showHelp: values.help || !hasArgs };
}
type Args = ReturnType<typeof parse>;

async function agentCommand({ command, values, args }: Args) {
  const { home, backend, workspace, instructions } = values;
  const [name] = args;
  if (args.length !== 1 || !name) {
    throw new UsageError(command);
  }
  if (command === 'create' && backend && workspace !== '') {
    return call(home, '/agents', 'POST', {
      name,
      backend,
      workspace: workspace === undefined ? undefined : resolve(workspace),
      instructions,
    });
  }
  if (command === 'inspect') {
    return call(home, `/agents/${await identify(home, name)}`);
  }
  throw new UsageError(command);
}

async function execute(input: Args) {
  const {
    command,
    values: { home },
    args,
  } = input;
  if (command === 'doctor configs' && args.length === 0) {
    return loadConfig(home);
  }
  if (command === 'list' && args.length === 0) {
    return call(home, '/agents');
  }
  return agentCommand(input);
}
async function main() {
  const input = parse();
  if (input.showHelp) {
    usage(input.command);
    return;
  }
  const output = await execute(input);
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}
try {
  await main();
} catch (error) {
  if (error instanceof UsageError) {
    usage(error.message, true);
  } else if (
    error instanceof Error &&
    'code' in error &&
    String(error.code).startsWith('ERR_PARSE_ARGS')
  ) {
    usage('', true);
  } else {
    const MESSAGE =
      error instanceof ConfigError || error instanceof ClientError
        ? error.message
        : 'Server request failed';
    process.stderr.write(`${MESSAGE}\n`);
    process.exitCode = 1;
  }
}
