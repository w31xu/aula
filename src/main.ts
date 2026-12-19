import { parseArgs } from 'node:util';
import { ConfigError } from './config.ts';
import { startServer } from './server/server.ts';

async function main() {
  const { values } = parseArgs({
    options: { home: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  });
  if (values.help) {
    process.stdout.write('Usage: npm start -- [--home PATH]\n');
    return;
  }
  if (values.home === '') {
    throw new ConfigError('--home requires a nonempty path');
  }
  const stop = await startServer(values.home);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.stdout.write('Aula listening\n');
}

try {
  await main();
} catch (error) {
  process.stderr.write(
    error instanceof ConfigError ? `${error.message}\n` : 'Cannot start Aula server\n',
  );
  process.exitCode = 1;
}
