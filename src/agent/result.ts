import type { RunResult } from './types.ts';

function isReplyText(content: unknown): content is string {
  return typeof content === 'string' && content.trim().length > 0 && content.isWellFormed();
}

export function validateResult(value: unknown, canDefer = false): RunResult {
  if (typeof value !== 'object' || value === null || !('type' in value)) {
    throw new Error('Missing agent result');
  }
  const size = Object.keys(value).length;
  if (canDefer && value.type === 'defer' && size === 1) {
    return { type: 'defer' };
  }
  if (value.type === 'silent' && size === 1) {
    return { type: 'silent' };
  }
  if (value.type === 'reply' && size === 2 && 'content' in value) {
    const content = value.content;
    if (isReplyText(content)) {
      return { type: 'reply', content };
    }
  }
  throw new Error('Invalid agent result');
}
