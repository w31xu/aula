import type { loadConfig } from '../config.ts';
import type {
  AgentDetails,
  AgentSummary,
  HeldMessage,
  RecentRequest,
  RemovedAgent,
  RequestResult,
  Resolution,
} from '../protocol.ts';
import { guidance } from './guidance.ts';
import type { Args } from './options.ts';

type Rows = AgentSummary[] | RecentRequest[] | HeldMessage[];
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
  const name = key.replace(/([A-Z])/gu, ' $1').replace(/\bid$/iu, 'ID');
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function details(row: object): string {
  return Object.entries(row)
    .map(([key, value]) => {
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        return `${label(key)}\n  ${details(value).replaceAll('\n', '\n  ')}`;
      }
      const shown = key === 'createdAt' ? new Date(Number(value)).toISOString() : cell(value);
      return `${label(key).padEnd(14)}  ${shown}`;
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
  const hint = guidance(home, row.reason, { id: row.message.id, revision: row.revision });
  return `${text}\n${hint}`;
}

function formatRows(rows: Rows, { command, values }: Args) {
  const agents = [['NAME', 'BACKEND', 'STATUS', 'REASON']];
  const requests = [['REQUEST ID', 'SUBMITTED', 'STATUS']];
  const holds: string[] = [];
  for (const row of rows) {
    if ('agent' in row) {
      holds.push(held(row, values.home));
    } else if ('requestId' in row) {
      requests.push([cell(row.requestId), new Date(row.createdAt).toISOString(), row.status]);
    } else {
      agents.push([row.name, row.backend, row.status, row.reason].map(cell));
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
    return `${details(data)}\n\n${guidance(args.values.home, data.reason, data.head)}`;
  }
  return details(data);
}
