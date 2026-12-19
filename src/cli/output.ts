import type { loadConfig } from '../config.ts';
import type {
  AgentDetails,
  HeldMessage,
  ListedAgent,
  RecentRequest,
  RemovedAgent,
  RequestResult,
  Resolution,
} from '../protocol.ts';
import { blockedGuidance, guidance } from './guidance.ts';
import type { Args } from './options.ts';

type Rows = ListedAgent[] | RecentRequest[] | HeldMessage[];
type Result =
  Rows | AgentDetails | RequestResult | Resolution | RemovedAgent | ReturnType<typeof loadConfig>;

function cell(value: unknown): string {
  if (value === undefined || value === null || value === '') {
    return '-';
  }
  if (typeof value === 'string') {
    return JSON.stringify(value).slice(1, -1);
  }
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return value.map(cell).join(', ') || '-';
  }
  return JSON.stringify(value);
}

function table(rows: string[][]) {
  const widths =
    rows[0]?.map((_, i) => rows.reduce((max, row) => Math.max(max, row[i]?.length ?? 0), 0)) ?? [];
  return rows
    .map((row) =>
      row
        .map((value, i) => value.padEnd(widths[i] ?? 0))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

function label(key: string) {
  if (key === 'sessionId') {
    return 'Aula Session ID';
  }
  const name = key.replace(/([A-Z])/gu, ' $1').replace(/\bid$/iu, 'ID');
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function formatField(key: string, value: unknown) {
  if (key === 'createdAt') {
    return new Date(Number(value)).toISOString();
  }
  if (key === 'reason' && value === 'session_in_use') {
    return 'session_in_use (last attempt)';
  }
  return cell(value);
}

function details(row: object): string {
  return Object.entries(row)
    .map(([key, value]) => {
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        return `${label(key)}\n  ${details(value).replaceAll('\n', '\n  ')}`;
      }
      return `${label(key).padEnd(15)}  ${formatField(key, value)}`;
    })
    .join('\n');
}

function configs({ paths, values, sources }: ReturnType<typeof loadConfig>) {
  const rows = [
    ['SETTING', 'VALUE', 'SOURCE'],
    ['runtime.concurrency', String(values.concurrency), cell(sources['runtime.concurrency'])],
    [
      'runtime.handler_timeout_ms',
      String(values.handlerTimeoutMs),
      cell(sources['runtime.handler_timeout_ms']),
    ],
  ];
  for (const [name, backend] of Object.entries(values.backends)) {
    for (const [key, value] of Object.entries(backend)) {
      const field = `backends.${name}.${key}`;
      rows.push([field, cell(value), cell(sources[field])]);
    }
  }
  return `${details(paths)}\n\n${table(rows)}`;
}

function held(row: HeldMessage, home?: string) {
  const text = details(row);
  if (row.reason !== 'session_in_use') {
    return text;
  }
  const hint = guidance(
    home,
    row.reason,
    { id: row.message.id, revision: row.revision, attempt: row.attempt },
    row.agent.name,
  );
  return `${text}\n${hint}`;
}

function formatRows(rows: Rows, { command, values }: Args) {
  const agents = [['NAME', 'ROLE', 'BOT', 'BACKEND', 'STATUS', 'REASON', 'DESCRIPTION']];
  const requests = [['REQUEST ID', 'SUBMITTED', 'STATUS']];
  const holds: string[] = [];
  for (const row of rows) {
    if ('agent' in row) {
      holds.push(held(row, values.home));
    } else if ('requestId' in row) {
      requests.push([cell(row.requestId), new Date(row.createdAt).toISOString(), row.status]);
    } else {
      agents.push([
        cell(row.name),
        cell(row.role),
        cell(row.bot),
        cell(row.backend),
        cell(row.status),
        formatField('reason', row.reason),
        cell(row.description),
      ]);
    }
  }
  if (command === 'doctor held') {
    return holds.join('\n\n') || 'No held messages.';
  }
  return table(command === 'list' ? agents : requests);
}

export function formatResult(args: Args, data: Result) {
  if (args.values.json) {
    return JSON.stringify(data, null, 2);
  }
  if ('paths' in data) {
    return configs(data);
  }
  if (Array.isArray(data)) {
    return formatRows(data, args);
  }
  if ('head' in data) {
    const { queuedBehindHead: _, ...request } = data;
    return `${details(request)}\n\n${blockedGuidance(args.values.home, data, 'show')}`;
  }
  return details(data);
}
