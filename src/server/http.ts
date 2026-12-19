import type { IncomingMessage, Server } from 'node:http';
import { ConfigError } from '../config.ts';
import { ConflictError, InvalidMessageError } from '../failure.ts';

export class HttpError extends Error {
  override readonly name: string = 'HttpError';

  readonly status: number;
  constructor(status: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.status = status;
  }
}

export type Input = Record<string, unknown>;
export type HttpRequest = {
  method: string;
  url: URL;
  body: Input;
  signal: AbortSignal;
  turn?: string | undefined;
};

export function text(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || !value.isWellFormed() || value.includes('\0')) {
    throw new HttpError(400, 'Invalid text');
  }
  return value;
}

async function readBody(req: IncomingMessage): Promise<Input> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 512 * 1024) {
      throw new HttpError(413, 'Request too large');
    }
    chunks.push(chunk);
  }
  if (!size) {
    return {};
  }
  try {
    const data: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)),
    );
    if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
      return data as Input;
    }
  } catch (cause) {
    throw new HttpError(400, 'Invalid JSON', { cause });
  }
  throw new HttpError(400, 'Expected object');
}

function failure(error: unknown) {
  if (error instanceof HttpError) {
    return error;
  }
  if (error instanceof ConflictError) {
    return new HttpError(409, error.message, { cause: error });
  }
  if (error instanceof ConfigError || error instanceof InvalidMessageError) {
    return new HttpError(400, error.message, { cause: error });
  }
  return new HttpError(500, 'Server failure');
}

async function readRequest(req: IncomingMessage, signal: AbortSignal): Promise<HttpRequest> {
  if (!req.url?.startsWith('/')) {
    throw new HttpError(400, 'Invalid path');
  }
  return {
    signal,
    turn: req.headers['x-aula-turn']?.toString(),
    method: req.method ?? '',
    url: new URL(`http://localhost${req.url}`),
    body: await readBody(req),
  };
}

export function serve(
  server: Server,
  route: (request: HttpRequest) => unknown,
  onError: (error: unknown) => void,
) {
  server.on('request', async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    try {
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      const input = await readRequest(req, controller.signal);
      if (!server.listening) {
        throw new HttpError(503, 'Server stopping');
      }
      const result = await route(input);
      res.end(JSON.stringify(result));
    } catch (error) {
      try {
        if (!req.aborted && !res.destroyed && !res.writableEnded) {
          const problem = failure(error);
          res.writeHead(problem.status).end(JSON.stringify({ error: problem.message }));
        }
      } finally {
        onError(error);
      }
    }
  });
}
