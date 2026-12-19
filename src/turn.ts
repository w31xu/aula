export type Turn = Readonly<{ home: string; agentId: string; messageId: string; attempt: number }>;

export function turnHeader({ agentId, messageId, attempt }: Turn) {
  return JSON.stringify([agentId, messageId, attempt]);
}

export function turnEnvironment(turn: Turn) {
  return Object.fromEntries([
    ['AULA_TURN_HOME', turn.home],
    ['AULA_AGENT_ID', turn.agentId],
    ['AULA_MESSAGE_ID', turn.messageId],
    ['AULA_ATTEMPT', String(turn.attempt)],
  ]);
}
