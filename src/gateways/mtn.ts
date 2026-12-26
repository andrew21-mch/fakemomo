/**
 * MTN MoMo Collections: request to pay, plus the sandbox provisioning routes it needs.
 *
 * Sources: the project spec, and the docs and API schema on https://momodeveloper.mtn.com (read 2026-12-26).
 * Anything marked UNVERIFIED is in neither and needs a real sandbox response.
 */
import { randomBytes, randomInt } from 'node:crypto';
import { isObject, type GatewayAdapter, type GatewayRequest, type Reply } from '../adapter.js';
import type { Engine, Payment, State } from '../core/engine.js';
import { isHttpUrl } from '../html.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// The texts for PAYER_NOT_FOUND ("Payee" is MTN's own wording) and INTERNAL_PROCESSING_ERROR are documented.
// UNVERIFIED: the others.
const FAILURES: Record<string, string> = {
  PAYER_NOT_FOUND: 'Payee does not exist',
  NOT_ENOUGH_FUNDS: 'The payer does not have enough funds.',
  PAYER_LIMIT_REACHED: "The payer's limit has been breached.",
  PAYMENT_NOT_APPROVED: 'The payment was not approved.',
  APPROVAL_REJECTED: 'The approval was rejected.',
  EXPIRED: 'The approval has expired.',
  INTERNAL_PROCESSING_ERROR: 'An internal error occurred while processing.',
};

const STATUS: Record<State, string> = {
  accepted: 'PENDING',
  processing: 'PENDING',
  succeeded: 'SUCCESSFUL',
  failed: 'FAILED',
  cancelled: 'FAILED', // Never happens: there is no cancel step.
};

/** API users created through the provisioning route, forgotten on reset. */
const apiUsers = new WeakMap<object, Set<string>>();

export const mtn: GatewayAdapter = {
  name: 'mtn',
  failureCodes: Object.keys(FAILURES),
  defaultFailure: 'APPROVAL_REJECTED',
  callback: {
    // Docs: sent once, no retry. UNVERIFIED: the timeout, and that any 2xx counts as delivered.
    timeoutMs: 30_000,
    retryDelaysMs: [],
    isDelivered: (httpStatus) => httpStatus >= 200 && httpStatus < 300,
  },
  status: (payment) => STATUS[payment.state],
  callbackBody: describe,

  async handle(req, engine) {
    const route = `${req.method} ${req.path}`;
    const keyFor = /^POST \/v1_0\/apiuser\/([^/]+)\/apikey$/.exec(route)?.[1];
    const statusOf = /^GET \/collection\/v1_0\/requesttopay\/([^/]+)$/.exec(route)?.[1];
    const isUser = route === 'POST /v1_0/apiuser';
    const isToken = route === 'POST /collection/token/' || route === 'POST /collection/token';
    const isPay = route === 'POST /collection/v1_0/requesttopay';
    if (!isUser && !isToken && !isPay && keyFor === undefined && statusOf === undefined) return undefined;

    if (!req.headers['ocp-apim-subscription-key']) {
      // UNVERIFIED: the body. The docs only give 401 and "access denied due to invalid subscription key".
      return {
        status: 401,
        body: { statusCode: 401, message: 'Access denied due to missing subscription key.' },
      };
    }
    if (isUser) return createUser(req, engine);
    if (keyFor !== undefined) {
      if (!apiUsers.get(engine.run)?.has(keyFor)) return notFound();
      return { status: 201, body: { apiKey: randomBytes(16).toString('hex') } };
    }
    if (isToken) return createToken(req);

    if (!/^Bearer\s+\S/i.test(req.headers.authorization ?? '')) {
      return { status: 401, body: { error: 'invalid_token' } }; // UNVERIFIED: the body.
    }
    const target = header(req, 'x-target-environment');
    if (target === undefined) return badRequest('X-Target-Environment header is missing'); // UNVERIFIED: 400.
    if (!/^(sandbox|mtn[a-z]+)$/.test(target)) {
      return error(500, 'NOT_ALLOWED_TARGET_ENVIRONMENT', 'Access to target environment is forbidden.');
    }
    if (isPay) return requestToPay(req, engine, target);

    const id = statusOf ?? '';
    if (!UUID.test(id)) return badRequest('the reference ID in the URL is not a UUID');
    const payment = engine.get('mtn', id);
    return payment ? { status: 200, body: describe(payment) } : notFound();
  },
};

function createUser(req: GatewayRequest, engine: Engine): Reply {
  const id = header(req, 'x-reference-id');
  if (id === undefined || !UUID_V4.test(id)) return badRequest('X-Reference-Id must be a version 4 UUID');
  if (!isObject(req.body) || typeof req.body.providerCallbackHost !== 'string') {
    return badRequest('providerCallbackHost is missing or not a string');
  }
  const users = apiUsers.get(engine.run) ?? new Set<string>();
  apiUsers.set(engine.run, users);
  if (users.has(id)) return duplicate();
  users.add(id);
  return { status: 201 };
}

