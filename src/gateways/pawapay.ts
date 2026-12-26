/**
 * pawaPay Merchant API v2, deposits only.
 *
 * Sources: the project spec and https://docs.pawapay.io/v2 (read 2026-12-26).
 * Anything marked UNVERIFIED is in neither and needs a real sandbox response.
 */
import { randomUUID } from 'node:crypto';
import { isObject, type GatewayAdapter, type GatewayRequest, type Reply } from '../adapter.js';
import type { Engine, Payment, State } from '../core/engine.js';

const MINUTE = 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Provider {
  country: string;
  currency: string;
  phone: RegExp;
  min: number;
  max: number;
}

// Codes, country, currency and "no decimals" are from the docs' provider list.
// UNVERIFIED: the limits. Real ones are set per account, see "active configuration".
// UNVERIFIED: the exact phone rule. Docs: digits only, with country code, valid length.
const CAMEROON: Provider = { country: 'CMR', currency: 'XAF', phone: /^237\d{9}$/, min: 1, max: 1_000_000 };
const PROVIDERS = new Map<string, Provider>([
  ['MTN_MOMO_CMR', CAMEROON],
  ['ORANGE_CMR', CAMEROON],
]);

// PAYMENT_NOT_APPROVED is the documented text. UNVERIFIED: all the other texts.
const FAILURES: Record<string, string> = {
  PAYMENT_NOT_APPROVED: 'The customer did not approve the authorisation for this payment',
  INSUFFICIENT_BALANCE: 'The customer does not have enough funds to complete this payment.',
  PAYMENT_IN_PROGRESS: 'The customer has a payment already pending.',
  PAYER_NOT_FOUND: 'The phone number does not belong to the provider.',
  // Not in the spec, but the docs list it and the Cameroon sandbox numbers return it.
  PAYER_LIMIT_REACHED: 'The customer has reached a transaction limit of their mobile money wallet.',
  WALLET_LIMIT_REACHED: 'The customer has reached a wallet limit.',
  CUSTOMER_NOT_ELIGIBLE: "The customer's account with the provider does not allow this payment.",
  UNSPECIFIED_FAILURE: 'The provider did not give any information about the reason for this failure.',
};

const STATUS: Record<State, string> = {
  accepted: 'ACCEPTED',
  processing: 'PROCESSING',
  succeeded: 'COMPLETED',
  failed: 'FAILED',
  cancelled: 'FAILED', // Never happens: pawaPay deposits have no cancel step here.
};

export const pawapay: GatewayAdapter = {
  name: 'pawapay',
  failureCodes: Object.keys(FAILURES),
  defaultFailure: 'PAYMENT_NOT_APPROVED',
  callback: {
    timeoutMs: 30_000,
    retryDelaysMs: [1, 1, 3, 5, 5, 5, 5].map((minutes) => minutes * MINUTE),
    isDelivered: (httpStatus) => httpStatus === 200,
  },
  status: (payment) => STATUS[payment.state],
  callbackBody: describe,

  async handle(req, engine) {
    const id = /^\/v2\/deposits\/([^/]+)$/.exec(req.path)?.[1];
    const isCreate = req.method === 'POST' && req.path === '/v2/deposits';
    const isCheck = req.method === 'GET' && id !== undefined;
    if (!isCreate && !isCheck) return undefined;

    if (!/^Bearer\s+\S/i.test(req.headers.authorization ?? '')) {
      // UNVERIFIED: the message. The docs only show the AUTHENTICATION_ERROR text.
      return reject(401, req.body, 'NO_AUTHENTICATION', 'The API token was not found in the request headers.');
    }
    if (isCreate) return createDeposit(req, engine);

    const payment = id === undefined ? undefined : engine.get('pawapay', id);
    return {
      status: 200,
      body: payment ? { status: 'FOUND', data: describe(payment) } : { status: 'NOT_FOUND' },
    };
  },
};

