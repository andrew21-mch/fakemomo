/**
 * pawaPay Merchant API v2: deposits, directly or through the hosted Payment Page.
 *
 * Sources: the project spec and https://docs.pawapay.io/v2 (read 2026-12-26).
 * Anything marked UNVERIFIED is in neither and needs a real sandbox response.
 */
import { randomUUID } from 'node:crypto';
import { isObject, type GatewayAdapter, type GatewayRequest, type Reply } from '../adapter.js';
import type { Engine, Payment, State } from '../core/engine.js';
import type { Scenario } from '../core/scenarios.js';
import { messagePage, payPage, waitingPage } from './pawapay-page.js';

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
    const route = `${req.method} ${req.path}`;
    // Opened by the customer's browser, so there is no API token.
    if (route === 'GET /pay') return showPage(req, engine);
    if (route === 'POST /pay') return submitPage(req, engine);

    const id = /^GET \/v2\/deposits\/([^/]+)$/.exec(route)?.[1];
    const create =
      route === 'POST /v2/deposits' ? createDeposit : route === 'POST /v2/paymentpage' ? createPage : undefined;
    if (!create && id === undefined) return undefined;

    if (!/^Bearer\s+\S/i.test(req.headers.authorization ?? '')) {
      // UNVERIFIED: the message. The docs only show the AUTHENTICATION_ERROR text.
      return reject(401, req.body, 'NO_AUTHENTICATION', 'The API token was not found in the request headers.');
    }
    if (create) {
      if (isObject(req.body)) return create(req, req.body, engine);
      return reject(
        400,
        req.body,
        'INVALID_INPUT',
        'We are unable to parse the body of the request. Please consult API documentation for valid request payload.',
      );
    }

    const payment = id === undefined ? undefined : engine.get('pawapay', id);
    return {
      status: 200,
      body: payment ? { status: 'FOUND', data: describe(payment) } : { status: 'NOT_FOUND' },
    };
  },
};

// ---- Direct deposits ----

async function createDeposit(req: GatewayRequest, body: Record<string, unknown>, engine: Engine): Promise<Reply> {
  // UNVERIFIED: the order in which pawaPay runs its checks.
  const payer = isObject(body.payer) ? body.payer : {};
  const account = isObject(payer.accountDetails) ? payer.accountDetails : {};
  // A payer or accountDetails of the wrong type is invalid, not missing its children.
  if (body.payer != null && !isObject(body.payer)) return invalid(body, 'payer');
  if (payer.accountDetails != null && !isObject(payer.accountDetails)) return invalid(body, 'accountDetails');

  const { depositId, amount, currency } = body;
  const { phoneNumber, provider } = account;
  const problem =
    checkRequired(body, {
      depositId,
      amount,
      currency,
      payer: body.payer,
      type: payer.type,
      accountDetails: payer.accountDetails,
      phoneNumber,
      provider,
    }) ?? checkCommon(body);
  if (problem) return problem;
  if (!isAmount(amount)) return invalid(body, 'amount');
  if (typeof currency !== 'string') return invalid(body, 'currency');
  if (payer.type !== 'MMO') return invalid(body, 'type');
  if (typeof phoneNumber !== 'string') return invalid(body, 'phoneNumber');
  if (typeof provider !== 'string') return invalid(body, 'provider');

  const id = depositId as string; // Checked by checkCommon.
  if (engine.get('pawapay', id)) {
    // The docs' example also has "created". The spec does not, so it is left out.
    return { status: 200, body: { depositId: id, status: 'DUPLICATE_IGNORED' } };
  }

  // UNVERIFIED: that a rejected depositId can be used again. Rejected deposits are not stored.
  const refusal = refuse(provider, { currency, phoneNumber, amount });
  if (refusal) return reject(200, body, refusal.code, refusal.message);

  const payment = await startDeposit(engine, { id, amount, currency, phoneNumber, provider, scenario: req.scenario, body });
  return {
    status: 200,
    body: { depositId: id, status: 'ACCEPTED', nextStep: 'FINAL_STATUS', created: timestamp(payment.createdAt) },
  };
}

interface DepositInput {
  id: string;
  amount: string;
  currency: string;
  phoneNumber: string;
  provider: string;
  scenario: Scenario | undefined;
  /** The validated API request, for the optional fields. */
  body: Record<string, unknown>;
}

