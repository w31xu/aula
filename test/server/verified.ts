import { startServer } from '../../src/server/server.ts';

const STOP = await startServer(process.argv[3], new Set(['codex']));
process.once('SIGTERM', STOP);
process.stdout.write('Fixture listening\n');
