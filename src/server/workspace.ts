import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function initializeBot(home: string, id: string) {
  const workspace = join(home, 'bots', id);
  mkdirSync(join(workspace, 'skills'), { recursive: true, mode: 0o700 });
  const file = join(workspace, 'SOUL.md');
  try {
    writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (
      !(
        error instanceof Error &&
        'code' in error &&
        error.code === 'EEXIST' &&
        lstatSync(file).isFile()
      )
    ) {
      throw error;
    }
  }
}
export function readSoul(workspace: string) {
  const text = new TextDecoder('utf8', { fatal: true }).decode(
    readFileSync(join(workspace, 'SOUL.md')),
  );
  if (text.includes('\0')) {
    throw new Error('Invalid bot instructions');
  }
  return text.trim() ? text : '';
}
