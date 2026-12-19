import type { loadConfig } from '../config.ts';
import { guidance } from './guidance.ts';
import type { Args } from './options.ts';

type Row = Record<string, unknown>;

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

function details(row: Row): string {
  return Object.entries(row)
    .map(([key, value]) => {
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        return `${label(key)}\n  ${details(value as Row).replaceAll('\n', '\n  ')}`;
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

function held(row: Row, home?: string) {
  const message = row.message as Row;
  const hint = guidance(home, String(row.reason), {
    id: String(message.id),
    revision: Number(row.revision),
  });
  return row.reason === 'session_in_use' ? `${details(row)}\n${hint}` : details(row);
}

export function formatResult({ command, values }: Args, data: unknown) {
  if (values.json) {
    return JSON.stringify(data, null, 2);
  }
  if (command === 'doctor configs') {
    return configs(data as ReturnType<typeof loadConfig>);
  }
  if (!Array.isArray(data)) {
    const row = data as Row;
    if (row.status === 'blocked') {
      return `${details(row)}\n\n${guidance(values.home, String(row.reason), row.head as { id: string; revision: number })}`;
    }
    return details(row);
  }
  const rows: Row[] = data;
  if (command === 'doctor held') {
    return rows.map((row) => held(row, values.home)).join('\n\n') || 'No held messages.';
  }
  if (command === 'list') {
    return table([
      ['NAME', 'BACKEND', 'STATUS', 'REASON'],
      ...rows.map((row) => [row.name, row.backend, row.status, row.reason].map(cell)),
    ]);
  }
  return table([
    ['REQUEST ID', 'SUBMITTED', 'STATUS'],
    ...rows.map((row) => [
      cell(row.requestId),
      new Date(Number(row.createdAt)).toISOString(),
      cell(row.status),
    ]),
  ]);
}
