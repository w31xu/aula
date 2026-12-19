import type { DatabaseSync } from 'node:sqlite';
import type { AgentSummary } from '../protocol.ts';
import { HttpError, text } from './http.ts';

type Agent = Pick<AgentSummary, 'id' | 'name' | 'role'> & { botId: string | null };

export function createLinks(db: DatabaseSync, get: (id: string) => Agent) {
  function target(role: string, id: unknown) {
    const bot = get(text(id));
    if (role !== 'worker' || bot.role !== 'bot') {
      throw new HttpError(400, 'Expected a worker and a bot');
    }
    return bot.id;
  }
  function change(worker: Agent, id: unknown) {
    if (worker.role !== 'worker') {
      throw new HttpError(400, 'Expected a worker');
    }
    const bot = id === null ? null : target(worker.role, id);
    const changed = db
      .prepare(`UPDATE agents SET bot_id=? WHERE actor_id=? AND stage='active'
      AND (? IS NULL OR bot_id IS NULL OR bot_id=?)`)
      .run(bot, worker.id, bot, bot);
    if (changed.changes !== 1) {
      throw new HttpError(409, 'Unlink the worker first');
    }
  }
  function details(agent: Agent) {
    if (agent.role === 'worker') {
      const row = db
        .prepare("SELECT name FROM agents WHERE actor_id=? AND stage='active'")
        .get(agent.botId);
      return { bot: row ? String(row.name) : null };
    }
    const rows = db
      .prepare("SELECT name FROM agents WHERE bot_id=? AND stage='active' ORDER BY name")
      .all(agent.id);
    return { workers: rows.map((row) => String(row.name)) };
  }
  return {
    target,
    requireAccess(sender: string, receiver: string) {
      const agent = get(receiver);
      if (agent.role === 'bot' || agent.botId === sender) {
        return;
      }
      const { bot } = details(agent);
      const name = JSON.stringify(agent.name);
      if (bot == null) {
        throw new HttpError(403, `Worker ${name} is not linked to a bot`);
      }
      throw new HttpError(
        403,
        `Worker ${name} is linked to ${JSON.stringify(bot)}. Ask that bot instead.`,
      );
    },
    change,
    details,
    clear: (id: string) =>
      db.prepare('UPDATE agents SET bot_id=NULL WHERE bot_id=? OR actor_id=?').run(id, id),
  };
}
