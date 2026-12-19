import type { AgentBackend, RunInput } from '../types.ts';
import {
  format,
  fragment,
  messageText,
  type Options,
  type Packet,
  record,
  runProcess,
  text,
} from './process.ts';
import { createRpc } from './rpc.ts';

type Rpc = ReturnType<typeof createRpc>;

async function openSession(rpc: Rpc, options: Options, input: RunInput) {
  const binding = options.bindings.read(input.agentId);
  const init = await rpc.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
  if (record(init.agentCapabilities).loadSession !== true) {
    throw new Error('Antigravity cannot load sessions');
  }
  const config = { cwd: options.workspace, mcpServers: [] };
  let sessionId = binding.reference;
  if (sessionId === null) {
    const created = await rpc.call('session/new', config);
    sessionId = text(created.sessionId);
    options.bindings.bind(binding, sessionId);
  } else {
    await rpc.call('session/load', { ...config, sessionId });
  }
  await rpc.call('session/set_model', { sessionId, modelId: options.model });
  return sessionId;
}

function chunk(packet: Packet, sessionId: string) {
  if (packet.method !== 'session/update') {
    return '';
  }
  const params = record(packet.params);
  if (params.sessionId !== sessionId) {
    return '';
  }
  const update = record(params.update);
  if (update.sessionUpdate !== 'agent_message_chunk') {
    return '';
  }
  const content = record(update.content);
  return content.type === 'text' ? fragment(content.text) : '';
}

async function prompt(rpc: Rpc, sessionId: string, input: RunInput) {
  const { signal } = input;
  signal.throwIfAborted();
  const content = `${input.instructions}\n${format(input)}\n\n${messageText(input.message)}`;
  function cancel() {
    rpc.notify('session/cancel', { sessionId });
  }
  signal.addEventListener('abort', cancel, { once: true });
  let output = '';
  try {
    const result = await rpc.call(
      'session/prompt',
      { sessionId, prompt: [{ type: 'text', text: content }] },
      (packet) => {
        output += chunk(packet, sessionId);
      },
    );
    if (result.stopReason !== 'end_turn') {
      throw new Error('Antigravity turn failed');
    }
    return output;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export function createAgyBackend(options: Options): AgentBackend {
  return {
    run(input) {
      const access =
        options.permissions === 'full' ? '--dangerously-skip-permissions' : '--sandbox';
      const args = ['acp', access, '--include-default-customizations=false'];
      return runProcess({ command: 'agy', args, input, options }, async (connection) => {
        const rpc = createRpc(connection);
        const sessionId = await openSession(rpc, options, input);
        return prompt(rpc, sessionId, input);
      });
    },
  };
}
