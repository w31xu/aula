import type { createRuntime } from './actor/runtime.ts';
import type { Message } from './actor/types.ts';
import type { Permissions, resolveAgentConfig } from './config.ts';

type Runtime = ReturnType<typeof createRuntime>;
export type AgentSummary = {
  id: string;
  name: string;
  role: 'bot' | 'worker';
  description: string | null;
  backend: string;
  status: string;
  reason: string | null;
};
export type ListedAgent = AgentSummary & { bot: string | null };
export type RemovedAgent = Pick<AgentSummary, 'id'>;
export type AgentDetails = AgentSummary &
  ReturnType<typeof resolveAgentConfig> & {
    permissions: Permissions;
    canDelegate: boolean;
    occupancy: number;
    outstanding: number;
    limit: number;
    workspace: string;
    bot?: string | null;
    workers?: string[];
    sessionId: string;
    backendSessionBound: boolean;
    backendSessionId?: string;
  };
export type Head = NonNullable<ReturnType<Runtime['inspect']>['head']>;
export type RequestState =
  | { status: 'pending' | 'completed' | 'discarded' }
  | { status: 'running'; runningAgents?: string[] }
  | {
      status: 'blocked';
      reason: string;
      head: Head;
      blocker: string;
      blockerName: string;
      queuedBehindHead: boolean;
    };
export type RequestResult = RequestState & {
  requestId: string;
  message: Message;
  reply: string | null;
};
export type RequestProgress = {
  cursor: string;
  status: 'pending' | 'running';
  runningAgents?: string[];
};
export type RecentRequest = {
  requestId: string;
  createdAt: number;
  status: RequestState['status'];
};
export type HeldMessage = ReturnType<Runtime['listUnresolved']>[number] & {
  agent: Pick<AgentSummary, 'id' | 'name'>;
};
export type Resolution = ReturnType<Runtime['resolve']>;
