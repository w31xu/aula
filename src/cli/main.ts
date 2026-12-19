#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { ConfigError, loadConfig } from '../config.ts';

const HELP = [
  `Usage: aula [OPTIONS] COMMAND

Commands:
  doctor       Diagnose configuration issues.`,
  `Usage: aula doctor [OPTIONS] COMMAND

Commands:
  configs      Validate local settings and show their sources.`,
  `Usage: aula doctor configs [OPTIONS]

Check configuration offline and print effective settings as JSON.

Options:
      --check      Check the default installation unless --home is set.`,
];

function usage(level: number, isInvalid = false) {
  const options = level === 2 ? '' : '\n\nOptions:';
  const text = `${HELP[level]}${options}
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

function main() {
  const { values, positionals } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      check: { type: 'boolean' },
      home: { type: 'string' },
    },
    allowPositionals: true,
  });
  const commands = ['doctor', 'configs'];
  let level = 0;
  for (const name of positionals) {
    if (name !== commands[level]) {
      return usage(level, true);
    }
    level++;
  }
  if (values.home === '' || (values.check && level < commands.length)) {
    return usage(level, true);
  }
  if (values.help || level < commands.length || (!values.check && values.home === undefined)) {
    return usage(level);
  }
  const config = loadConfig(values.home);
  process.stdout.write(`${JSON.stringify(config, null, 2)}\n`);
}

try {
  main();
} catch (error) {
  if (error instanceof ConfigError) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  } else {
    usage(0, true);
  }
}
