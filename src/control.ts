import { isObject, type GatewayAdapter, type GatewayRequest, type Reply } from './adapter.js';
import { safeUrl } from './core/delivery.js';
import type { Engine } from './core/engine.js';
import { isScenario, SCENARIOS } from './core/scenarios.js';

const PREFIX = '/_fakemomo';

/** Handles /_fakemomo/*, used by tests and CI. */
export async function control(
  req: GatewayRequest,
  engine: Engine,
  gateways: readonly GatewayAdapter[],
): Promise<Reply | undefined> {
  const route = `${req.method} ${req.path.slice(PREFIX.length)}`;

  if (route === 'GET /payments') return { status: 200, body: { payments: listPayments(engine, gateways) } };
  if (req.method !== 'POST') return undefined;

  // Browsers must ask permission before sending JSON to another site, and we
  // never grant it. This stops other websites from calling these routes.
  const mediaType = (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json') return error(415, 'Content-Type must be application/json');

  if (route === 'POST /scenario') return setScenario(req.body, engine, gateways);
  if (route === 'POST /reset') {
    engine.reset();
    return { status: 200, body: { ok: true } };
  }

  const match = /^POST \/payments\/([^/]+)\/([^/]+)\/resend$/.exec(route);
  if (!match) return undefined;
  const payment = engine.get(match[1] ?? '', match[2] ?? '');
  if (!payment) return error(404, 'payment not found');
  const delivery = await engine.resend(payment);
  return delivery ? { status: 200, body: delivery } : error(409, 'payment has no final result yet');
}

function listPayments(engine: Engine, gateways: readonly GatewayAdapter[]) {
  return engine.list().map((payment) => ({
    gateway: payment.gateway.name,
    id: payment.id,
    amount: payment.amount,
    currency: payment.currency,
    scenario: payment.scenario,
    state: payment.state,
    status: gateways.find((g) => g.name === payment.gateway.name)?.status(payment),
    failureReason: payment.state === 'failed' ? payment.failureReason : undefined,
    createdAt: payment.createdAt.toISOString(),
    settledAt: payment.settledAt?.toISOString(),
    callbackUrl: payment.callbackUrl === undefined ? null : safeUrl(payment.callbackUrl),
    deliveries: payment.deliveries,
  }));
}

function setScenario(body: unknown, engine: Engine, gateways: readonly GatewayAdapter[]): Reply {
  if (!isObject(body)) return error(400, 'body must be a JSON object');
  const unknown = Object.keys(body).find((key) => !['default', 'next', 'failureReason'].includes(key));
  if (unknown !== undefined) return error(400, `unknown field "${unknown}"`);

  const { default: fallback, next, failureReason } = body;
  for (const value of [fallback, next]) {
    if (value !== undefined && !isScenario(value)) return error(400, `scenario must be one of: ${SCENARIOS.join(', ')}`);
  }
  const codes = [...new Set(gateways.flatMap((g) => g.failureCodes))];
  if (failureReason !== undefined && !(typeof failureReason === 'string' && codes.includes(failureReason))) {
    return error(400, `failureReason must be one of: ${codes.join(', ')}`);
  }

  const { scenarios } = engine;
  if (isScenario(fallback)) scenarios.default = fallback;
  // With "next", the reason is used once too. Otherwise it stays until changed.
  if (isScenario(next)) scenarios.next = { scenario: next, failureReason };
  else if (failureReason !== undefined) scenarios.failureReason = failureReason;

  return {
    status: 200,
    body: {
      default: scenarios.default,
      next: scenarios.next?.scenario ?? null,
      failureReason: scenarios.next?.failureReason ?? scenarios.failureReason ?? null,
    },
  };
}

export function error(status: number, message: string): Reply {
  return { status, body: { error: message } };
}
