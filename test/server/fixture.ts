import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { stringify } from 'smol-toml';
import { resolvePaths } from '../../src/config.ts';

export function installation(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'aula-'));
  const paths = resolvePaths(home);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  function configure(model = 'test-model') {
    writeFileSync(paths.file, stringify({ backends: { codex: { model, workspace: home } } }));
  }
  configure();
  const args = ['src/main.ts', '--home', home];
  async function start() {
    const child = spawn(process.execPath, args, {
      env: {
        ...process.env,
        // biome-ignore lint/style/useNamingConvention: POSIX executable search path.
        PATH: `${home}:${process.env.PATH}`,
      },
    });
    t.after(() => {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    });
    const exit = once(child, 'exit');
    const ready = await Promise.race([once(child.stdout, 'data'), exit]);
    assertReady(ready[0]);
    return async (signal: NodeJS.Signals = 'SIGTERM') => {
      child.kill(signal);
      return await exit;
    };
  }
  function cli(...command: string[]) {
    return spawnSync(process.execPath, ['src/cli/main.ts', ...command, '--home', home], {
      encoding: 'utf8',
      timeout: 6000,
    });
  }
  function rejected() {
    return spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 3000 });
  }
  return { paths, configure, start, cli, rejected };
}
function assertReady(data: unknown) {
  if (!String(data).includes('listening')) {
    throw new Error(`Server failed to start: ${data}`);
  }
}
