import { request } from 'node:http';
import { checkSocketPath, resolvePaths } from '../config.ts';
import type { ListedAgent } from '../protocol.ts';
import { turnHeader } from '../turn.ts';
import { listCommand } from './guidance.ts';
import { callingTurn } from './turn.ts';

export class ClientError extends Error {
  override readonly name: string = 'ClientError';
}
export class RequestRejectedError extends ClientError {
  override readonly name: string = 'RequestRejectedError';
}

function responseError(status: number = 500, message = 'Request failed') {
  return status >= 400 && status < 500
    ? new RequestRejectedError(message)
    : new ClientError(message);
}

export function call<T = unknown>(
  home: string | undefined,
  path: string,
  method = 'GET',
  body?: unknown,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const turn = callingTurn(home);
    const paths = resolvePaths(turn?.home ?? home);
    checkSocketPath(paths.socket);
    const req = request(
      {
        socketPath: paths.socket,
        path,
        method,
        agent: false,
        headers: {
          ...(turn ? { 'x-aula-turn': turnHeader(turn) } : {}),
          'content-type': 'application/json',
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          data += chunk;
        });
        res.on('error', reject);
        res.on('end', () => {
          try {
            const result = JSON.parse(data);
            if (res.statusCode !== 200) {
              reject(responseError(res.statusCode, result.error));
              return;
            }
            resolve(result);
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on('error', (cause: NodeJS.ErrnoException) => {
      if (cause.syscall === 'connect') {
        reject(
          new ClientError(
            `Cannot reach the Aula server. Check --home (${JSON.stringify(paths.home)}) and make sure the server is running.`,
            { cause },
          ),
        );
      } else {
        reject(cause);
      }
    });
    req.end(JSON.stringify(body));
  });
}

export async function directory(home: string | undefined) {
  const agents = await call<ListedAgent[]>(home, '/agents');
  function get(name: string, role?: ListedAgent['role']) {
    const agent = agents.find((item) => item.name === name);
    if (agent !== undefined && (role === undefined || agent.role === role)) {
      return agent;
    }
    const label = JSON.stringify(name);
    const reason =
      agent === undefined
        ? `Unknown ${role ?? 'agent'}: ${label}`
        : `Expected a ${role}, got ${agent.role} ${label}`;
    throw new ClientError(`${reason}\nCheck available names: ${listCommand(home, role)}`);
  }
  return { agents, get };
}

export async function identify(home: string | undefined, name: string, role?: ListedAgent['role']) {
  const agents = await directory(home);
  return agents.get(name, role).id;
}
