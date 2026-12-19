import type { Message, Reply } from '../actor/types.ts';

export type RunInput = Readonly<{
  agentId: string;
  canDefer?: boolean;
  instructions: string;
  message: Message;
  signal: AbortSignal;
}>;

export type RunResult = Reply | Readonly<{ type: 'silent' }> | Readonly<{ type: 'defer' }>;

export type AgentBackend = {
  run(input: RunInput): Promise<RunResult>;
};
