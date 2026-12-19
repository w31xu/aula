import type { Message, Reply } from '../actor/types.ts';
import type { Turn } from '../turn.ts';

export type RunInput = Readonly<{
  agentId: string;
  agentName?: string;
  canDefer?: boolean;
  canDelegate?: boolean;
  turn?: Turn;
  instructions: string;
  message: Message;
  signal: AbortSignal;
}>;

export type RunResult = Reply | Readonly<{ type: 'silent' }> | Readonly<{ type: 'defer' }>;

export type AgentBackend = {
  run(input: RunInput): Promise<RunResult>;
};
