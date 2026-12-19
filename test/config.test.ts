import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { stringify } from 'smol-toml';
import { type TestContext, test } from 'vitest';
import { loadConfig, resolveAgentConfig, resolvePaths } from '../src/config.ts';

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'aula-config-'));
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, 'config.toml');
  const backends = { codex: { model: 'model-a' } };
  return {
    home,
    file,
    backends,
    write(value: object) {
      writeFileSync(file, stringify(value));
    },
  };
}

test('effective values are immutable and diagnostics distinguish explicit defaults', (t) => {
  const { home, backends, write } = setup(t);
  write({ backends });
  const first = loadConfig(home);
  assert.equal(first.values.concurrency, 1);
  assert.equal(first.sources['runtime.concurrency'], 'default');
  assert.equal(first.sources['backends.codex.model'], 'file');
  assert.deepEqual(first.values.backends.codex, { ...backends.codex, permissions: 'restricted' });
  assert.equal(first.sources['backends.codex.permissions'], 'default');
  assert.ok(Object.isFrozen(first.values.backends.codex));
  assert.ok(Object.isFrozen(first.values.backends));
  assert.ok(Object.isFrozen(first.values));
  assert.ok(Object.isFrozen(first.paths));
  assert.ok(Object.isFrozen(first.sources));
  assert.equal(first.paths.database, join(home, 'db', 'aula.db'));
  assert.equal('sessions' in first.paths, false);
  write({ backends, runtime: { concurrency: 1 } });
  assert.equal(loadConfig(home).sources['runtime.concurrency'], 'file');
  assert.equal(first.sources['runtime.concurrency'], 'default');
});

test('configuration errors identify invalid fields without printing input', (t) => {
  const { home, file, backends, write } = setup(t);
  assert.throws(() => loadConfig(home), /config\.toml/);
  writeFileSync(file, 'not-toml');
  assert.throws(() => loadConfig(home), /Invalid TOML/);
  for (const [config, key] of [
    [{ backends, runtime: new Date() }, 'runtime'],
    [{ backends, concurrency: 2 }, 'config.toml'],
    [{ backends, runtime: { handlerTimeoutMs: 5 } }, 'runtime'],
    [{}, 'backends'],
    [{ backends: {} }, 'backends'],
    [{ backends: { unsupported: {} } }, 'backends'],
    [{ backends, extra: 'private text' }, 'config.toml'],
    [{ backends: { pi: {} } }, 'backends.pi.model'],
    [{ backends: { agy: { ...backends.codex, model: ' ' } } }, 'backends.agy.model'],
    [{ backends: { pi: { ...backends.codex, extra: true } } }, 'backends.pi'],
    ...[0, -1, 1.5, false, 'private text', Number.MAX_SAFE_INTEGER + 1].map(
      (concurrency) => [{ backends, runtime: { concurrency } }, 'runtime.concurrency'] as const,
    ),
  ] as const) {
    write(config);
    assert.throws(
      () => loadConfig(home),
      (error: Error) => {
        assert.ok(error.message.includes(file) && error.message.includes(key), error.message);
        assert.doesNotMatch(error.message, /private text/);
        return true;
      },
    );
  }
});

test('installation paths need no configuration or database', (t) => {
  const { home, file } = setup(t);
  assert.equal(resolvePaths().home, join(homedir(), '.aula'));
  const relativeHome = relative(process.cwd(), home);
  const paths = resolvePaths(relativeHome);
  assert.throws(() => loadConfig(relativeHome), /Cannot read configuration/);
  assert.deepEqual(paths, {
    home,
    file,
    database: join(home, 'db', 'aula.db'),
    socket: join(home, 'aula.sock'),
  });
  writeFileSync(file, 'invalid');
  assert.deepEqual(resolvePaths(relativeHome), paths);
  assert.throws(() => loadConfig(relativeHome), /Invalid TOML/);
});

