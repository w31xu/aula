import type { createRuntime } from '../actor/runtime.ts';
import type { HeldMessage, Resolution } from '../protocol.ts';
import { HttpError, type HttpRequest, text } from './http.ts';
import type { createRegistry } from './registry.ts';

type Manage = (id: string, change: () => Promise<Resolution>) => Promise<Resolution>;

export function holds(
  runtime: ReturnType<typeof createRuntime>,
  agents: ReturnType<typeof createRegistry>['agents'],
  manage: Manage,
) {
  function list(id: string | null): HeldMessage[] {
    if (id !== null) {
      agents.get(id);
    }
    return runtime
      .listUnresolved()
      .filter((item) => id === null || item.message.receiver.id === id)
      .map((item) => {
        const { name, id: agentId } = agents.get(item.message.receiver.id);
        return { ...item, agent: { id: agentId, name } };
      });
  }
  function resolve(id: string, { revision, decision }: HttpRequest['body']) {
    if (
      typeof revision !== 'number' ||
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      typeof decision !== 'string'
    ) {
      throw new HttpError(400, 'Invalid decision or revision');
    }
    const head = runtime.listUnresolved().find((item) => item.message.id === id);
    if (!head || head.revision !== revision) {
      throw new HttpError(409, 'Message is not held at this revision');
    }
    const selected = head.decisions.find((value) => value === decision);
    if (!selected) {
      throw new HttpError(409, 'Invalid decision for delivery');
    }
    return manage(head.message.receiver.id, async () => {
      const result = runtime.resolve(id, revision, selected);
      if (result.status === 'prepared') {
        throw new HttpError(409, 'Output still held. Refresh doctor held.');
      }
      return result;
    });
  }
  return ({ method, url, body }: HttpRequest) => {
    if (method === 'GET' && url.pathname === '/holds') {
      return list(url.searchParams.get('agentId'));
    }
    const match = /^\/holds\/([^/]+)$/u.exec(url.pathname);
    if (method === 'POST' && match) {
      return resolve(text(match[1]), body);
    }
    throw new HttpError(404, 'Unknown route');
  };
}
