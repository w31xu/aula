import { randomUUID } from 'node:crypto';
import type { RecentRequest, RequestProgress, RequestResult } from '../protocol.ts';
import { isValidRequestId } from '../request-id.ts';
import { ClientError, call, identify, RequestRejectedError } from './client.ts';
import { blockedGuidance, checkRequest } from './guidance.ts';
import { type Args, UsageError } from './options.ts';
import { displayName } from './output.ts';
import { callingTurn } from './turn.ts';

async function follow(home: string | undefined, path: string) {
  let cursor = '';
  for (;;) {
    const result = await call<RequestProgress | RequestResult>(home, `${path}?follow=${cursor}`);
    if (!('cursor' in result)) {
      return result;
    }
    cursor = result.cursor;
    const names = result.runningAgents?.map(displayName);
    process.stderr.write(names ? `Running: ${names.join(', ')}\n` : 'Pending\n');
  }
}

function lookup(values: Args['values'], id: string) {
  if (!isValidRequestId(id)) {
    throw new UsageError('show');
  }
  const path = `/requests/${encodeURIComponent(id)}`;
  if (values.follow && !values.json) {
    return follow(values.home, path);
  }
  return call<RequestResult>(values.home, values.follow ? `${path}?wait` : path);
}

export async function show({ values, args }: Args) {
  const { home, agent, limit } = values;
  if (args.length === 1 && args[0] && agent === undefined && limit === undefined) {
    return lookup(values, args[0]);
  }
  const count = Number(limit ?? 10);
  if (
    values.follow ||
    !agent ||
    args.length > 0 ||
    !Number.isInteger(count) ||
    count < 1 ||
    count > 100
  ) {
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
  const turn = callingTurn(home);
  const agentId = await identify(home, name, turn ? undefined : 'bot');
  if (turn) {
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
  await display(values, requestId);
}
async function display(values: Args['values'], requestId: string) {
  const { home } = values;
  const result = await waitForResult(values, requestId);
  if (values.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }
  if (result.status !== 'completed') {
    throw new ClientError(diagnostic(home, result));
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

async function waitForResult({ home, json }: Args['values'], requestId: string) {
  const path = `/requests/${encodeURIComponent(requestId)}`;
  try {
    if (!json && process.stdout.isTTY && process.stderr.isTTY) {
      return await follow(home, path);
    }
    return await call<RequestResult>(home, `${path}?wait`);
  } catch (cause) {
    throw new ClientError(
      `Request accepted. Result unavailable. ${checkRequest(requestId, home)}`,
      { cause },
    );
  }
}

function diagnostic(home: string | undefined, result: RequestResult) {
  if (result.status === 'discarded') {
    return 'Request accepted, then discarded.';
  }
  if (result.status !== 'blocked') {
    throw new Error('Unexpected request status');
  }
  return `Request accepted. Agent is blocked (${result.reason}).\n${blockedGuidance(home, result, 'send')}`;
}
