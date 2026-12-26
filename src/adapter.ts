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
  /** The body as received, for pages that submit HTML forms. */
  rawBody: string;
  /** How the caller reached fakemomo, for example http://127.0.0.1:23710 */
  origin: string;
  /** Already validated x-fakemomo-scenario header. */
  scenario: Scenario | undefined;
}

export interface Reply {
  status: number;
  /** Sent as JSON. Undefined sends an empty body. */
  body?: unknown;
  /** Sent as an HTML page instead of JSON. */
  html?: string;
  /** SHA-256 of the page's one inline script. Without it, scripts are blocked. */
  scriptHash?: string;
  /** Why the request was refused, sent as x-fakemomo-reason, for gateways whose errors have no body. */
  reason?: string;
  /** Redirect target. */
  location?: string;
}

/** One per gateway. Its name is also its URL prefix. */
export interface GatewayAdapter extends GatewayRules {
  /**
   * A first path segment that also belongs to this gateway, for client libraries that cannot add the prefix.
   * It stays in req.path.
   */
  rootSegment?: string;
  /** The gateway's own word for the payment's state. */
  status(payment: Payment): string;
  /** Returns undefined when the route does not exist. */
  handle(req: GatewayRequest, engine: Engine): Promise<Reply | undefined>;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
