import http, { type IncomingMessage, type Server } from 'node:http';
import type { GatewayAdapter, GatewayRequest, Reply } from './adapter.js';
import { control, error } from './control.js';
import type { Engine } from './core/engine.js';
import { isScenario, SCENARIOS } from './core/scenarios.js';
import { homePage } from './page.js';

const MAX_BODY_BYTES = 1024 * 1024;

export function createServer(engine: Engine, gateways: readonly GatewayAdapter[]): Server {
  const server = http.createServer(async (req, res) => {
    let reply: Reply;
    try {
      reply = await route(req, engine, gateways);
    } catch (err) {
      if (req.destroyed && !req.complete) return; // The client went away.
      console.error(err);
      reply = error(500, 'internal fakemomo error');
    }
    const text = reply.html ?? (reply.body === undefined ? '' : JSON.stringify(reply.body));
    res.statusCode = reply.status;
    if (reply.html !== undefined) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      const script = reply.scriptHash ? `; script-src 'sha256-${reply.scriptHash}'; connect-src 'self'` : '';
      res.setHeader('Content-Security-Policy', `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${script}`);
      res.setHeader('Cache-Control', 'no-store');
    } else if (text) {
      res.setHeader('Content-Type', 'application/json');
    }
    if (reply.reason !== undefined) res.setHeader('x-fakemomo-reason', reply.reason);
    if (reply.location !== undefined) res.setHeader('Location', reply.location);
    res.setHeader('Content-Length', Buffer.byteLength(text));
    if (reply.status === 413) res.setHeader('Connection', 'close');
    res.end(text);
  });
  server.on('close', () => engine.reset());
  return server;
}

async function route(req: IncomingMessage, engine: Engine, gateways: readonly GatewayAdapter[]): Promise<Reply> {
  const [path = '/', search = ''] = (req.url ?? '/').split(/\?(.*)/s);
  const method = req.method ?? 'GET';

  const text = await readBody(req);
  if (text === undefined) return error(413, 'request body is larger than 1 MB');
  let body: unknown;
  let badJson = false;
  try {
    if (text !== '') body = JSON.parse(text);
  } catch {
    badJson = true;
  }

  const request: GatewayRequest = {
    method,
    path,
    query: new URLSearchParams(search),
    headers: req.headers,
    body,
    rawBody: text,
    origin: `http://${req.headers.host ?? 'localhost'}`,
    scenario: undefined,
  };

  if (method === 'GET' && path === '/') return homePage(engine);

  const prefix = path.split('/')[1];
  if (prefix === '_fakemomo') {
    if (badJson) return error(400, 'invalid JSON');
    return (await control(request, engine, gateways)) ?? notFound(method, path);
  }

  const gateway = gateways.find((g) => g.name === prefix || g.rootSegment === prefix);
  if (!gateway) return notFound(method, path);

  const scenario = req.headers['x-fakemomo-scenario'];
  if (scenario !== undefined) {
    if (!isScenario(scenario)) return error(400, `x-fakemomo-scenario must be one of: ${SCENARIOS.join(', ')}`);
    request.scenario = scenario;
  }
  if (gateway.name === prefix) request.path = path.slice(prefix.length + 1);
  // Invalid JSON reaches the adapter as an undefined body, so it can answer in the gateway's own format.
  return (await gateway.handle(request, engine)) ?? notFound(method, path);
}

/** Returns undefined when the body is too large. */
function readBody(req: IncomingMessage): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) {
        chunks.push(chunk);
      } else {
        // Keep reading but store nothing, so the client can still receive the 413.
        chunks.length = 0;
        resolve(undefined);
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function notFound(method: string, path: string): Reply {
  return error(404, `fakemomo has no route ${method} ${path}`);
}
