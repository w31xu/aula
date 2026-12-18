import { greet } from './index.ts';

const LEVEL = process.env.LOG_LEVEL ?? 'info';
if (LEVEL !== 'info' && LEVEL !== 'silent') {
  process.stderr.write(
    `${JSON.stringify({ level: 'error', message: 'LOG_LEVEL must be info or silent' })}\n`,
  );
  process.exitCode = 1;
} else if (LEVEL === 'info') {
  const MESSAGE = greet(process.argv[2] ?? 'Aula');
  process.stdout.write(`${JSON.stringify({ level: LEVEL, message: MESSAGE })}\n`);
}
