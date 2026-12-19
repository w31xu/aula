import { existsSync } from 'node:fs';
import type { AgentBackend, RunInput } from '../types.ts';
import {
  type Connection,
  format,
  fragment,
  messageText,
  type Options,
  type Packet,
  record,
  runProcess,
  text,
} from './process.ts';

type PiOptions = Options & { provider?: string };
type Binding = ReturnType<Options['bindings']['read']>;

function sessionArgs(binding: Binding) {
  if (binding.reference === null) {
    return ['--session-id', binding.sessionId];
  }
  if (!existsSync(binding.reference)) {
    throw new Error('Missing Pi session file');
  }
  return ['--session', binding.reference];
}

function toolArgs(permissions: Options['permissions']) {
  if (permissions === 'full') {
    return [];
  }
  return permissions === 'bash' ? ['--tools', 'bash'] : ['--no-tools'];
}
function args(options: PiOptions, binding: Binding, input: RunInput) {
  return [
    '--mode',
    'rpc',
    '--no-extensions',
    '--no-mcp',
    '--no-skills',
    '--no-context-files',
    '--no-prompt-templates',
    ...toolArgs(options.permissions),
    ...sessionArgs(binding),
    ...(options.provider === undefined ? [] : ['--provider', options.provider]),
    '--model',
    options.model,
    '--append-system-prompt',
    `${input.instructions}\n${format(input)}`,
  ];
}

async function state(child: Connection) {
  child.send({ type: 'get_state', id: 'state' });
  for (;;) {
    const packet = await child.receive();
    if (packet.id === 'state' && packet.type === 'response') {
      if (packet.success !== true) {
        throw new Error('Cannot open Pi session');
      }
      return record(packet.data);
    }
  }
}

function answer(packet: Packet, current: Packet | undefined) {
  const messages: unknown = packet.messages;
  if (!Array.isArray(messages) || current?.role !== 'assistant' || current.stopReason !== 'stop') {
    throw new Error('Missing Pi turn result');
  }
  const final = record(messages.at(-1));
  if (
    final.role !== 'assistant' ||
    final.stopReason !== 'stop' ||
    !Array.isArray(current.content)
  ) {
    throw new Error('Pi turn failed');
  }
  return current.content
    .map(record)
    .filter((item) => item.type === 'text')
    .map((item) => fragment(item.text))
    .join('');
}

async function prompt(child: Connection, { message, signal }: RunInput) {
  signal.throwIfAborted();
  child.send({ type: 'prompt', message: messageText(message), id: 'input' });
  function cancel() {
    child.send({ type: 'abort', id: 'abort' });
  }
  signal.addEventListener('abort', cancel, { once: true });
  let current: Packet | undefined;
  try {
    for (;;) {
      const packet = await child.receive();
      if (packet.type === 'response' && packet.id === 'input' && packet.success !== true) {
        throw new Error('Pi rejected input');
      }
      if (packet.type === 'message_end') {
        current = record(packet.message);
      }
      if (packet.type === 'agent_end') {
        return answer(packet, current);
      }
    }
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export function createPiBackend(options: PiOptions): AgentBackend {
  return {
    async run(input) {
      const binding = options.bindings.read(input.agentId);
      const request = { command: 'pi', args: args(options, binding, input), input, options };
      return runProcess(request, async (child) => {
        const session = await state(child);
        const file = text(session.sessionFile);
        if (
          session.sessionId !== binding.sessionId ||
          (binding.reference !== null && file !== binding.reference)
        ) {
          throw new Error('Pi session mismatch');
        }
        if (binding.reference === null) {
          options.bindings.bind(binding, file);
        }
        return prompt(child, input);
      });
    },
  };
}
