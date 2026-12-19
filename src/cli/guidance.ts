import { resolve } from 'node:path';
import type { Head, ListedAgent, RequestResult } from '../protocol.ts';

function quote(value: string) {
  return /^[a-zA-Z0-9_./-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function cli(home?: string) {
  return home === undefined ? 'aula' : `aula --home=${quote(resolve(home))}`;
}

export function listCommand(home: string | undefined, role?: ListedAgent['role']) {
  const selector = role === undefined ? '--all' : `--${role}s`;
  return `${cli(home)} list ${selector}`;
}

export function checkRequest(id: string, home?: string) {
  return `Check before resending: ${cli(home)} show -- ${quote(id)}`;
}

export function guidance(
  home: string | undefined,
  reason: string | undefined,
  head: Pick<Head, 'id' | 'revision' | 'attempt'>,
  name: string,
) {
  if (reason === 'session_in_use') {
    const steps = [
      'Another client held the backend session on the last attempt. No prompt was sent on that attempt.',
    ];
    steps.push(`Check the backend session ID: ${cli(home)} inspect -- ${quote(name)}`);
    if (head.attempt > 1) {
      steps.push('Review earlier attempts for external effects before retrying.');
    }
    steps.push(
      'Close any remaining writer, then retry the held message without resending:',
      `  ${cli(home)} doctor resolve ${quote(head.id)} retry --revision ${head.revision}`,
    );
    return steps.join('\n');
  }
  if (reason === 'stopped' || reason === 'factory_failure') {
    return `Check the agent before starting it: ${cli(home)} inspect -- ${quote(name)}`;
  }
  return `Review the held message and any external effects before choosing a decision:\n  ${cli(home)} doctor held --agent=${quote(name)}`;
}

export function blockedGuidance(
  home: string | undefined,
  result: Extract<RequestResult, { status: 'blocked' }>,
  command: 'send' | 'show',
) {
  const { blockerName, head, reason, queuedBehindHead } = result;
  const agent = JSON.stringify(blockerName);
  const waiting = queuedBehindHead
    ? `Your message for agent ${agent} is queued behind ${head.id}.`
    : `Waiting on agent ${agent} at ${head.id}.`;
  const steps = [`${waiting} Do not resend.`, guidance(home, reason, head, blockerName)];
  if (command === 'send') {
    steps.push(`Check the original request: ${cli(home)} show -- ${quote(result.requestId)}`);
  }
  return steps.join('\n');
}

export function resetGuidance(
  home: string | undefined,
  name: string,
  id: string,
  sessionId: string,
) {
  return [
    `Reset outcome unknown. Original agent ID: ${id}. Original Aula session ID: ${sessionId}.`,
    `Do not repeat reset. Check the agent ID and session with: ${cli(home)} inspect -- ${quote(name)}`,
    'For the same agent, a changed Aula session ID confirms replacement.',
    'Use start only if the agent is stopped.',
  ].join('\n');
}
