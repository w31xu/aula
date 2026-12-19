import { randomUUID } from 'node:crypto';
import type { RecentRequest, RequestResult } from '../protocol.ts';
import { isValidRequestId } from '../request-id.ts';
import { ClientError, call, identify, RequestRejectedError } from './client.ts';
import { checkRequest, guidance } from './guidance.ts';
import { type Args, UsageError } from './options.ts';
import { callingTurn } from './turn.ts';

function lookup(home: string | undefined, id: string) {
  if (!isValidRequestId(id)) {
    throw new UsageError('show');
  }
  return call<RequestResult>(home, `/requests/${encodeURIComponent(id)}`);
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
  return call<RecentRequest[]>(home, `/requests?agentId=${id}&limit=${count}`);
}

export async function send({ values, args }: Args) {
  const { home, id: requestId = randomUUID(), detach } = values;
  const [name, content] = args;
  if (args.length !== 2 || !name || !content?.trim() || !isValidRequestId(requestId)) {
    throw new UsageError('send');
  }
  const agentId = await identify(home, name);
  if (callingTurn(home)) {
    const receipt = await call<{ id: string }>(home, '/requests', 'POST', {
      agentId,
      requestId,
      content,
    });
    process.stdout.write(`${values.json ? JSON.stringify(receipt) : receipt.id}\n`);
    return;
  }
  process.stderr.write(`${requestId}\n`);
  await submit(home, { agentId, requestId, content });
  if (detach) {
    const output = values.json ? JSON.stringify({ requestId, status: 'accepted' }) : requestId;
    process.stdout.write(`${output}\n`);
    return;
  }
  await display(values, requestId, name);
}
async function display(values: Args['values'], requestId: string, name: string) {
  const { home } = values;
  const result = await waitForResult(home, requestId);
  if (values.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }
  if (result.status !== 'completed') {
    throw new ClientError(diagnostic(home, result, name));
  }
  if (!values.json && result.reply !== null) {
    process.stdout.write(`${result.reply}\n`);
  }
}

async function submit(
  home: string | undefined,
  body: { agentId: string; requestId: string; content: string },
) {
  try {
    await call(home, '/requests', 'POST', body);
  } catch (cause) {
    if (cause instanceof RequestRejectedError) {
      throw new ClientError(`Request rejected. ${cause.message}`, { cause });
    }
    throw new ClientError(`Acceptance unknown. ${checkRequest(body.requestId, home)}`, { cause });
  }
}

async function waitForResult(home: string | undefined, requestId: string) {
  try {
    return await call<RequestResult>(home, `/requests/${encodeURIComponent(requestId)}?wait`);
  } catch (cause) {
    throw new ClientError(
      `Request accepted. Result unavailable. ${checkRequest(requestId, home)}`,
      { cause },
    );
  }
}

function diagnostic(home: string | undefined, result: RequestResult, name: string) {
  if (result.status === 'discarded') {
    return 'Request accepted, then discarded.';
  }
  if (result.status !== 'blocked') {
    throw new Error('Unexpected request status');
  }
  const { head, reason } = result;
  let queued =
    head.id === result.message.id
      ? 'Your message is waiting for recovery.'
      : `Your message is queued behind ${head.id}.`;
  if (result.blocker !== result.message.receiver.id) {
    queued = `Waiting on agent ${result.blocker} at ${head.id}.`;
  }
  return [
    `Request accepted. Agent is blocked (${reason}).`,
    `${queued} Do not resend.`,
    guidance(home, reason, head, {
      ...(result.blocker === result.message.receiver.id ? { name } : {}),
      requestId: result.requestId,
    }),
  ].join('\n');
}
