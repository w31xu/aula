import { parseArgs } from 'node:util';
import { BACKEND_NAMES } from '../config.ts';

const HELP = new Map([
  [
    '',
    'COMMAND\n\nCommands: create, link, unlink, list, inspect, stop, start, reset, remove, send, show, doctor',
  ],
  ['doctor', 'COMMAND\n\nCommands: configs, held, resolve'],
  ['doctor configs', '[--check]\n\nValidate local settings and print their sources.'],
  ['doctor held', '--all | --agent NAME\n\nShow held messages and available decisions.'],
  [
    'doctor resolve',
    'MESSAGE_ID DECISION --revision NUMBER\n\nChoose retry, complete, discard or reapply from doctor held.',
  ],
  [
    'send',
    'NAME CONTENT [--id KEY] [--detach]\n\nWait for a reply by default. Use --detach to print the accepted ID.\nOmit --id to generate a UUID.\nFor operators, --id is the request ID used by show.\nDuring a bot turn, --id is an operation key scoped to the current input.\nReuse it on retries. A bot send returns immediately with a message ID.\nMatch it to inReplyTo on the result. Only operator requests support show.\nTo answer the original caller, return a reply from the turn.',
  ],
  [
    'show',
    'REQUEST_ID | --agent NAME [--limit COUNT]\n\nShow a request with its running agents or result. List recent operator requests with --agent (default: 10, range: 1-100).',
  ],
  ['link', 'WORKER --to BOT\n\nLink an unlinked worker to a bot.'],
  ['unlink', 'WORKER\n\nDisconnect a worker without resetting its session.'],
  [
    'list',
    '--all | --bots | --workers | --bot NAME\n\nList current agents, all bots, all workers, or workers linked to one bot.',
  ],
  [
    'create',
    `NAME --role bot|worker --backend BACKEND [--description TEXT] [--workspace PATH] [--instructions TEXT] [--bot NAME]\n\nSupported backends: ${BACKEND_NAMES.join(', ')}. Public descriptions accept one line of up to 200 characters. Bots get private workspaces. Workers require --workspace and accept --instructions.`,
  ],
  ['stop', 'NAME\n\nDrain the current turn and keep queued work.'],
  ['start', 'NAME\n\nResume an agent.'],
  ['reset', 'NAME\n\nStart a fresh conversation.'],
  ['remove', 'NAME\n\nRetire an agent with an empty mailbox.'],
  [
    'inspect',
    'NAME\n\nShow saved settings, agent state and the backend session ID when available.',
  ],
]);

const OPTIONS = new Map([
  ['send', ['id', 'detach']],
  ['show', ['agent', 'limit']],
  ['list', ['all', 'bots', 'workers', 'bot']],
  ['doctor held', ['all', 'agent']],
  ['doctor resolve', ['revision']],
  ['doctor configs', ['check']],
  ['link', ['to']],
  ['create', ['bot', 'role', 'description', 'backend', 'workspace', 'instructions']],
]);

export class UsageError extends Error {
  override readonly name: string = 'UsageError';
}
export function usage(command: string, isInvalid = false) {
  const name = command ? `aula ${command}` : 'aula';
  const text = `Usage: ${name} ${HELP.get(command)}

Options:
      --json       Print results as JSON.
      --home PATH  Select the installation (default: ~/.aula).
  -h, --help       Show this help and exit.
`;
  if (isInvalid) {
    process.stderr.write(`Invalid arguments.\n${text}`);
    process.exitCode = 2;
    return;
  }
  process.stdout.write(text);
}

export function parse() {
  const { values, positionals } = parseArgs({
    options: {
      home: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      agent: { type: 'string' },
      revision: { type: 'string' },
      limit: { type: 'string' },
      id: { type: 'string' },
      detach: { type: 'boolean' },
      all: { type: 'boolean' },
      bots: { type: 'boolean' },
      workers: { type: 'boolean' },
      description: { type: 'string' },
      check: { type: 'boolean' },
      bot: { type: 'string' },
      to: { type: 'string' },
      role: { type: 'string' },
      backend: { type: 'string' },
      workspace: { type: 'string' },
      instructions: { type: 'string' },
    },
    allowPositionals: true,
  });
  const command = positionals.splice(0, positionals[0] === 'doctor' ? 2 : 1).join(' ');
  const help = HELP.get(command);
  if (help === undefined) {
    throw new UsageError(command.startsWith('doctor ') ? 'doctor' : '');
  }
  const options = Object.keys(values).filter((key) => !['home', 'help', 'json'].includes(key));
  if (values.home === '' || options.some((key) => !OPTIONS.get(command)?.includes(key))) {
    throw new UsageError(command);
  }
  const hasArgs =
    positionals.length + options.length > 0 ||
    (command === 'doctor configs' && values.home !== undefined);
  return { command, values, args: positionals, showHelp: values.help || !hasArgs };
}
export type Args = ReturnType<typeof parse>;
