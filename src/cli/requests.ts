import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isValidRequestId } from '../request-id.ts';
import { ClientError, call, identify } from './client.ts';
import { type Args, UsageError } from './options.ts';

type Result = { status: string; reply: string | null; reason?: string; head?: { id: string } };
function lookup(home: string | undefined, id: string) {
  if (!isValidRequestId(id)) {
    throw new UsageError('show');
  }
  return call<Result>(home, `/requests/${encodeURIComponent(id)}`);
}

export async function show({ values, args }: Args) {
  const { home, agent, limit } = values;
  if (args.length === 1 && args[0] && agent === undefined && limit === undefined) {
    return lookup(home, args[0]);
  }
  const count = Number(limit ?? 10);
  if (!agent || args.length > 0 || !Number.isInteger(count) || count < 1 || count > 100) {
    throw new UsageError('show');
  }
  const id = await identify(home, agent);
  return call(home, `/requests?agentId=${id}&limit=${count}`);
}

export async function send({ values, args }: Args) {
  const { home, id: requestId = randomUUID(), detach } = values;
  const [name, content] = args;
  if (args.length !== 2 || !name || !content?.trim() || !isValidRequestId(requestId)) {
    throw new UsageError('send');
  }
  const agentId = await identify(home, name);
  process.stderr.write(`${requestId}\n`);
  await call(home, '/requests', 'POST', { agentId, requestId, content });
  if (detach) {
    process.stdout.write(`${requestId}\n`);
    return;
  }
  let result = await lookup(home, requestId);
  while (result.status === 'running' || result.status === 'pending') {
    await delay(100);
    result = await lookup(home, requestId);
  }
  if (result.status !== 'completed') {
    throw new ClientError(
      [result.status, result.reason, result.head?.id].filter(Boolean).join(' '),
    );
  }
  if (result.reply !== null) {
    process.stdout.write(`${result.reply}\n`);
  }
}
