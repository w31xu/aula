import { type Connection, type Packet, record } from './process.ts';

type MapError = (method: string, params: Packet, error: unknown) => Error | undefined;

export function createRpc({ send, receive }: Connection, mapError?: MapError) {
  let sequence = 0;
  async function next() {
    for (;;) {
      const packet = await receive();
      if (packet.method === undefined || packet.id === undefined) {
        return packet;
      }
      // This client has no interactive approval channel.
      send({
        jsonrpc: '2.0',
        id: packet.id,
        error: { code: -32601, message: 'Unsupported request' },
      });
    }
  }
  function request(method: string, params: Packet) {
    const id = ++sequence;
    send({ jsonrpc: '2.0', method, params, id });
    return id;
  }
  async function call(method: string, params: Packet, event?: (packet: Packet) => void) {
    const id = request(method, params);
    for (;;) {
      const packet = await next();
      if (packet.id === id) {
        if (packet.error !== undefined) {
          throw mapError?.(method, params, packet.error) ?? new Error(`Backend rejected ${method}`);
        }
        return record(packet.result);
      }
      event?.(packet);
    }
  }
  return {
    next,
    call,
    request,
    notify(method: string, params: Packet) {
      send({ jsonrpc: '2.0', method, params });
    },
  };
}
