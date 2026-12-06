import { WebSocketServer } from 'ws';
import { describe, expect, it } from 'vitest';

import { createNodeWebSocket } from './nodeWebSocket';

describe('Node WebSocket teardown', () => {
  it('destroys a stalled CLOSING undici WebSocket via terminate() instead of hanging', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP port');

    server.on('connection', (socket) => {
      // Simulate a half-open/stalled peer that never sends a Close frame back.
      const raw = (socket as unknown as { _socket?: { pause(): void } })._socket;
      raw?.pause();
    });

    try {
      const ws = createNodeWebSocket(`ws://127.0.0.1:${address.port}`, undefined, 50);
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true });
        ws.addEventListener('error', () => reject(new Error('WebSocket failed to open')), {
          once: true,
        });
      });

      const closedAt = await new Promise<number>((resolve, reject) => {
        const started = Date.now();
        const guard = setTimeout(
          () => reject(new Error('WebSocket remained stuck in CLOSING')),
          2_000,
        );
        ws.addEventListener(
          'close',
          () => {
            clearTimeout(guard);
            resolve(Date.now() - started);
          },
          { once: true },
        );
        ws.close(1000);
      });

      expect(ws.readyState).toBe(globalThis.WebSocket.CLOSED);
      expect(closedAt).toBeLessThan(1_000);
      expect(typeof ws.terminate).toBe('function');
    } finally {
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
