import { setTimeout as delay } from 'node:timers/promises';
import { SessionInUseError } from '../../failure.ts';
import { version } from '../../version.ts';
import type { AgentBackend, RunInput } from '../types.ts';
import {
  format,
  messageText,
  type Options,
  type Packet,
  record,
  runProcess,
  text,
} from './process.ts';
import { createRpc } from './rpc.ts';

function sandbox(permissions: Options['permissions']) {
  if (permissions === 'full') {
    return 'danger-full-access';
  }
  return permissions === 'workspace-write' ? 'workspace-write' : 'read-only';
}
type Rpc = ReturnType<typeof createRpc>;

function codexError(method: string, params: Packet, error: unknown) {
  if (method !== 'thread/resume') {
    return;
  }
  const { code, message } = record(error);
  if (code === -32600 && message === `thread ${params.threadId} already has an active writer`) {
    return new SessionInUseError();
  }
  return;
}

async function resumeThread(rpc: Rpc, params: Packet, signal: AbortSignal) {
  try {
    return await rpc.call('thread/resume', params);
  } catch (error) {
    if (!(error instanceof SessionInUseError)) {
      throw error;
    }
    // Allow a closing client to release its writer before any prompt is submitted.
    await delay(250, undefined, { signal });
    return rpc.call('thread/resume', params);
  }
}

async function openThread(rpc: Rpc, options: Options, input: RunInput) {
  const binding = options.bindings.read(input.agentId);
  await rpc.call('initialize', { clientInfo: { name: 'aula', version: version() } });
  rpc.notify('initialized', {});
  const config = {
    cwd: options.workspace,
    model: options.model,
    sandbox: sandbox(options.permissions),
    approvalPolicy: 'never',
    developerInstructions: `${input.instructions}\n${format(input)}`,
  };
  const response =
    binding.reference === null
      ? await rpc.call('thread/start', config)
      : await resumeThread(rpc, { ...config, threadId: binding.reference }, input.signal);
  const id = text(record(response.thread).id);
  if (binding.reference === null) {
    options.bindings.bind(binding, id);
  } else if (binding.reference !== id) {
    throw new Error('Unexpected Codex thread');
  }
  return id;
}

function assistantText(event: Packet, threadId: string, turnId: string) {
  if (event.method !== 'item/completed') {
    return;
  }
  const params = record(event.params);
  if (params.threadId !== threadId || params.turnId !== turnId) {
    return;
  }
  const item = record(params.item);
  if (item.type === 'agentMessage' && item.phase !== 'commentary') {
    return text(item.text);
  }
  return;
}

function isTurnComplete(event: Packet, threadId: string, turnId: string) {
  if (event.method !== 'turn/completed') {
    return false;
  }
  const params = record(event.params);
  if (params.threadId !== threadId) {
    return false;
  }
  const turn = record(params.turn);
  if (turn.id !== turnId) {
    return false;
  }
  if (turn.status !== 'completed') {
    throw new Error('Codex turn failed');
  }
  return true;
}

async function execute(rpc: Rpc, options: Options, input: RunInput) {
  const threadId = await openThread(rpc, options, input);
  const early: Packet[] = [];
  input.signal.throwIfAborted();
  const response = await rpc.call(
    'turn/start',
    { threadId, input: [{ type: 'text', text: messageText(input.message) }] },
    (event) => {
      early.push(event);
    },
  );
  const turnId = text(record(response.turn).id);
  let answer = '';
  function cancel() {
    rpc.request('turn/interrupt', { threadId, turnId });
  }
  const { signal } = input;
  signal.addEventListener('abort', cancel, { once: true });
  try {
    if (signal.aborted) {
      cancel();
    }
    for (;;) {
      const event = early.shift() ?? (await rpc.next());
      if (isTurnComplete(event, threadId, turnId)) {
        return answer;
      }
      answer = assistantText(event, threadId, turnId) ?? answer;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export function createCodexBackend(options: Options): AgentBackend {
  return {
    run(input) {
      return runProcess({ command: 'codex', args: ['app-server'], options, input }, (connection) =>
        execute(createRpc(connection, codexError), options, input),
      );
    },
  };
}
