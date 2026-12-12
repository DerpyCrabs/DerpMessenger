import * as diagnosticsChannel from 'node:diagnostics_channel';
import { Layer } from 'effect';
import * as Socket from 'effect/socket/Socket';

interface DestroyableSocket {
  readonly localAddress?: string | undefined;
  readonly localPort?: number | undefined;
  readonly destroyed?: boolean | undefined;
  destroy(): unknown;
  once(event: 'close', listener: () => void): unknown;
}

interface UndiciClientConnectedMessage {
  readonly socket?: DestroyableSocket | undefined;
}

interface UndiciWebSocketOpenMessage {
  readonly address?: { readonly address?: string; readonly port?: number } | undefined;
  readonly websocket?: globalThis.WebSocket | undefined;
}

interface UndiciWebSocketCloseMessage {
  readonly websocket?: globalThis.WebSocket | undefined;
}

export type TerminatableNodeWebSocket = globalThis.WebSocket & { terminate(): void };

const DEFAULT_CLOSE_GRACE_MS = 1_500;

const socketsByLocal = new Map<string, DestroyableSocket>();
const webSocketToSocket = new WeakMap<globalThis.WebSocket, DestroyableSocket>();

let diagnosticsSubscribed = false;

function localKey(address: string | undefined, port: number | undefined) {
  return address && typeof port === 'number' ? `${address}:${port}` : undefined;
}

function ensureDiagnosticsSubscribed() {
  if (diagnosticsSubscribed) return;
  diagnosticsSubscribed = true;

  diagnosticsChannel.subscribe('undici:client:connected', (raw) => {
    const message = raw as UndiciClientConnectedMessage | undefined;
    const socket = message?.socket;
    if (!socket || typeof socket.destroy !== 'function') return;
    const key = localKey(socket.localAddress, socket.localPort);
    if (!key) return;
    // For HTTPS/WSS through CONNECT proxies, undici emits connected first for
    // the raw TCP Socket and then for the wrapping TLSSocket with the same
    // local address/port. Keeping the latest socket ensures we destroy the TLS
    // wrapper (and its underlying TCP stream).
    socketsByLocal.set(key, socket);
    if (typeof socket.once === 'function') {
      socket.once('close', () => {
        if (socketsByLocal.get(key) === socket) {
          socketsByLocal.delete(key);
        }
      });
    }
  });

  diagnosticsChannel.subscribe('undici:websocket:open', (raw) => {
    const message = raw as UndiciWebSocketOpenMessage | undefined;
    const ws = message?.websocket;
    const key = localKey(message?.address?.address, message?.address?.port);
    if (!ws || !key) return;
    const socket = socketsByLocal.get(key);
    if (socket) {
      webSocketToSocket.set(ws, socket);
      socketsByLocal.delete(key);
    }
  });

  const cleanup = (raw: unknown) => {
    const message = raw as UndiciWebSocketCloseMessage | undefined;
    if (message?.websocket) {
      webSocketToSocket.delete(message.websocket);
    }
  };
  diagnosticsChannel.subscribe('undici:websocket:close', cleanup);
  diagnosticsChannel.subscribe('undici:websocket:socket_error', cleanup);
}

/**
 * Wraps Node's native global WebSocket (undici, which honors NODE_USE_ENV_PROXY
 * and HTTPS_PROXY/NO_PROXY) so stalled CLOSING sockets cannot linger for ~130s
 * and trigger Telegram AUTH_KEY_DUPLICATED on reconnect.
 */
export function createNodeWebSocket(
  url: string,
  protocols?: string | Array<string>,
  closeGraceMs = DEFAULT_CLOSE_GRACE_MS,
): TerminatableNodeWebSocket {
  ensureDiagnosticsSubscribed();
  const ws = new globalThis.WebSocket(url, protocols) as TerminatableNodeWebSocket;
  let forceCloseTimer: ReturnType<typeof setTimeout> | undefined;

  const clearForceTimer = () => {
    if (forceCloseTimer !== undefined) {
      clearTimeout(forceCloseTimer);
      forceCloseTimer = undefined;
    }
  };

  const destroyUnderlyingSocket = () => {
    const socket = webSocketToSocket.get(ws);
    if (socket) {
      webSocketToSocket.delete(ws);
      if (!socket.destroyed) {
        try {
          socket.destroy();
        } catch {
          // Ignore teardown errors on already-closed sockets.
        }
      }
    }
  };

  const nativeClose = ws.close.bind(ws);

  const terminate = () => {
    clearForceTimer();
    destroyUnderlyingSocket();
    if (
      ws.readyState === globalThis.WebSocket.CONNECTING ||
      ws.readyState === globalThis.WebSocket.OPEN
    ) {
      try {
        nativeClose(1000);
      } catch {
        // Ignore close errors during forced termination.
      }
    }
  };

  ws.addEventListener(
    'close',
    () => {
      clearForceTimer();
      webSocketToSocket.delete(ws);
    },
    { once: true },
  );

  ws.close = (code?: number, reason?: string) => {
    if (ws.readyState === globalThis.WebSocket.CLOSED) return;
    if (
      forceCloseTimer === undefined &&
      (ws.readyState === globalThis.WebSocket.OPEN ||
        ws.readyState === globalThis.WebSocket.CLOSING)
    ) {
      forceCloseTimer = setTimeout(() => {
        forceCloseTimer = undefined;
        if (ws.readyState !== globalThis.WebSocket.CLOSED) {
          terminate();
        }
      }, closeGraceMs);
      forceCloseTimer.unref?.();
    }
    if (
      ws.readyState === globalThis.WebSocket.CONNECTING ||
      ws.readyState === globalThis.WebSocket.OPEN
    ) {
      nativeClose(code, reason);
    }
  };

  Object.defineProperty(ws, 'terminate', { value: terminate, configurable: true, writable: true });

  return ws;
}

export const layerNodeWebSocketConstructor = Layer.succeed(Socket.WebSocketConstructor)((
  url,
  options,
) => {
  if (options !== undefined && typeof options !== 'string' && !Array.isArray(options)) {
    throw new TypeError(
      'WebSocket client options are not supported by the Node WebSocket constructor',
    );
  }
  return createNodeWebSocket(url, options);
});
