import type { BehaviorFactory } from '../actor/types.ts';
import { validateResult } from './result.ts';
import type { AgentBackend } from './types.ts';

type AgentOptions = Readonly<{ canDefer?: boolean; instructions: string; backend: AgentBackend }>;

export function createAgentBehavior({
  instructions,
  backend,
  canDefer = false,
}: AgentOptions): BehaviorFactory {
  return (self) =>
    async (message, { signal }) => {
      const result = validateResult(
        await backend.run({ agentId: self.id, instructions, message, signal, canDefer }),
        canDefer,
      );
      return result.type === 'silent' ? undefined : result;
    };
}