async function startDeposit(engine: Engine, input: DepositInput): Promise<Payment> {
  const { id, amount, currency, phoneNumber, provider, scenario, body } = input;
  const payment = engine.create(pawapay, {
    id,
    amount,
    currency,
    phone: phoneNumber,
    scenario,
    data: {
      country: PROVIDERS.get(provider)?.country,
      phoneNumber,
      provider,
      // The real default is your company name. UNVERIFIED: this placeholder.
      customerMessage: body.customerMessage ?? 'fakemomo',
      clientReferenceId: body.clientReferenceId ?? undefined,
      metadata: body.metadata == null ? undefined : flattenMetadata(body.metadata as Record<string, unknown>[]),
      providerTransactionId: randomUUID(),
    },
  });
  await engine.start(payment);
  return payment;
}

// ---- Payment Page ----

interface PageSession {
  depositId: string;
  returnUrl: string;
  /** Undefined when the customer may choose. */
  amount: string | undefined;
  phoneNumber: string | undefined;
  reason: string | undefined;
  scenario: Scenario | undefined;
  body: Record<string, unknown>;
  expiresAt: number;
}

const PAGE_LIFETIME = 15 * MINUTE;
/** Sessions by token, forgotten on reset. */
const sessions = new WeakMap<object, Map<string, PageSession>>();

async function createPage(req: GatewayRequest, body: Record<string, unknown>, engine: Engine): Promise<Reply> {
  const { depositId, returnUrl, amountDetails, phoneNumber, language, country, reason } = body;
  const problem = checkRequired(body, { depositId, returnUrl }) ?? checkCommon(body);
  if (problem) return problem;
  if (typeof returnUrl !== 'string' || !isHttpUrl(returnUrl)) return invalid(body, 'returnUrl');
  if (language != null && language !== 'EN' && language !== 'FR') return invalid(body, 'language');
  if (reason != null && !(typeof reason === 'string' && reason.length >= 1 && reason.length <= 50)) {
    return invalid(body, 'reason');
  }
  if (phoneNumber != null && typeof phoneNumber !== 'string') return invalid(body, 'phoneNumber');
  // UNVERIFIED: the answer for a country that is not enabled. fakemomo only knows Cameroon.
  if (country != null && country !== CAMEROON.country) return invalid(body, 'country');

  let amount: string | undefined;
  let currency: string | undefined;
  if (amountDetails != null) {
    if (!isObject(amountDetails)) return invalid(body, 'amountDetails');
    const missing = checkRequired(body, { amount: amountDetails.amount, currency: amountDetails.currency });
    if (missing) return missing;
    if (!isAmount(amountDetails.amount)) return invalid(body, 'amount');
    if (typeof amountDetails.currency !== 'string') return invalid(body, 'currency');
    ({ amount, currency } = amountDetails as { amount: string; currency: string });
    // Docs: "It is not possible to fix the amount without specifying the country", though one
    // example gives only the phone number. UNVERIFIED: the error code.
    if (country == null && phoneNumber == null) return checkRequired(body, { country }) as Reply;
  }
  // UNVERIFIED: which provider the message names, as the customer has not chosen one yet.
  const refusal = refuse('MTN_MOMO_CMR', { currency, phoneNumber: phoneNumber ?? undefined, amount });
  if (refusal) return reject(200, body, refusal.code, refusal.message);

  // UNVERIFIED: the answer when this depositId was already paid. Here the page itself says so.
  const token = randomUUID();
  const open = sessions.get(engine.run) ?? new Map<string, PageSession>();
  sessions.set(engine.run, open);
  open.set(token, {
    depositId: depositId as string, // Checked by checkCommon.
    returnUrl,
    amount,
    phoneNumber: phoneNumber ?? undefined,
    reason: reason ?? undefined,
    scenario: req.scenario,
    body,
    expiresAt: Date.now() + PAGE_LIFETIME,
  });
  return { status: 200, body: { redirectUrl: `${req.origin}/pawapay/pay?token=${token}` } };
}

/** The form, then a waiting page, then the way back to the shop. */
async function showPage(req: GatewayRequest, engine: Engine): Promise<Reply> {
  const session = findSession(req, engine);
  if (!session) return pageNotFound();
  const payment = engine.get('pawapay', session.depositId);
  if (!payment) return isExpired(session) ? pageExpired() : { status: 200, html: payPage(formView(session)) };

  const back = new URL(session.returnUrl);
  back.searchParams.set('depositId', session.depositId);
  // UNVERIFIED: that a failed payment also returns the customer to returnUrl.
  if (payment.settledAt) return { status: 302, location: back.href };
  return { status: 200, html: waitingPage(back.href) };
}

