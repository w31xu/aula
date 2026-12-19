import { isAbsolute, resolve } from 'node:path';
import { ConfigError } from '../config.ts';
import type { Turn } from '../turn.ts';

export function callingTurn(home?: string): Turn | undefined {
  const {
    AULA_TURN_HOME: root,
    AULA_AGENT_ID: agentId,
    AULA_MESSAGE_ID: messageId,
    AULA_ATTEMPT: attempt,
  } = process.env;
  if ([root, agentId, messageId, attempt].every((value) => value === undefined)) {
    return;
  }
  if (
    !root ||
    !isAbsolute(root) ||
    !agentId ||
    !messageId ||
    !attempt ||
    !/^[1-9]\d*$/u.test(attempt) ||
    !Number.isSafeInteger(Number(attempt))
  ) {
    throw new ConfigError('Invalid turn context');
  }
  if (home !== undefined && resolve(home) !== root) {
    throw new ConfigError('--home conflicts with turn context');
  }
  return { home: root, agentId, messageId, attempt: Number(attempt) };
}
