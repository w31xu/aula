import { greet } from './index.ts';

const MESSAGE = greet(process.argv[2] ?? 'Aula');
process.stdout.write(`${JSON.stringify({ level: 'info', message: MESSAGE })}\n`);
