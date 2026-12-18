import type { RunResult } from './types.ts';

export function validateResult(value: unknown): RunResult {
  if (typeof value !== 'object' || value === null || !('type' in value)) {
    throw new Error('Missing agent result');
  }
  const size = Object.keys(value).length;
  if (value.type === 'silent' && size === 1) {
    return { type: 'silent' };
  }
  if (value.type === 'reply' && size === 2 && 'content' in value) {
    const content = value.content;
    if (typeof content === 'string' && content.trim().length > 0 && content.isWellFormed()) {
      return { type: 'reply', content };
    }
  }
  throw new Error('Invalid agent result');
}
