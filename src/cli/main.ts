#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { ConfigError, loadConfig } from '../config.ts';
import { call } from './client.ts';

const HELP = new Map([
  [
    '',
    'COMMAND\n\nCommands:\n  list          List agents.\n  doctor        Diagnose configuration issues.',
  ],
  [
    'doctor',
    'COMMAND\n\nCommands:\n  configs       Validate local settings and show their sources.',
  ],
  [
    'doctor configs',
    '[--check]\n\nCheck configuration offline and print effective settings as JSON.',
  ],
  ['list', '--all\n\nList current agents.'],
]);

function usage(command = '', isInvalid = false) {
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
  return parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      all: { type: 'boolean' },
      check: { type: 'boolean' },
      home: { type: 'string' },
    },
    allowPositionals: true,
  });
}

function requested(command: string, values: ReturnType<typeof parse>['values']) {
  if (command === 'list') {
    return values.all;
  }
  return command === 'doctor configs' && (values.check || values.home !== undefined);
}

async function main({ values, positionals }: ReturnType<typeof parse>) {
  const command = positionals.join(' ');
  if (!HELP.has(command)) {
    return usage(positionals[0] === 'doctor' ? 'doctor' : '', true);
  }
  const isList = command === 'list';
  const isCheck = command === 'doctor configs';
  if (values.home === '' || (values.all && !isList) || (values.check && !isCheck)) {
    return usage(command, true);
  }
  if (values.help || !requested(command, values)) {
    return usage(command);
  }
  const output = isList ? await call(values.home, '/agents') : loadConfig(values.home);
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}
try {
  await main(parse());
} catch (error) {
  if (
    error instanceof Error &&
    'code' in error &&
    String(error.code).startsWith('ERR_PARSE_ARGS')
  ) {
    usage('', true);
  } else {
    process.stderr.write(
      error instanceof ConfigError ? `${error.message}\n` : 'Server request failed\n',
    );
    process.exitCode = 1;
  }
}
