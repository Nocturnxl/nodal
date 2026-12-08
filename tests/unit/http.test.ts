import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { expect, it, vi } from 'vitest';
import { readBody } from '../../src/main/net/http';
import { http } from './helpers';

it('lets go of the connection when a body read times out', async () => {
  let socket: Socket | undefined;
  let closed = false;
  // Sends headers and a first chunk, then goes quiet.
  const server = createServer((_req, res) => {
    socket = res.socket ?? undefined;
    socket?.on('close', () => (closed = true));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"data": [');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address() as AddressInfo;
    const res = await http.request(`http://127.0.0.1:${port}/models`, { timeoutMs: 2000 });
    await expect(readBody(res, 50)).rejects.toThrow('stopped sending');
    await vi.waitFor(() => expect(closed).toBe(true), { timeout: 2000 });
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
