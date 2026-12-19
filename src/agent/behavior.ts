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
      return result.type === 'reply' ? result : undefined;
    };
}
