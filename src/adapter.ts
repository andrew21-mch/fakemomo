import type { IncomingHttpHeaders } from 'node:http';
import type { Engine, GatewayRules, Payment } from './core/engine.js';
import type { Scenario } from './core/scenarios.js';

export interface GatewayRequest {
  method: string;
  /** Path without the gateway prefix, for example /v2/deposits */
  path: string;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
  /** Parsed JSON. Undefined when the body is empty or not valid JSON. */
  body: unknown;
  /** Already validated x-fakemomo-scenario header. */
  scenario: Scenario | undefined;
}

export interface Reply {
  status: number;
  /** Sent as JSON. Undefined sends an empty body. */
  body?: unknown;
}

/** One per gateway. Its name is also its URL prefix. */
export interface GatewayAdapter extends GatewayRules {
  /** The gateway's own word for the payment's state. */
  status(payment: Payment): string;
  /** Returns undefined when the route does not exist. */
  handle(req: GatewayRequest, engine: Engine): Promise<Reply | undefined>;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
