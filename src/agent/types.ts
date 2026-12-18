import type { Message } from '../actor/types.ts';

export type RunInput = Readonly<{
  agentId: string;
  instructions: string;
  message: Message;
  signal: AbortSignal;
}>;

export type RunResult = Readonly<{ type: 'reply'; content: string }> | Readonly<{ type: 'silent' }>;

export type AgentBackend = {
  run(input: RunInput): Promise<RunResult>;
};
