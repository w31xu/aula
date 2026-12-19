#!/usr/bin/env node
import { resolve } from 'node:path';
import { ConfigError, loadConfig } from '../config.ts';
import type { AgentDetails, AgentSummary, RemovedAgent } from '../protocol.ts';
import { ClientError, call, identify, RequestRejectedError } from './client.ts';
import { doctor } from './doctor.ts';
import { resetGuidance } from './guidance.ts';
import { type Args, parse, UsageError, usage } from './options.ts';
import { formatResult } from './output.ts';
import { send, show } from './requests.ts';

async function agentCommand({ command, values, args }: Args) {
  const { home, backend, role, workspace, instructions } = values;
  const [name] = args;
  if (args.length !== 1 || !name) {
    throw new UsageError(command);
  }
  if (command === 'create' && role && backend && workspace !== '') {
    return call<AgentDetails>(home, '/agents', 'POST', {
      name,
      role,
      backend,
      workspace: workspace === undefined ? undefined : resolve(workspace),
      instructions,
    });
  }
  if (!['inspect', 'stop', 'start', 'reset', 'remove'].includes(command)) {
    throw new UsageError(command);
  }
  const path = `/agents/${await identify(home, name)}`;
  switch (command) {
    case 'inspect':
      return call<AgentDetails>(home, path);
    case 'remove':
      return call<RemovedAgent>(home, path, 'DELETE');
    case 'reset':
      return reset(home, path, name);
    default:
      return call<AgentDetails>(home, `${path}/${command}`, 'POST');
  }
}
async function reset(home: string | undefined, path: string, name: string) {
  const { id, sessionId } = await call<AgentDetails>(home, path);
  try {
    return await call<AgentDetails>(home, `${path}/reset`, 'POST', {
      expectedSessionId: sessionId,
    });
  } catch (cause) {
    if (cause instanceof RequestRejectedError) {
      throw cause;
    }
    throw new ClientError(resetGuidance(home, name, id, sessionId), { cause });
  }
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
  if (command === 'doctor held' || command === 'doctor resolve') {
    return doctor(input);
  }
  if (command === 'list' && args.length === 0) {
    return call<AgentSummary[]>(home, '/agents');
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
  process.stdout.write(`${formatResult(input, output)}\n`);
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
