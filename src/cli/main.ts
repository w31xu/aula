#!/usr/bin/env node
import { resolve } from 'node:path';
import { ConfigError, loadConfig } from '../config.ts';
import type { AgentDetails, RemovedAgent } from '../protocol.ts';
import { version } from '../version.ts';
import { ClientError, call, directory, identify, RequestRejectedError } from './client.ts';
import { checkBackends, doctor } from './doctor.ts';
import { inspectCommand, resetGuidance } from './guidance.ts';
import { type Args, parse, UsageError, usage } from './options.ts';
import { formatResult } from './output.ts';
import { send, show } from './requests.ts';
import { callingTurn } from './turn.ts';

async function changeLink({ command, values: { home, to } }: Args, name: string) {
  if (command === 'link' && !to) {
    throw new UsageError(command);
  }
  const agents = await directory(home);
  const { id } = agents.get(name, 'worker');
  const botId = to === undefined ? undefined : agents.get(to, 'bot').id;
  return call<AgentDetails>(home, `/agents/${id}/${command}`, 'POST', { botId });
}
async function create(values: Args['values'], name: string) {
  const { home, backend, role, workspace, instructions } = values;
  const hasValidRoleOptions =
    role === 'bot'
      ? workspace === undefined && instructions === undefined && values.bot === undefined
      : role === 'worker' && Boolean(workspace) && values.bot !== '';
  if (!backend || !hasValidRoleOptions) {
    throw new UsageError('create');
  }
  return call<AgentDetails>(home, '/agents', 'POST', {
    name,
    role,
    backend,
    workspace: workspace === undefined ? undefined : resolve(workspace),
    instructions,
    description: values.description,
    botId: values.bot === undefined ? undefined : await identify(home, values.bot, 'bot'),
  });
}

async function agentCommand(input: Args) {
  const { command, values, args } = input;
  const { home } = values;
  const [name] = args;
  if (args.length !== 1 || !name) {
    throw new UsageError(command);
  }
  if (command === 'create') {
    return create(values, name);
  }
  if (['link', 'unlink'].includes(command)) {
    return changeLink(input, name);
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
      throw new ClientError(
        `${cause.message}\nCheck the agent state and session: ${inspectCommand(home, name)}`,
        { cause },
      );
    }
    throw new ClientError(resetGuidance(home, name, id, sessionId), { cause });
  }
}

async function list({ args, values }: Args) {
  const { home, all, bots, workers, bot } = values;
  const selectors = [all, bots, workers, bot].filter((value) => value !== undefined);
  if (args.length > 0 || selectors.length !== 1 || bot === '') {
    throw new UsageError('list');
  }
  const { agents, get } = await directory(home);
  if (bot !== undefined) {
    get(bot, 'bot');
    return agents.filter((agent) => agent.bot === bot);
  }
  if (all) {
    return agents;
  }
  const role = bots ? 'bot' : 'worker';
  return agents.filter((agent) => agent.role === role);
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
  if (command === 'list') {
    return list(input);
  }
  if (command === 'show') {
    return show(input);
  }
  return agentCommand(input);
}
async function main() {
  if (process.argv.length === 3 && ['--version', '-V'].includes(process.argv[2] ?? '')) {
    process.stdout.write(`${version()}\n`);
    return;
  }
  const input = parse();
  if (input.showHelp) {
    usage(input.command);
    return;
  }
  if (callingTurn(input.values.home) && input.command !== 'send' && input.command !== 'list') {
    throw new ClientError('Only list and send are available during a turn');
  }
  if (input.command === 'doctor backends') {
    return checkBackends(input);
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
    usage(error.command, true);
  } else {
    const MESSAGE =
      error instanceof ConfigError || error instanceof ClientError
        ? error.message
        : 'Server request failed';
    process.stderr.write(`${MESSAGE}\n`);
    process.exitCode = 1;
  }
}
