import { readFileSync } from 'node:fs';

export function version() {
  const file = new URL('../package.json', import.meta.url);
  const metadata: { version: string } = JSON.parse(readFileSync(file, 'utf8'));
  return metadata.version;
}
