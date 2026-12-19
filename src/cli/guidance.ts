import { resolve } from 'node:path';
import type { Head } from '../protocol.ts';

function quote(value: string) {
  return /^[a-zA-Z0-9_./-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function cli(home?: string) {
  return home === undefined ? 'aula' : `aula --home=${quote(resolve(home))}`;
}

export function checkRequest(id: string, home?: string) {
  return `Check before resending: ${cli(home)} show -- ${quote(id)}`;
}

export function guidance(
  home: string | undefined,
  reason: string | undefined,
  head?: Pick<Head, 'id' | 'revision'>,
) {
  if (reason === 'session_in_use' && head) {
    return `Close the other client using this session, then run:\n  ${cli(home)} doctor resolve ${quote(head.id)} retry --revision ${head.revision}`;
  }
  if (reason === 'stopped' || reason === 'factory_failure') {
    return 'Check the agent with inspect before starting it.';
  }
  return `Review the held message and any external effects before choosing a decision:\n  ${cli(home)} doctor held --all`;
}

export function resetGuidance(
  home: string | undefined,
  name: string,
  id: string,
  sessionId: string,
) {
  return [
    `Reset outcome unknown. Original agent ID: ${id}. Original session ID: ${sessionId}.`,
    `Do not repeat reset. Check the agent ID and session with: ${cli(home)} inspect -- ${quote(name)}`,
    'For the same agent, a changed session ID confirms replacement.',
    'Use start only if the agent is stopped.',
  ].join('\n');
}
