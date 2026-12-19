import { resolve } from 'node:path';
import type { Head, HeldMessage, ListedAgent, RequestResult } from '../protocol.ts';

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

export function inspectCommand(home: string | undefined, name: string) {
  return `${cli(home)} inspect -- ${quote(name)}`;
}

export function refreshHolds(home?: string) {
  return `Refresh held messages: ${cli(home)} doctor held --all`;
}

function sessionNotice(home: string | undefined, name: string, attempt: number) {
  const steps = [
    'Another client held the backend session on the last attempt. No prompt was sent on that attempt.',
    `Check the backend session ID: ${inspectCommand(home, name)}`,
  ];
  if (attempt > 1) {
    steps.push('Review earlier attempts for external effects before retrying.');
  }
  steps.push('Close any remaining writer before retrying.');
  return steps.join('\n');
}

export const DECISIONS = {
  retry: 'Retry only if it is safe to repeat the work.',
  complete: 'Confirm success without a reply. Use only if the work is complete.',
  discard: 'Abandon this message and any saved output. Committed operations remain.',
  reapply: 'Retry delivery of the saved output without repeating the work.',
} as const;

function resolveCommand(
  home: string | undefined,
  id: string,
  decision: keyof typeof DECISIONS,
  revision: number,
) {
  return `  ${cli(home)} doctor resolve ${quote(id)} ${decision} --revision ${revision}`;
}

export function heldGuidance(home: string | undefined, row: HeldMessage) {
  const steps = [];
  if (row.reason === 'session_in_use') {
    steps.push(sessionNotice(home, row.agent.name, row.attempt));
  }
  steps.push('Check external effects, then choose one action:');
  for (const decision of row.decisions) {
    steps.push(DECISIONS[decision], resolveCommand(home, row.message.id, decision, row.revision));
  }
  return steps.join('\n');
}

function guidance(
  home: string | undefined,
  reason: string | undefined,
  head: Pick<Head, 'id' | 'revision' | 'attempt'>,
  name: string,
) {
  if (reason === 'session_in_use') {
    return [
      sessionNotice(home, name, head.attempt),
      resolveCommand(home, head.id, 'retry', head.revision),
    ].join('\n');
  }
  if (reason === 'stopped' || reason === 'factory_failure') {
    return `Check the agent before starting it: ${inspectCommand(home, name)}`;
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
    `Do not repeat reset. Check the agent ID and session with: ${inspectCommand(home, name)}`,
    'For the same agent, a changed Aula session ID confirms replacement.',
    'Use start only if the agent is stopped.',
  ].join('\n');
}
