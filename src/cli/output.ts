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
import { blockedGuidance, heldGuidance } from './guidance.ts';
import type { Args } from './options.ts';

type Rows = ListedAgent[] | RecentRequest[] | HeldMessage[];
type Result =
  Rows | AgentDetails | RequestResult | Resolution | RemovedAgent | ReturnType<typeof loadConfig>;

export function displayName(name: string) {
  const quoted = JSON.stringify(name);
  return /^(?:none|unlinked|-)$|[,\s"\\]/u.test(name) ? quoted : quoted.slice(1, -1);
}

function cell(value: unknown): string {
  if (value === undefined || value === null || value === '') {
    return '-';
  }
  if (typeof value === 'string') {
    return JSON.stringify(value).slice(1, -1);
  }
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return value.map(displayName).join(', ') || '-';
  }
  return JSON.stringify(value);
}

function table(rows: readonly (readonly string[])[]) {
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
  if (typeof value === 'string' && (key === 'name' || key === 'bot' || key === 'agent')) {
    return displayName(value);
  }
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
  return `${details(paths)}\n\n${table(rows)}\n\nSettings on disk. Restart the server to apply changes. Use inspect to check current agent permissions.`;
}

function held(row: HeldMessage, home?: string) {
  const { agent, reason, status, attempt, revision, message, operations, output } = row;
  const { id, receiver: _, ...input } = message;
  return [
    summary({
      agent: agent.name,
      status: 'held',
      stage: status,
      reason,
      attempt,
      revision,
      messageId: id,
    }),
    details({
      input,
      ...(operations.length > 0 ? { operations } : {}),
      ...(output ? { output } : {}),
    }),
    heldGuidance(home, row),
  ].join('\n');
}

function agentTable(agents: readonly ListedAgent[]) {
  if (agents.length === 0) {
    return 'No matching agents.';
  }
  const columns: (keyof ListedAgent)[] = ['name', 'role'];
  if (agents.some((agent) => agent.role === 'worker')) {
    columns.push('bot');
  }
  columns.push('backend', 'status');
  for (const key of ['reason', 'description'] as const) {
    if (agents.some((agent) => agent[key] !== null)) {
      columns.push(key);
    }
  }
  return table([
    columns.map((key) => key.toUpperCase()),
    ...agents.map((agent) => columns.map((key) => formatField(key, agent[key]))),
  ]);
}

function formatRows(rows: Rows, { command, values }: Args) {
  const agents: ListedAgent[] = [];
  const requests = [['REQUEST ID', 'SUBMITTED', 'STATUS']];
  const holds: string[] = [];
  for (const row of rows) {
    if ('agent' in row) {
      holds.push(held(row, values.home));
    } else if ('requestId' in row) {
      requests.push([cell(row.requestId), new Date(row.createdAt).toISOString(), row.status]);
    } else {
      agents.push(row);
    }
  }
  if (command === 'doctor held') {
    return holds.join('\n\n') || 'No held messages.';
  }
  if (command === 'list') {
    return agentTable(agents);
  }
  return rows.length === 0 ? 'No requests.' : table(requests);
}

function summary(fields: object) {
  return table(
    Object.entries(fields)
      .filter(
        ([key, value]) => key === 'bot' || (value !== undefined && value !== null && value !== ''),
      )
      .map(([key, value]) => [
        label(key).padEnd(15),
        key === 'bot' && !value ? 'unlinked' : formatField(key, value),
      ]),
  );
}

function agentDetails(agent: AgentDetails) {
  return summary({
    name: agent.name,
    role: agent.role,
    status: agent.status,
    reason: agent.reason,
    ...(agent.role === 'worker'
      ? { bot: agent.bot, instructions: agent.instructions }
      : { workers: agent.workers?.length === 0 ? 'none' : agent.workers }),
    description: agent.description,
    backend: agent.backend,
    model: agent.model,
    permissions: agent.permissions,
    canDelegate: agent.canDelegate ? 'yes' : 'no',
    workspace: agent.workspace,
    ordinaryInputs: `${agent.occupancy}/${agent.limit}`,
    outstandingResults: `${agent.outstanding}/${agent.limit}`,
    backendSession: agent.backendSessionBound ? 'bound' : 'unbound',
    agentId: agent.id,
    sessionId: agent.sessionId,
    backendSessionId: agent.backendSessionId,
  });
}

function messageText(title: string, content: string) {
  const lines = content
    .split(/\r?\n/u)
    .map((line) =>
      line.replace(
        /[\p{Cc}\p{Zl}\p{Zp}]/gu,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
      ),
    );
  if (lines.length === 1) {
    return `${title.padEnd(15)}  ${lines[0]}`;
  }
  return `${title}\n  ${lines.join('\n  ')}`;
}

function requestDetails(result: RequestResult, home?: string) {
  const fields = {
    requestId: result.requestId,
    status: result.status,
    reason: result.status === 'blocked' ? result.reason : undefined,
    runningAgents: result.status === 'running' ? result.runningAgents : undefined,
    outcome: result.status === 'completed' && result.reply === null ? 'silent' : undefined,
    submitted: new Date(result.message.createdAt).toISOString(),
  };
  const parts = [summary(fields), messageText('Input', result.message.content)];
  if (result.reply !== null) {
    parts.push(messageText('Reply', result.reply));
  }
  if (result.status === 'blocked') {
    parts.push(`\n${blockedGuidance(home, result, 'show')}`);
  }
  return parts.join('\n');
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
  if ('requestId' in data) {
    return requestDetails(data, args.values.home);
  }
  if ('sessionId' in data) {
    return agentDetails(data);
  }
  if ('revision' in data) {
    const { id, status, revision, reason } = data;
    const text = summary({ messageId: id, status, revision, reason });
    return status === 'pending'
      ? `${text}\nRetry queued. A stopped agent must be started separately.`
      : text;
  }
  return details(data);
}
