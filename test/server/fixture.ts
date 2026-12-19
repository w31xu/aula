import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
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
    writeFileSync(paths.file, stringify({ backends: { codex: { model } } }));
  }
  configure();
  const args = ['src/main.ts', '--home', home];
  async function start(isVerified = false) {
    const child = spawn(
      process.execPath,
      isVerified ? ['test/server/verified.ts', '--home', home] : args,
      {
        env: {
          ...process.env,
          // biome-ignore lint/style/useNamingConvention: POSIX executable search path.
          PATH: `${home}:${process.env.PATH}`,
        },
      },
    );
    t.after(() => {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (data: string) => {
      stderr += data;
    });
    const exit = once(child, 'exit');
    const ready = await Promise.race([once(child.stdout, 'data'), exit]);
    assertReady(ready[0]);
    const stop = async (signal: NodeJS.Signals = 'SIGTERM') => {
      child.kill(signal);
      return await exit;
    };
    return Object.assign(stop, { exit, logs: () => stderr });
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

export async function reviewer(t: TestContext) {
  const f = installation(t);
  const executable = join(f.paths.home, 'codex.ts');
  copyFileSync(new URL('../agent/provider.ts', import.meta.url), executable);
  chmodSync(executable, 0o700);
  symlinkSync(executable, join(f.paths.home, 'codex'));
  const stop = await f.start();
  const result = f.cli('--json', 'create', 'review', '--role', 'bot', '--backend', 'codex');
  const agent = JSON.parse(result.stdout);
  return { ...f, agent, stop };
}

export async function dropResponse(socketPath: string, path: string, body: unknown) {
  const req = request({ socketPath, path, method: 'POST', agent: false });
  const response = once(req, 'response');
  req.end(JSON.stringify(body));
  const [res] = await response;
  res.destroy();
}
