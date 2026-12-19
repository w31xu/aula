import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { ActorContext, Message } from '../../src/actor/types.ts';
import { HttpError } from '../../src/server/http.ts';
import { createTurns } from '../../src/server/turns.ts';
import { turnHeader } from '../../src/turn.ts';

test('turn registries isolate identical agent IDs and release only their own turns', async () => {
  const first = createTurns('/first');
  const second = createTurns('/second');
  const self = { id: 'agent' };
  const message: Message = {
    id: 'input',
    receiver: self,
    sender: null,
    content: 'hello',
    createdAt: 0,
  };
  const unexpected = () => assert.fail('Unexpected actor operation');
  const context: ActorContext = {
    self,
    attempt: 1,
    signal: new AbortController().signal,
    send: unexpected,
    request: unexpected,
    spawn: unexpected,
  };
  const release = Promise.withResolvers<void>();
  const running = first.wrap(() => release.promise, true)(message, context);
  const header = turnHeader(first.input(self.id).turn);
  assert.throws(() => second.validateTurn(header), HttpError);
  const failure = new Error('Turn failed');
  await assert.rejects(
    second.wrap(async () => {
      assert.equal(second.validateTurn(header)?.turn.home, '/second');
      assert.equal(first.validateTurn(header)?.turn.home, '/first');
      throw failure;
    }, false)(message, context),
    failure,
  );
  assert.throws(() => second.validateTurn(header), HttpError);
  assert.equal(first.validateTurn(header)?.canDelegate, true);
  release.resolve();
  await running;
  assert.throws(() => first.validateTurn(header), HttpError);
});
