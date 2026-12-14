import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import type { ObservationBus } from '../observe/bus.js';
import type { ObservationStore } from '../observe/types.js';
import type { ObserveSnapshot } from '../observe/types.js';

export interface JsonRpcRequest {
  jsonrpc?: '2.0';
  id?: string | number | null;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export type JsonRpcHandler = (params: unknown) => Promise<unknown> | unknown;

export interface ControlServerOptions {
  host: string;
  port: number;
  wsPath?: string;
  isReady?: () => boolean;
  methods?: Map<string, JsonRpcHandler>;
  onConnection?: (socket: WebSocket) => void;
  /**
   * Browser Origin allowlist (AUD-009). When set, browser requests whose
   * `Origin` header is not listed are rejected. Requests with no Origin
   * (native clients, curl) are always allowed.
   */
  allowedOrigins?: string[];
  /**
   * When set, control-plane requests must present this bearer token (AUD-009):
   * `Authorization: Bearer <token>` over HTTP, or a query param / subprotocol
   * over the WebSocket handshake.
   */
  authToken?: string;
  /**
   * Methods that are never reachable without a configured control token, even
   * on loopback (e.g. pool management: withdraw/approve/payout move capital).
   * When `authToken` is unset these methods fail closed; every other method
   * keeps the local-dev behaviour.
   */
  requiresAuth?: (method: string) => boolean;
  /**
   * Read-only observation feed (RFC-0011 Amendment A). Snapshot and SSE are
   * guarded by the same origin allowlist + bearer token as the RPC surface.
   */
  observe?: {
    store: ObservationStore;
    bus: ObservationBus;
    snapshot: () => ObserveSnapshot | Promise<ObserveSnapshot>;
  };
}

export interface ControlServer {
  listen(): Promise<void>;
  close(): Promise<void>;
  readonly address?: AddressInfo;
}

function response(id: JsonRpcRequest['id'], result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function errorResponse(id: JsonRpcRequest['id'], code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

async function dispatch(
  request: JsonRpcRequest,
  methods: Map<string, JsonRpcHandler>,
  authToken?: string,
  requiresAuth?: (method: string) => boolean,
): Promise<JsonRpcResponse> {
  if (request.jsonrpc !== undefined && request.jsonrpc !== '2.0') {
    return errorResponse(request.id, -32600, 'Invalid Request');
  }
  if (!request.method || typeof request.method !== 'string') {
    return errorResponse(request.id, -32600, 'Invalid Request');
  }
  if ((authToken === undefined || authToken.length === 0) && requiresAuth?.(request.method)) {
    // Fail closed: a value-moving method cannot run on an unauthenticated
    // control plane merely because the client is on loopback.
    return errorResponse(
      request.id,
      -32001,
      `Authentication required for method: ${request.method}`,
    );
  }
  const method = methods.get(request.method);
  if (!method) return errorResponse(request.id, -32601, `Method not found: ${request.method}`);

  try {
    return response(request.id, await method(request.params));
  } catch (error) {
    // Surface the handler's message to the caller. Masking it as "Internal
    // error" made operational failures (broadcast rejection, missing manager,
    // malformed params) impossible to diagnose from the client side.
    const message = error instanceof Error ? error.message : String(error);
    console.error('[jsonrpc] handler error:', error instanceof Error ? error.stack ?? message : message);
    return errorResponse(request.id, -32000, message);
  }
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    if (Buffer.concat(chunks).length > 10 * 1024 * 1024) throw new Error('Request body too large');
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

function pathname(url: string | undefined): string {
  if (!url) return '/';
  const query = url.indexOf('?');
  return query === -1 ? url : url.slice(0, query);
}

function isOriginAllowed(req: http.IncomingMessage, allowedOrigins: string[] | undefined): boolean {
  const origin = req.headers.origin;
  // Native clients (no browser Origin header) are always allowed.
  if (!origin) return true;
  // RFC-020 H1: browser requests require an explicit allowlist (default deny).
  if (!allowedOrigins || allowedOrigins.length === 0) return false;
  return allowedOrigins.includes(origin);
}

function bearerToken(req: http.IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) return header.slice('Bearer '.length);
  return undefined;
}

function handshakeToken(req: http.IncomingMessage): string | undefined {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const queryToken = url.searchParams.get('token');
  if (queryToken) return queryToken;
  const header = req.headers['sec-websocket-protocol'];
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (typeof raw === 'string') {
    for (const part of raw.split(',')) {
      const protocol = part.trim();
      if (protocol.startsWith('bearer.')) return protocol.slice('bearer.'.length);
      if (protocol) return protocol;
    }
  }
  return undefined;
}

function safeTokenEqual(provided: string | undefined, expected: string): boolean {
  if (provided === undefined) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function authorizeControlPlane(
  req: http.IncomingMessage,
  allowedOrigins: string[] | undefined,
  authToken: string | undefined,
): boolean {
  if (!isOriginAllowed(req, allowedOrigins)) return false;
  if (authToken !== undefined && !safeTokenEqual(bearerToken(req), authToken)) return false;
  return true;
}

function parseObserveCursor(req: http.IncomingMessage): number {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const after = Number(url.searchParams.get('after') ?? NaN);
  if (Number.isFinite(after) && after >= 0) return Math.floor(after);
  const lastEventId = req.headers['last-event-id'];
  const raw = Array.isArray(lastEventId) ? lastEventId[0] : lastEventId;
  const parsed = Number(raw ?? NaN);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0;
}

async function streamObservations(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  observe: NonNullable<ControlServerOptions['observe']>,
): Promise<void> {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });

  let last = parseObserveCursor(req);
  let closed = false;
  let live = false;
  const pending = new Map<number, import('../observe/types.js').OmniaObservation>();

  const write = (obs: import('../observe/types.js').OmniaObservation): void => {
    if (closed || obs.sourceSequence <= last) return;
    last = obs.sourceSequence;
    res.write(`id: ${obs.sourceSequence}\nevent: observation\ndata: ${JSON.stringify(obs)}\n\n`);
  };

  const unsubscribe = observe.bus.subscribe((obs) => {
    if (obs.sourceSequence <= last) return;
    if (live) write(obs);
    else pending.set(obs.sourceSequence, obs);
  });

  const heartbeat = setInterval(() => {
    if (!closed) res.write(': keep-alive\n\n');
  }, 15_000);
  heartbeat.unref?.();

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    unsubscribe();
    res.end();
  };
  req.on('close', cleanup);
  req.on('error', cleanup);

  try {
    const cursor = await observe.store.head();
    res.write(`event: cursor\ndata: ${JSON.stringify({ cursor })}\n\n`);
    // Replay the durable journal, then flush anything the bus delivered while
    // replaying. The journal is the source of truth; no gap, no duplication.
    for (const obs of await observe.store.readSince(last)) write(obs);
    live = true;
    for (const seq of Array.from(pending.keys()).sort((a, b) => a - b)) {
      const obs = pending.get(seq);
      if (obs) write(obs);
    }
    pending.clear();
  } catch (error) {
    console.error('[observe] stream failed:', error instanceof Error ? error.message : String(error));
    cleanup();
  }
}

export function createControlServer(options: ControlServerOptions): ControlServer {
  // RFC-020 H1: a non-loopback bind must be authenticated. Refuse to start a
  // network-exposed control plane without a token.
  const isLoopback = options.host === '127.0.0.1' || options.host === '::1' || options.host === 'localhost';
  if (!isLoopback && (options.authToken === undefined || options.authToken.length === 0)) {
    throw new Error(
      `Refusing to bind the control plane to ${options.host} without a control token (OMNIA_CONTROL_TOKEN)`,
    );
  }

  const methods = options.methods ?? new Map();
  const wsPath = options.wsPath ?? '/rpc';
  const allowedOrigins = options.allowedOrigins;
  const authToken = options.authToken;
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && pathname(req.url) === '/healthz') {
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === 'GET' && pathname(req.url) === '/readyz') {
      const ready = options.isReady?.() ?? false;
      sendJson(res, ready ? 200 : 503, { ok: ready });
      return;
    }
    const route = pathname(req.url);
    if (req.method === 'GET' && (route === '/observe' || route === '/observe/snapshot' || route === '/observe/events')) {
      if (!options.observe) {
        sendJson(res, 404, { error: 'Observation feed not enabled' });
        return;
      }
      if (!authorizeControlPlane(req, allowedOrigins, authToken)) {
        sendJson(res, 403, { error: 'Forbidden' });
        return;
      }
      if (route === '/observe' || route === '/observe/snapshot') {
        try {
          sendJson(res, 200, await options.observe.snapshot());
        } catch (error) {
          sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
        }
        return;
      }
      await streamObservations(req, res, options.observe);
      return;
    }
    if (req.method !== 'POST' || route !== wsPath) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    if (!isOriginAllowed(req, allowedOrigins)) {
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }
    // RFC-020 H1: require application/json — a browser cross-origin `text/plain`
    // POST (a classic CSRF vector that skips CORS preflight) must be rejected.
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
    if (!contentType.startsWith('application/json')) {
      sendJson(res, 415, { error: 'Unsupported Media Type: application/json required' });
      return;
    }
    if (authToken !== undefined && !safeTokenEqual(bearerToken(req), authToken)) {
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }
    try {
      const request = JSON.parse(await readBody(req)) as JsonRpcRequest;
      sendJson(res, 200, await dispatch(request, methods, authToken, options.requiresAuth));
    } catch (error) {
      console.error('[jsonrpc] parse error:', error instanceof Error ? error.stack ?? error.message : String(error));
      sendJson(res, 400, errorResponse(null, -32700, 'Invalid JSON RPC request'));
    }
  });
  const webSockets = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (pathname(req.url) !== wsPath) {
      socket.destroy();
      return;
    }
    if (!isOriginAllowed(req, allowedOrigins)) {
      socket.destroy();
      return;
    }
    if (authToken !== undefined && !safeTokenEqual(handshakeToken(req), authToken)) {
      socket.destroy();
      return;
    }
    webSockets.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      webSockets.emit('connection', ws, req);
    });
  });
  webSockets.on('connection', (socket: WebSocket) => {
    options.onConnection?.(socket);
    socket.on('message', async (data) => {
      try {
        const request = JSON.parse(data.toString()) as JsonRpcRequest;
        socket.send(JSON.stringify(await dispatch(request, methods, authToken, options.requiresAuth)));
      } catch (error) {
        console.error('[jsonrpc] ws parse error:', error instanceof Error ? error.stack ?? error.message : String(error));
        socket.send(JSON.stringify(errorResponse(null, -32700, 'Invalid JSON RPC request')));
      }
    });
  });

  let address: AddressInfo | undefined;
  return {
    get address() { return address; },
    async listen(): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(options.port, options.host, () => {
          server.off('error', reject);
          address = server.address() as AddressInfo;
          resolve();
        });
      });
    },
    async close(): Promise<void> {
      webSockets.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}