test('agent settings use the snapshot and validate the selected workspace at creation', (t) => {
  const { home, file, backends, write } = setup(t);
  write({ backends });
  const { values } = loadConfig(home);
  write({ backends: { pi: backends.codex } });
  const defaults = resolveAgentConfig(values, { role: 'bot', backend: 'codex' });
  assert.deepEqual(defaults, {
    role: 'bot',
    backend: 'codex',
    description: null,
    ...backends.codex,
  });
  assert.ok(Object.isFrozen(defaults));
  const override = {
    role: 'worker',
    backend: 'codex',
    workspace: tmpdir(),
    instructions: 'Review.',
    description: 'Review code.',
  };
  assert.deepEqual(resolveAgentConfig(values, override), { ...override, model: 'model-a' });
  assert.deepEqual(values.backends.codex, { ...backends.codex, permissions: 'restricted' });
  for (const backend of ['pi', 'constructor', '__proto__']) {
    assert.throws(() => resolveAgentConfig(values, { backend, role: 'bot' }), /backend/);
  }
  for (const workspace of ['relative', file, join(home, 'missing')]) {
    assert.throws(
      () => resolveAgentConfig(values, { role: 'worker', backend: 'codex', workspace }),
      /workspace/,
    );
  }
  rmSync(home, { recursive: true });
  assert.throws(
    () => resolveAgentConfig(values, { role: 'worker', backend: 'codex' }),
    /workspace/,
  );
});

test('agent settings reject malformed creation options from JSON', (t) => {
  const { home, backends, write } = setup(t);
  write({ backends });
  const { values } = loadConfig(home);
  for (const json of ['{"backend":["codex"]}', '{"backend":null}', '{"backend":{"toString":0}}']) {
    assert.throws(() => resolveAgentConfig(values, JSON.parse(json)), /backend/);
  }
  for (const instructions of [null, 42, 'invalid\0text']) {
    const json = JSON.stringify({ role: 'worker', backend: 'codex', instructions });
    assert.throws(() => resolveAgentConfig(values, JSON.parse(json)), /instructions/);
  }
});

test('loads TOML only and rejects duplicates without leaking source lines', (t) => {
  const { home, file } = setup(t);
  writeFileSync(join(home, 'config.json'), '{}');
  assert.throws(() => loadConfig(home), /Cannot read configuration/);
  writeFileSync(file, '[runtime]\nconcurrency = 2\nconcurrency = "private text"');
  assert.throws(() => loadConfig(home), { message: `${file}: Invalid TOML` });
});

test('turn timeout is finite and validated before startup', (t) => {
  const { home, file, backends, write } = setup(t);
  write({ backends });
  assert.equal(loadConfig(home).values.handlerTimeoutMs, 1800000);
  assert.equal(loadConfig(home).sources['runtime.handler_timeout_ms'], 'default');
  for (const handlerTimeoutMs of [0, -1, 0.5, 2147483648, '1', false]) {
    writeFileSync(
      file,
      `runtime.handler_timeout_ms = ${JSON.stringify(handlerTimeoutMs)}\n${stringify({ backends })}`,
    );
    assert.throws(() => loadConfig(home), /handler_timeout_ms/);
  }
  writeFileSync(file, `runtime.handler_timeout_ms = 2_147_483_647\n${stringify({ backends })}`);
  const config = loadConfig(home);
  assert.equal(config.values.handlerTimeoutMs, 2147483647);
  assert.equal(config.sources['runtime.handler_timeout_ms'], 'file');
});

test('permission modes are validated for the selected backend', (t) => {
  const { home, write } = setup(t);
  for (const backend of ['codex', 'pi', 'agy']) {
    for (const permissions of [
      'restricted',
      'full',
      'bash',
      'workspace-write',
      'unknown',
      true,
      [],
    ]) {
      write({ backends: { [backend]: { model: 'example', permissions } } });
      if (
        permissions === 'restricted' ||
        permissions === 'full' ||
        (permissions === 'bash' && backend === 'pi') ||
        (permissions === 'workspace-write' && backend === 'codex')
      ) {
        const { sources, values } = loadConfig(home);
        assert.equal(sources[`backends.${backend}.permissions`], 'file');
        assert.equal(values.backends[backend]?.permissions, permissions);
      } else {
        assert.throws(() => loadConfig(home), /permissions/);
      }
    }
  }
});

test('public descriptions accept up to 200 Unicode code points on one line', (t) => {
  const { home, backends, write } = setup(t);
  write({ backends });
  const { values } = loadConfig(home);
  const agent = { role: 'bot', backend: 'codex' };
  const description = '🐱'.repeat(200);
  assert.equal(resolveAgentConfig(values, { ...agent, description }).description, description);
  for (const invalid of ['', ' ', '\0', 'a\nb', 'a\u2028b', 'x\t', '\ud800', `${description}x`]) {
    assert.throws(
      () => resolveAgentConfig(values, { ...agent, description: invalid }),
      /description/,
    );
  }
});