async function createDeposit(req: GatewayRequest, engine: Engine): Promise<Reply> {
  const { body } = req;
  if (!isObject(body)) {
    return reject(
      400,
      body,
      'INVALID_INPUT',
      'We are unable to parse the body of the request. Please consult API documentation for valid request payload.',
    );
  }

  // UNVERIFIED: the order in which pawaPay runs its checks.
  const payer = isObject(body.payer) ? body.payer : {};
  const account = isObject(payer.accountDetails) ? payer.accountDetails : {};
  const required: Record<string, unknown> = {
    depositId: body.depositId,
    amount: body.amount,
    currency: body.currency,
    payer: body.payer,
    type: payer.type,
    accountDetails: payer.accountDetails,
    phoneNumber: account.phoneNumber,
    provider: account.provider,
  };
  // A payer or accountDetails of the wrong type is invalid, not missing its children.
  if (body.payer != null && !isObject(body.payer)) return invalid(body, 'payer');
  if (payer.accountDetails != null && !isObject(payer.accountDetails)) return invalid(body, 'accountDetails');
  for (const [name, value] of Object.entries(required)) {
    if (value === undefined || value === null) {
      return reject(400, body, 'MISSING_PARAMETER', `Request does not include the required parameter '${name}'.`);
    }
  }

  const { depositId, amount, currency, customerMessage, clientReferenceId, metadata } = body;
  const { phoneNumber, provider } = account;
  if (typeof depositId !== 'string' || !UUID.test(depositId)) return invalid(body, 'depositId');
  // The documented pattern forbids trailing zeros, yet the docs also use "10.50" as an example.
  // UNVERIFIED: so well-formed decimals get INVALID_AMOUNT below, trailing zeros included.
  if (typeof amount !== 'string' || !/^(0|[1-9]\d{0,17})(\.\d{1,4})?$/.test(amount)) return invalid(body, 'amount');
  if (typeof currency !== 'string') return invalid(body, 'currency');
  if (payer.type !== 'MMO') return invalid(body, 'type');
  if (typeof phoneNumber !== 'string') return invalid(body, 'phoneNumber');
  if (typeof provider !== 'string') return invalid(body, 'provider');
  if (customerMessage != null && !(typeof customerMessage === 'string' && /^[a-zA-Z0-9 ]{4,22}$/.test(customerMessage))) {
    return invalid(body, 'customerMessage');
  }
  if (clientReferenceId != null && typeof clientReferenceId !== 'string') return invalid(body, 'clientReferenceId');
  if (metadata != null && !(Array.isArray(metadata) && metadata.length <= 10 && metadata.every(isObject))) {
    return invalid(body, 'metadata');
  }

  if (engine.get('pawapay', depositId)) {
    // The docs' example also has "created". The spec does not, so it is left out.
    return { status: 200, body: { depositId, status: 'DUPLICATE_IGNORED' } };
  }

  // UNVERIFIED: that a rejected depositId can be used again. Rejected deposits are not stored.
  const rules = PROVIDERS.get(provider);
  if (!rules) {
    // UNVERIFIED: the message.
    return reject(200, body, 'INVALID_PROVIDER', `The provider '${provider}' is not valid for this request.`);
  }
  if (currency !== rules.currency) {
    return reject(
      200,
      body,
      'INVALID_CURRENCY',
      `The currency '${currency}' is not supported with provider '${provider}'. Please consult API docs for supported currencies.`,
    );
  }
  if (!rules.phone.test(phoneNumber)) {
    return reject(
      200,
      body,
      'INVALID_PHONE_NUMBER',
      `The phone number '${phoneNumber}' seems to be invalid for the provider '${provider}'.`,
    );
  }
  if (amount.includes('.')) {
    return reject(200, body, 'INVALID_AMOUNT', `The provider ${provider} only supports up to '0' decimal places in amount.`);
  }
  if (Number(amount) < rules.min || Number(amount) > rules.max) {
    return reject(
      200,
      body,
      'AMOUNT_OUT_OF_BOUNDS',
      `The amount needs to be more than '${rules.min}' and less than '${rules.max}' for provider '${provider}'.`,
    );
  }

  const payment = engine.create(pawapay, {
    id: depositId,
    amount,
    currency,
    phone: phoneNumber,
    scenario: req.scenario,
    data: {
      country: rules.country,
      phoneNumber,
      provider,
      // The real default is your company name. UNVERIFIED: this placeholder.
      customerMessage: customerMessage ?? 'fakemomo',
      clientReferenceId: clientReferenceId ?? undefined,
      metadata: metadata == null ? undefined : flattenMetadata(metadata as Record<string, unknown>[]),
      providerTransactionId: randomUUID(),
    },
  });
  await engine.start(payment);
  return {
    status: 200,
    body: { depositId, status: 'ACCEPTED', nextStep: 'FINAL_STATUS', created: timestamp(payment.createdAt) },
  };
}

/** The deposit as shown by the status check and sent in the callback. */
function describe(payment: Payment): Record<string, unknown> {
  const { data } = payment;
  return {
    depositId: payment.id,
    status: STATUS[payment.state],
    // UNVERIFIED: returned exactly as sent. One docs example sends "100" and gets back "100.00".
    amount: payment.amount,
    currency: payment.currency,
    country: data.country,
    payer: { type: 'MMO', accountDetails: { phoneNumber: data.phoneNumber, provider: data.provider } },
    customerMessage: data.customerMessage,
    // Undefined fields are dropped from the JSON.
    clientReferenceId: data.clientReferenceId,
    created: timestamp(payment.createdAt),
    // UNVERIFIED: that a failed deposit has no providerTransactionId. The docs' example has none.
    providerTransactionId: payment.state === 'succeeded' ? data.providerTransactionId : undefined,
    failureReason:
      payment.state === 'failed'
        ? { failureCode: payment.failureReason, failureMessage: FAILURES[payment.failureReason] }
        : undefined,
    metadata: data.metadata,
  };
}

/** Requests send a list of one-field objects. Responses return a single object. */
function flattenMetadata(items: Record<string, unknown>[]): Record<string, unknown> {
  return Object.fromEntries(items.flatMap((item) => Object.entries(item).filter(([key]) => key !== 'isPII')));
}

/** pawaPay timestamps have no milliseconds: 2020-10-19T08:17:01Z */
function timestamp(date: Date): string {
  return date.toISOString().replace(/\.\d+Z$/, 'Z');
}

function invalid(body: unknown, name: string): Reply {
  return reject(
    400,
    body,
    'INVALID_PARAMETER',
    `Value for parameter '${name}' is invalid. Please consult API documentation for validation rules.`,
  );
}

function reject(status: number, body: unknown, failureCode: string, failureMessage: string): Reply {
  const depositId = isObject(body) && typeof body.depositId === 'string' ? body.depositId : undefined;
  return { status, body: { depositId, status: 'REJECTED', failureReason: { failureCode, failureMessage } } };
}
