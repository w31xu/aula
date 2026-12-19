import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { loadConfig } from '../config.ts';
import type { HeldMessage, Resolution } from '../protocol.ts';
import { ClientError, call, identify, RequestRejectedError } from './client.ts';
import { DECISIONS, refreshHolds } from './guidance.ts';
import { type Args, UsageError } from './options.ts';

export async function doctor({ command, values, args }: Args) {
  const { home, agent, all } = values;
  if (command === 'doctor held') {
    if (args.length > 0 || Boolean(all) === Boolean(agent) || agent === '') {
      throw new UsageError(command);
    }
    return call<HeldMessage[]>(
      home,
      agent ? `/holds?agentId=${await identify(home, agent)}` : '/holds',
    );
  }
  const [id, decision] = args;
  const revision = Number(values.revision);
  if (
    args.length !== 2 ||
    !id ||
    !decision ||
    !Object.hasOwn(DECISIONS, decision) ||
    !Number.isSafeInteger(revision) ||
    revision < 1
  ) {
    throw new UsageError(command);
  }
  return resolveHeld(home, id, decision, revision);
}

async function resolveHeld(
  home: string | undefined,
  id: string,
  decision: string,
  revision: number,
) {
  try {
    return await call<Resolution>(home, `/holds/${encodeURIComponent(id)}`, 'POST', {
      revision,
      decision,
    });
  } catch (cause) {
    const message =
      cause instanceof RequestRejectedError
        ? cause.message
        : 'Decision outcome unknown. Do not repeat the decision.';
    throw new ClientError(`${message}\n${refreshHolds(home)}`, { cause });
  }
}

function isAvailable(name: string) {
  return (
    process.env.PATH?.split(delimiter).some((directory) => {
      const path = join(directory, name);
      try {
        accessSync(path, constants.X_OK);
        return statSync(path).isFile();
      } catch {
        return false;
      }
    }) ?? false
  );
}

export function checkBackends({ args, command, values }: Args) {
  if (args.length > 0) {
    throw new UsageError(command);
  }
  const { backends } = loadConfig(values.home).values;
  const checks = Object.keys(backends).map((name) => [name, isAvailable(name)] as const);
  const text = checks.map(([name, ok]) => `${name}  ${ok ? 'available' : 'missing'}`).join('\n');
  process.stdout.write(`${values.json ? JSON.stringify(Object.fromEntries(checks)) : text}\n`);
  if (checks.some(([, ok]) => !ok)) {
    process.stderr.write(
      'Install missing backend commands and check PATH before starting the server.\n',
    );
    process.exitCode = 1;
  }
}
