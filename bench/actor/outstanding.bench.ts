import { test } from 'vitest';
import { outstanding } from '../../src/actor/storage/results.ts';
import { backlog, SAMPLES } from '../fixture.ts';

for (const HISTORY of [0, 1000, 10000]) {
  test(`${HISTORY} completed collaborations`, async ({ bench, onTestFinished }) => {
    const { db, runtime } = backlog(onTestFinished, HISTORY);
    await bench('outstanding', () => {
      outstanding(db, 'a0');
    }).run(SAMPLES);
    await bench('inspect', () => {
      runtime.inspect('a0');
    }).run(SAMPLES);
  });
}
