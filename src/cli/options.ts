import { parseArgs } from 'node:util';
import { BACKEND_NAMES } from '../config.ts';

const OPTIONS = {
  home: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  agent: { type: 'string' },
  revision: { type: 'string' },
  limit: { type: 'string' },
  id: { type: 'string' },
  detach: { type: 'boolean' },
  follow: { type: 'boolean' },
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
} as const;

type Command = Readonly<{ help: string; options?: readonly (keyof typeof OPTIONS)[] }>;

const COMMANDS: ReadonlyMap<string, Command> = new Map([
  [
    '',
    {
      help: 'COMMAND\n\nCommands: create, link, unlink, list, inspect, stop, start, reset, remove, send, show, doctor',
    },
  ],
  [
    'doctor backends',
    {
      help: '--check | --home PATH\n\nCheck configured backend commands on PATH without running them.',
      options: ['check'],
    },
  ],
  ['doctor', { help: 'COMMAND\n\nCommands: configs, backends, held, resolve' }],
  [
    'doctor configs',
    {
      help: `--check | --home PATH

Use --check for the default installation or --home PATH for another installation.
Show settings on disk and their sources. Restart the server to apply changes.`,
      options: ['check'],
    },
  ],
  [
    'doctor held',
    {
      help: '--all | --agent NAME\n\nShow held messages and a command for each available decision.',
      options: ['all', 'agent'],
    },
  ],
  [
    'doctor resolve',
    {
      help: 'MESSAGE_ID DECISION --revision NUMBER\n\nChoose retry, complete, discard or reapply from doctor held.',
      options: ['revision'],
    },
  ],
  [
    'send',
    {
      help: `NAME CONTENT [--id KEY] [--detach]

Operators can send to bots only. Wait for a reply by default or use --detach
to print the accepted request ID. Omit --id to generate a UUID.
For operators, --id is the request ID used by show.
Interactive terminals show progress on stderr unless --json is set.

Bots with delegation access can send to other bots and their linked workers.
During a bot turn, --id is an operation key scoped to the current input.
Reuse it on retries. A bot send returns immediately with a message ID.
Match it to inReplyTo on the result. Only operator requests support show.
To answer the original caller, return a reply from the turn.`,
      options: ['id', 'detach'],
    },
  ],
  [
    'show',
    {
      help: 'REQUEST_ID [--follow] | --agent NAME [--limit COUNT]\n\nShow a request with its running agents or result. Use --follow to wait until finished or blocked. Progress goes to stderr unless --json is set. List recent operator requests with --agent (default: 10, range: 1-100).',
      options: ['agent', 'limit', 'follow'],
    },
  ],
  ['link', { help: 'WORKER --to BOT\n\nLink an unlinked worker to a bot.', options: ['to'] }],
  ['unlink', { help: 'WORKER\n\nDisconnect a worker without resetting its session.' }],
  [
    'list',
    {
      help: '--all | --bots | --workers | --bot NAME\n\nList current agents, all bots, all workers, or workers linked to one bot.',
      options: ['all', 'bots', 'workers', 'bot'],
    },
  ],
  [
    'create',
    {
      help: `NAME --role bot --backend BACKEND [--description TEXT]
       aula create NAME --role worker --backend BACKEND --workspace PATH
                   [--bot NAME] [--instructions TEXT] [--description TEXT]

Supported backends: ${BACKEND_NAMES.join(', ')}.
Bots get private workspaces automatically. Put bot instructions in SOUL.md.
Workers use an existing directory. Use --workspace . for the current project.
Public descriptions accept one line of up to 200 characters.`,
      options: ['bot', 'role', 'description', 'backend', 'workspace', 'instructions'],
    },
  ],
  ['stop', { help: 'NAME\n\nDrain the current turn and keep queued work.' }],
  ['start', { help: 'NAME\n\nResume an agent with its existing conversation.' }],
  [
    'reset',
    {
      help: 'NAME\n\nStart a fresh conversation and resume the agent. Keep files and unattempted inputs.\nUnresolved work can block reset and leave the agent stopped. Check with inspect NAME.',
    },
  ],
  ['remove', { help: 'NAME\n\nRetire an agent with an empty mailbox.' }],
  [
    'inspect',
    {
      help: 'NAME\n\nShow agent state, current tool permissions, delegation access and session binding.\nA binding does not indicate whether the backend session is in use.',
    },
  ],
]);

export class UsageError extends Error {
  override readonly name: string = 'UsageError';
  readonly command: string;

  constructor(command: string, options?: ErrorOptions) {
    super('Invalid command arguments', options);
    this.command = command;
  }
}
export function usage(command: string, isInvalid = false) {
  const name = command ? `aula ${command}` : 'aula';
  const text = `Usage: ${name} ${COMMANDS.get(command)?.help}

Options:
      --json       Print results as JSON.
      --home PATH  Select the installation (default: ~/.aula).
  -V, --version    Print the installed version (aula --version).
  -h, --help       Show this help and exit.
`;
  if (isInvalid) {
    process.stderr.write(`Invalid arguments.\n${text}`);
    process.exitCode = 2;
    return;
  }
  process.stdout.write(text);
}

function takeCommand(positionals: string[]) {
  const command = positionals.splice(0, positionals[0] === 'doctor' ? 2 : 1).join(' ');
  const definition = COMMANDS.get(command);
  if (!definition) {
    throw new UsageError(command.startsWith('doctor ') ? 'doctor' : '');
  }
  return { command, definition };
}

function readArguments() {
  const config = { options: OPTIONS, allowPositionals: true } as const;
  try {
    return parseArgs(config);
  } catch (cause) {
    const { positionals } = parseArgs({ ...config, strict: false });
    throw new UsageError(takeCommand(positionals).command, { cause });
  }
}

export function parse() {
  const { values, positionals } = readArguments();
  const { command, definition } = takeCommand(positionals);
  const options = Object.keys(values).filter((key) => !['home', 'help', 'json'].includes(key));
  const allowed: readonly string[] = definition.options ?? [];
  if (values.home === '' || options.some((key) => !allowed.includes(key))) {
    throw new UsageError(command);
  }
  const hasArgs =
    positionals.length + options.length > 0 ||
    (['doctor configs', 'doctor backends'].includes(command) && values.home !== undefined);
  return { command, values, args: positionals, showHelp: values.help || !hasArgs };
}
export type Args = ReturnType<typeof parse>;
