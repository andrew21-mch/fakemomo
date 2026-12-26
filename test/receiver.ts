import http, { type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import { Engine, type EngineOptions } from '../src/core/engine.js';
import { createGateways } from '../src/gateways/index.js';
import { createServer } from '../src/server.js';

export interface Received {
  at: number;
  method: string | undefined;
  headers: IncomingHttpHeaders;
  body: any;
  raw: string;
}

export async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A real HTTP server standing in for the developer's app. */
export async function startReceiver(t: TestContext, respond: (count: number) => number | Promise<number> = () => 200) {
  const received: Received[] = [];
  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    received.push({ at: Date.now(), method: req.method, headers: req.headers, body: JSON.parse(text), raw: text });
    res.statusCode = await respond(received.length);
    res.end();
  });
  const url = `${await listen(server)}/callback`;
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { url, received };
}

/** fakemomo itself, on a free port, with short timings. */
export async function startFakemomo(t: TestContext, options: Partial<EngineOptions> = {}) {
  const engine = new Engine({ settleMs: 40, lateMs: 200, duplicateGapMs: 60, retrySpeed: 60_000, ...options });
  const server = createServer(engine, createGateways({ tranzakAuthKey: 'hook-key' }));
  const url = await listen(server);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { url, engine };
}

export async function waitFor(condition: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function call(
  url: string,
  init: { method?: string; headers?: Record<string, string>; json?: unknown; raw?: string } = {},
): Promise<{ status: number; body: any }> {
  const body = init.raw ?? (init.json === undefined ? undefined : JSON.stringify(init.json));
  const res = await fetch(url, {
    method: init.method ?? (body === undefined ? 'GET' : 'POST'),
    headers: { 'content-type': 'application/json', ...init.headers },
    ...(body === undefined ? {} : { body }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}
