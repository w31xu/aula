#!/usr/bin/env node
import { resolve } from 'node:path';
import { ConfigError, loadConfig } from '../config.ts';
import { ClientError, call, identify } from './client.ts';
import { type Args, parse, UsageError, usage } from './options.ts';
import { send, show } from './requests.ts';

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
  if (command === 'show') {
    return show(input);
  }
  return agentCommand(input);
}
async function main() {
  const input = parse();
  if (input.showHelp) {
    usage(input.command);
    return;
  }
  if (input.command === 'send') {
    await send(input);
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
