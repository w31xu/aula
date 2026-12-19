import { request } from 'node:http';
import { resolvePaths } from '../config.ts';
import type { AgentSummary } from '../protocol.ts';
import { turnHeader } from '../turn.ts';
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
    const req = request(
      {
        socketPath: resolvePaths(turn?.home ?? home).socket,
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
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

export async function identify(home: string | undefined, name: string) {
  const path = callingTurn(home) ? `/agents?name=${encodeURIComponent(name)}` : '/agents';
  const agents = await call<Pick<AgentSummary, 'id' | 'name'>[]>(home, path);
  const agent = agents.find((item) => item.name === name);
  if (agent === undefined) {
    throw new ClientError('Unknown agent');
  }
  return agent.id;
}