/** Accepts any API user and key, created here or not. */
function createToken(req: GatewayRequest): Reply {
  const encoded = /^Basic\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';
  if (!/^[^:]+:.+$/s.test(Buffer.from(encoded, 'base64').toString('utf8'))) {
    return { status: 401, body: { error: 'login_failed' } }; // Shape documented. UNVERIFIED: the value.
  }
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const token = `${part({ alg: 'none', typ: 'JWT' })}.${part({ iss: 'fakemomo' })}.${randomBytes(16).toString('base64url')}`;
  // Fields documented. UNVERIFIED: the values of token_type and expires_in.
  return { status: 200, body: { access_token: token, token_type: 'access_token', expires_in: 3600 } };
}

async function requestToPay(req: GatewayRequest, engine: Engine, target: string): Promise<Reply> {
  const id = header(req, 'x-reference-id');
  if (id === undefined || !UUID_V4.test(id)) return badRequest('X-Reference-Id must be a version 4 UUID');
  const callbackUrl = header(req, 'x-callback-url');
  if (callbackUrl !== undefined && !isHttpUrl(callbackUrl)) return badRequest('X-Callback-Url is not an http(s) URL');

  const { body } = req;
  if (!isObject(body)) return badRequest('the body is not a JSON object');
  const problem = findProblem(body);
  if (problem !== undefined) return badRequest(problem);
  // UNVERIFIED: whether MTN checks for a repeated reference before the body.
  if (engine.get('mtn', id)) return duplicate();

  const currency = body.currency as string;
  // Docs: "The currency used in Sandbox is EUR". UNVERIFIED: the message.
  if (target === 'sandbox' && currency !== 'EUR') return error(500, 'INVALID_CURRENCY', 'Currency not supported.');

  const payer = body.payer as { partyIdType: string; partyId: string };
  const payment = engine.create(mtn, {
    id,
    amount: body.amount as string,
    currency,
    phone: payer.partyId,
    scenario: req.scenario,
    callbackUrl,
    data: {
      externalId: body.externalId ?? undefined,
      payer: { partyIdType: payer.partyIdType, partyId: payer.partyId },
      payerMessage: body.payerMessage ?? undefined,
      payeeNote: body.payeeNote ?? undefined,
      financialTransactionId: String(randomInt(1e9, 1e10)),
    },
  });
  await engine.start(payment);
  return { status: 202 };
}

// The schema has the types but no list of required fields. UNVERIFIED: that these three are.
function findProblem(body: Record<string, unknown>): string | undefined {
  const { amount, currency, payer } = body;
  if (typeof amount !== 'string' || !/^\d+(\.\d+)?$/.test(amount) || Number(amount) <= 0) {
    return 'amount must be a string with a positive number';
  }
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return 'currency must be a 3-letter code';
  if (!isObject(payer) || typeof payer.partyId !== 'string') return 'payer.partyId is missing or not a string';
  switch (payer.partyIdType) {
    case 'MSISDN':
      if (!/^[1-9]\d{6,14}$/.test(payer.partyId)) return 'payer.partyId must be digits with the country code, without +';
      break;
    case 'EMAIL':
      if (!/^[^@\s]+@[^@\s]+$/.test(payer.partyId)) return 'payer.partyId must be an e-mail address';
      break;
    case 'PARTY_CODE':
      if (!UUID.test(payer.partyId)) return 'payer.partyId must be a UUID';
      break;
    default:
      return 'payer.partyIdType must be MSISDN, EMAIL or PARTY_CODE';
  }
  for (const name of ['externalId', 'payerMessage', 'payeeNote']) {
    const value = body[name];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') return `${name} must be a string`;
    if (name === 'externalId') continue;
    // Docs: 400 for more than 160 characters and for special characters, "for example an apostrophe".
    // UNVERIFIED: which other characters are refused.
    if (value.length > 160) return `${name} is longer than 160 characters`;
    if (value.includes("'")) return `${name} contains an apostrophe`;
  }
  return undefined;
}

/** The status check body, also sent as the callback. It has no reference ID. */
function describe(payment: Payment): Record<string, unknown> {
  const { data, state } = payment;
  return {
    amount: payment.amount,
    currency: payment.currency,
    // Undefined fields are dropped from the JSON.
    financialTransactionId: state === 'succeeded' ? data.financialTransactionId : undefined,
    externalId: data.externalId,
    payer: data.payer,
    payerMessage: data.payerMessage,
    payeeNote: data.payeeNote,
    status: STATUS[state],
    reason: state === 'failed' ? { code: payment.failureReason, message: FAILURES[payment.failureReason] } : undefined,
  };
}

function header(req: GatewayRequest, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** In the schema a 400 has no body, so the reason goes in a fakemomo header. */
function badRequest(reason: string): Reply {
  return { status: 400, reason };
}

function duplicate(): Reply {
  return error(409, 'RESOURCE_ALREADY_EXIST', 'Duplicated reference id. Creation of resource failed.');
}

function notFound(): Reply {
  return error(404, 'RESOURCE_NOT_FOUND', 'Requested resource was not found.');
}

function error(status: number, code: string, message: string): Reply {
  return { status, body: { code, message } };
}
