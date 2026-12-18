import type { BehaviorFactory } from '../actor/types.ts';
import { validateResult } from './result.ts';
import type { AgentBackend } from './types.ts';

type AgentOptions = Readonly<{ instructions: string; backend: AgentBackend }>;

export function createAgentBehavior({ instructions, backend }: AgentOptions): BehaviorFactory {
  return (self) =>
    async (message, { signal }) => {
      const result = validateResult(
        await backend.run({ agentId: self.id, instructions, message, signal }),
      );
      if (result.type === 'silent') {
        return;
      }
      if (message.sender === null) {
        throw new Error('Missing reply recipient');
      }
      return { receiver: message.sender, content: result.content, inReplyTo: message.id };
    };
}
