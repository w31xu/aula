import { call, identify } from './client.ts';
import { type Args, UsageError } from './options.ts';

export async function doctor({ command, values, args }: Args) {
  const { home, agent, all } = values;
  if (command === 'doctor held') {
    if (args.length > 0 || Boolean(all) === Boolean(agent) || agent === '') {
      throw new UsageError(command);
    }
    return call(home, agent ? `/holds?agentId=${await identify(home, agent)}` : '/holds');
  }
  const [id, decision] = args;
  const revision = Number(values.revision);
  if (
    args.length !== 2 ||
    !id ||
    !decision ||
    !['discard', 'retry', 'complete', 'reapply'].includes(decision) ||
    !Number.isSafeInteger(revision) ||
    revision < 1
  ) {
    throw new UsageError(command);
  }
  return call(home, `/holds/${encodeURIComponent(id)}`, 'POST', { revision, decision });
}