async function submitPage(req: GatewayRequest, engine: Engine): Promise<Reply> {
  const session = findSession(req, engine);
  if (!session) return pageNotFound();
  // Pressing Pay twice must not pay twice.
  if (!engine.get('pawapay', session.depositId)) {
    if (isExpired(session)) return pageExpired();
    const form = new URLSearchParams(req.rawBody);
    const digits = (form.get('phoneNumber') ?? '').replace(/\D/g, '');
    const phoneNumber = session.phoneNumber ?? (digits.length === 9 ? `237${digits}` : digits);
    const amount = session.amount ?? (form.get('amount') ?? '').trim();
    const provider = form.get('provider') ?? '';
    const { currency } = CAMEROON;
    const error = isAmount(amount)
      ? refuse(provider, { currency, phoneNumber, amount })?.message
      : 'Enter the amount as a whole number.';
    if (error) return { status: 422, html: payPage({ ...formView(session), error }) };
    const { depositId: id, scenario, body } = session;
    await startDeposit(engine, { id, amount, currency, phoneNumber, provider, scenario, body });
  }
  return { status: 303, location: `/pawapay/pay?token=${req.query.get('token')}` };
}

function findSession(req: GatewayRequest, engine: Engine): PageSession | undefined {
  return sessions.get(engine.run)?.get(req.query.get('token') ?? '');
}

function isExpired(session: PageSession): boolean {
  return Date.now() >= session.expiresAt;
}

function formView({ amount, phoneNumber, reason }: PageSession) {
  return { amount, phoneNumber, reason, currency: CAMEROON.currency, providers: [...PROVIDERS.keys()] };
}

// UNVERIFIED: how the real page words these.
function pageNotFound(): Reply {
  return { status: 404, html: messagePage('Page not found', 'This payment page does not exist. Start the payment again.') };
}

function pageExpired(): Reply {
  return { status: 410, html: messagePage('Page expired', 'Payment pages work for 15 minutes. Start the payment again.') };
}

function isHttpUrl(text: string): boolean {
  return URL.canParse(text) && /^https?:$/.test(new URL(text).protocol);
}

// ---- Checks shared by both ----

function checkRequired(body: unknown, fields: Record<string, unknown>): Reply | undefined {
  const missing = Object.keys(fields).find((name) => fields[name] === undefined || fields[name] === null);
  if (missing === undefined) return undefined;
  return reject(400, body, 'MISSING_PARAMETER', `Request does not include the required parameter '${missing}'.`);
}

function checkCommon(body: Record<string, unknown>): Reply | undefined {
  const { depositId, customerMessage, clientReferenceId, metadata } = body;
  if (typeof depositId !== 'string' || !UUID.test(depositId)) return invalid(body, 'depositId');
  if (customerMessage != null && !(typeof customerMessage === 'string' && /^[a-zA-Z0-9 ]{4,22}$/.test(customerMessage))) {
    return invalid(body, 'customerMessage');
  }
  if (clientReferenceId != null && typeof clientReferenceId !== 'string') return invalid(body, 'clientReferenceId');
  if (metadata != null && !(Array.isArray(metadata) && metadata.length <= 10 && metadata.every(isObject))) {
    return invalid(body, 'metadata');
  }
  return undefined;
}

// The documented pattern forbids trailing zeros, yet the docs also use "10.50" as an example.
// UNVERIFIED: so well-formed decimals get INVALID_AMOUNT from refuse(), trailing zeros included.
function isAmount(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9]\d{0,17})(\.\d{1,4})?$/.test(value);
}

/** The business rules that pawaPay answers with HTTP 200. Skips fields that are not known yet. */
function refuse(
  provider: string,
  { currency, phoneNumber, amount }: Partial<Record<'currency' | 'phoneNumber' | 'amount', string | undefined>>,
): { code: string; message: string } | undefined {
  const rules = PROVIDERS.get(provider);
  if (!rules) {
    // UNVERIFIED: the message.
    return { code: 'INVALID_PROVIDER', message: `The provider '${provider}' is not valid for this request.` };
  }
  if (currency !== undefined && currency !== rules.currency) {
    return {
      code: 'INVALID_CURRENCY',
      message: `The currency '${currency}' is not supported with provider '${provider}'. Please consult API docs for supported currencies.`,
    };
  }
  if (phoneNumber !== undefined && !rules.phone.test(phoneNumber)) {
    return {
      code: 'INVALID_PHONE_NUMBER',
      message: `The phone number '${phoneNumber}' seems to be invalid for the provider '${provider}'.`,
    };
  }
  if (amount === undefined) return undefined;
  if (amount.includes('.')) {
    return { code: 'INVALID_AMOUNT', message: `The provider ${provider} only supports up to '0' decimal places in amount.` };
  }
  if (Number(amount) < rules.min || Number(amount) > rules.max) {
    return {
      code: 'AMOUNT_OUT_OF_BOUNDS',
      message: `The amount needs to be more than '${rules.min}' and less than '${rules.max}' for provider '${provider}'.`,
    };
  }
  return undefined;
}

// ---- Shapes ----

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
