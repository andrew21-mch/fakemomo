/**
 * Tranzak collections: web redirect and mobile wallet charge.
 *
 * Sources: the project spec and https://docs.developer.tranzak.me (read 2026-12-26).
 * Anything marked UNVERIFIED is in neither and needs a real sandbox response.
 */
import { randomInt } from 'node:crypto';
import { isObject, type GatewayAdapter, type GatewayRequest, type Reply } from '../adapter.js';
import type { Engine, Payment } from '../core/engine.js';
import { escapeHtml as e, isHttpUrl, layout, messagePage, waitingPage } from '../html.js';

/** Documented error codes that can end a payment. The name is also the errorMessage. */
const FAILURES: Record<string, number> = {
  PAYER_UNDEFINED_ERROR: 1000,
  PAYER_INSUFF_BALANCE: 1001,
  PAYER_INVALID_PIN: 1010,
  PAYER_INVALID_RNV_KYC: 1011,
  TXN_GENERAL_FAILURE: 3000,
  TXN_FAILED_OPERATOR_ERROR: 3001,
  TXN_FAILED_INTERNAL_ERROR: 3003,
  TXN_EXPIRED: 3004,
  TXN_LIMIT_EXCEEDED: 3013,
  SYSTEM_GENERAL_VALIDATION_ERROR: 5002, // The one in the docs' failed webhook example.
  OPERATOR_COMM_ERROR: 7001,
  OPERATOR_PAYER_INSUFF_BALANCE: 7002,
  OPERATOR_INVALID_ACCOUNT_HOLDER: 7003,
  OPERATOR_TXN_FAILED: 7004,
};

const INVALID_INPUT = 5002;
const MERCHANT_ACCOUNT = 'MSAFAKEMOMO0000000000';

/** App id by token, forgotten on reset. Unknown tokens are accepted too. */
const tokens = new WeakMap<object, Map<string, string>>();

export function createTranzak(authKey = ''): GatewayAdapter {
  const webhookId = `WHM${code(19)}`;

  const tranzak: GatewayAdapter = {
    name: 'tranzak',
    failureCodes: Object.keys(FAILURES),
    defaultFailure: 'SYSTEM_GENERAL_VALIDATION_ERROR',
    callback: {
      // UNVERIFIED: the timeout, that any 2xx counts as delivered, and the retry policy. Sent once.
      timeoutMs: 30_000,
      retryDelaysMs: [],
      isDelivered: (httpStatus) => httpStatus >= 200 && httpStatus < 300,
    },
    status,

    callbackBody: (payment) => ({
      name: 'Tranzak Payment Notification (TPN)',
      version: '1.0',
      eventType: 'REQUEST.COMPLETED',
      merchantId: null, // As in both of the docs' examples.
      appId: payment.data.appId,
      resourceId: payment.id,
      resource: { ...describe(payment), transactionStatus: status(payment) },
      creationDateTime: timestamp(new Date()).slice(0, 19).replace('T', ' '),
      webhookId,
      authKey,
    }),

    async handle(req, engine) {
      const route = `${req.method} ${req.path}`;
      if (route === 'POST /auth/token') return createToken(req, engine);

      // Opened by the payer's browser, so there is no token.
      const page = /^(GET|POST) \/pay\/([^/]+)$/.exec(route);
      if (page) return payerPage(page[1] === 'POST', page[2] ?? '', req, engine);

      const web = route === 'POST /xp021/v1/request/create';
      const mobile = route === 'POST /xp021/v1/request/create-mobile-wallet-charge';
      const details = route === 'GET /xp021/v1/request/details';
      if (!web && !mobile && !details) return undefined;

      const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
      // Code and name are documented. UNVERIFIED: the HTTP status and the text.
      if (token === undefined) return { ...fail('The access token is invalid', 401), status: 401 };

      if (details) {
        const payment = engine.get('tranzak', req.query.get('requestId') ?? '');
        // UNVERIFIED: the answer for an unknown requestId.
        return payment ? succeed(describe(payment)) : fail('Payment request not found', INVALID_INPUT);
      }
      return createRequest(req, engine, tranzak, mobile, appIdOf(req, engine, token));
    },
  };
  return tranzak;
}

function createToken({ body }: GatewayRequest, engine: Engine): Reply {
  if (!isObject(body) || !isText(body.appId) || !isText(body.appKey)) {
    // Code and meaning are documented. UNVERIFIED: that missing values get this one.
    return fail('Invalid login credentials provided', 4001);
  }
  const issued = tokens.get(engine.run) ?? new Map<string, string>();
  tokens.set(engine.run, issued);
  const token = code(48);
  issued.set(token, body.appId);
  return succeed({ scope: 'collections', appId: body.appId, token, expiresIn: 7200 });
}

function appIdOf(req: GatewayRequest, engine: Engine, token: string): string {
  const header = req.headers['x-app-id'];
  return tokens.get(engine.run)?.get(token) ?? (typeof header === 'string' && header !== '' ? header : 'fakemomo');
}

async function createRequest(
  req: GatewayRequest,
  engine: Engine,
  tranzak: GatewayAdapter,
  mobile: boolean,
  appId: string,
): Promise<Reply> {
  const { body } = req;
  if (!isObject(body)) return fail('The data input could not be successfully parsed', 5001);
  const problem = findProblem(body, mobile);
  if (problem) return problem;

  const { mchTransactionRef } = body;
  const used = (payment: Payment) => payment.gateway.name === 'tranzak' && payment.data.mchTransactionRef === mchTransactionRef;
  if (mchTransactionRef != null && engine.list().some(used)) {
    // Docs: must be unique for 30 days. UNVERIFIED: the code and the text.
    return fail(`Duplicate mchTransactionRef: ${String(mchTransactionRef)}`, INVALID_INPUT);
  }

  const id = `REQ${day()}${code(11)}`;
  const payment = engine.create(tranzak, {
    id,
    amount: String(body.amount),
    currency: body.currencyCode as string,
    phone: mobile ? (body.mobileWalletNumber as string) : undefined,
    scenario: req.scenario,
    callbackUrl: (body.callbackUrl as string | null | undefined) ?? undefined,
    data: {
      amount: body.amount,
      description: body.description,
      mchTransactionRef: mchTransactionRef ?? null, // UNVERIFIED: null when not sent.
      payerNote: body.payerNote ?? '',
      mobileWalletNumber: mobile ? body.mobileWalletNumber : undefined,
      returnUrl: body.returnUrl ?? undefined,
      cancelUrl: body.cancelUrl ?? undefined,
      paymentAuthUrl: mobile ? undefined : `${req.origin}/tranzak/pay/${id}`,
      appId,
      // A mobile charge starts at once. A web payment starts when the payer presses Pay.
      started: mobile,
      transactionId: `TX${day()}${code(12)}`,
      partnerTransactionId: `sb_${randomInt(1e9, 1e10)}`,
    },
  });
  // Taken before the scenario runs: with early-callback the payment settles before this reply is sent.
  const reply = succeed(describe(payment));
  if (mobile) await engine.start(payment);
  return reply;
}

function findProblem(body: Record<string, unknown>, mobile: boolean): Reply | undefined {
  // Lengths and required fields are documented. UNVERIFIED: the texts, and HTTP 200 with code 5002.
  const required = ['amount', 'currencyCode', 'description', ...(mobile ? ['mobileWalletNumber', 'mchTransactionRef'] : [])];
  const missing = required.find((name) => body[name] === undefined || body[name] === null || body[name] === '');
  if (missing !== undefined) return fail(`Missing required parameter: ${missing}`, INVALID_INPUT);

  const { amount, currencyCode, mobileWalletNumber } = body;
  if (typeof amount !== 'number') return fail('Invalid parameter: amount', INVALID_INPUT);
  if (amount <= 0) return fail('The transaction amount is not within acceptable limits', 3007);
  if (currencyCode !== 'XAF') {
    // The documented example of a failed request, with its code 0. Only XAF is simulated.
    return fail(`Invalid or unsupported currency code:${String(currencyCode)}`, 0);
  }

  const limits: Record<string, number> = {
    description: 255,
    payerNote: 32,
    mchTransactionRef: mobile ? 32 : 64,
    returnUrl: 500,
    cancelUrl: 500,
    callbackUrl: 1000,
  };
  for (const [name, max] of Object.entries(limits)) {
    const value = body[name];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' || value.length > max || (name.endsWith('Url') && !isHttpUrl(value))) {
      return fail(`Invalid parameter: ${name}`, INVALID_INPUT);
    }
  }
  // Docs: must start with the country code, and only MTN and Orange Cameroon are supported.
  if (mobile && !(typeof mobileWalletNumber === 'string' && /^237\d{9}$/.test(mobileWalletNumber))) {
    return fail('Invalid parameter: mobileWalletNumber', INVALID_INPUT);
  }
  return undefined;
}

/** The local stand-in for paymentAuthUrl. It does not copy the real design. */
async function payerPage(submitted: boolean, id: string, req: GatewayRequest, engine: Engine): Promise<Reply> {
  const payment = engine.get('tranzak', id);
  if (!payment || payment.data.paymentAuthUrl === undefined) {
    return { status: 404, html: messagePage('Page not found', 'This payment page does not exist. Start the payment again.') };
  }
  const { data } = payment;

  if (submitted) {
    // Pressing a button twice must not pay twice.
    if (data.started === false && payment.state !== 'cancelled') {
      if (new URLSearchParams(req.rawBody).get('action') === 'cancel') {
        engine.cancel(payment);
      } else {
        data.started = true;
        await engine.start(payment);
      }
    }
    return { status: 303, location: `/tranzak/pay/${id}` };
  }

  if (payment.state === 'cancelled') return leave(data.cancelUrl, 'Payment cancelled');
  // UNVERIFIED: that a failed payment also goes to returnUrl, and that nothing is added to the URL.
  if (payment.settledAt) return leave(data.returnUrl, payment.state === 'failed' ? 'Payment failed' : 'Payment successful');
  if (data.started) return { status: 200, html: waitingPage(data.returnUrl as string | undefined) };
  return {
    status: 200,
    html: layout(
      'Test payment',
      `<p>${e(String(data.description))}</p>
<p><strong>${e(payment.amount)} ${e(payment.currency)}</strong></p>
<form method="post">
<button name="action" value="pay">Pay</button>
<button name="action" value="cancel">Cancel</button>
</form>
<p><small>Scenario: ${e(payment.scenario)}</small></p>`,
    ),
  };
}

function leave(url: unknown, title: string): Reply {
  if (typeof url === 'string') return { status: 302, location: url };
  return { status: 200, html: messagePage(title, 'You can close this page.') };
}

function status(payment: Payment): string {
  switch (payment.state) {
    case 'succeeded':
      return 'SUCCESSFUL';
    case 'failed':
      return 'FAILED';
    case 'cancelled':
      return 'CANCELLED_BY_PAYER';
    default:
      // UNVERIFIED: that a new mobile charge is PAYMENT_IN_PROGRESS at once, not PENDING.
      return payment.data.started ? 'PAYMENT_IN_PROGRESS' : 'PENDING';
  }
}

/** The request as shown by create, details and the webhook. */
function describe(payment: Payment): Record<string, unknown> {
  const { data, state } = payment;
  const createdAt = timestamp(payment.createdAt);
  const phone = data.mobileWalletNumber;
  return {
    requestId: payment.id,
    amount: data.amount,
    currencyCode: payment.currency,
    description: data.description,
    mobileWalletNumber: phone, // Undefined fields are dropped from the JSON.
    status: status(payment),
    creationTime: createdAt,
    createdAt,
    mchTransactionRef: data.mchTransactionRef,
    appId: data.appId,
    payerNote: data.payerNote,
    ...(state === 'succeeded' && {
      transactionId: data.transactionId,
      transactionTime: timestamp(payment.settledAt ?? new Date()),
      partnerTransactionId: data.partnerTransactionId,
      // UNVERIFIED: fees, always 0 here. Real ones depend on your account.
      fee: 0,
      payer: {
        userId: 'tzfakemomo',
        name: 'Test Payer',
        paymentMethod: 'MTN Momo', // UNVERIFIED: the name for Orange, so MTN is used for all.
        currencyCode: payment.currency,
        countryCode: 'CM',
        accountId: phone ?? '237670000000',
        accountName: '',
        email: null,
        amount: data.amount,
        discount: 0,
        fee: 0,
        netAmountPaid: data.amount,
      },
      merchant: {
        currencyCode: payment.currency,
        amount: data.amount,
        fee: 0,
        netAmountReceived: data.amount,
        accountId: MERCHANT_ACCOUNT,
      },
    }),
    ...(state === 'failed' && {
      errorCode: FAILURES[payment.failureReason],
      errorMessage: payment.failureReason,
    }),
    links: { returnUrl: data.returnUrl ?? '', paymentAuthUrl: data.paymentAuthUrl },
  };
}

function succeed(data: Record<string, unknown>): Reply {
  return { status: 200, body: { data, success: true } };
}

function fail(errorMsg: string, errorCode: number): Reply {
  return { status: 200, body: { data: {}, success: false, errorMsg, errorCode } };
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/** 2022-07-05T16:15:35+00:00 */
function timestamp(date: Date): string {
  return date.toISOString().replace(/\.\d+Z$/, '+00:00');
}

/** yymmdd, as in REQ231121BKKJYX5PLZ8. */
function day(): string {
  return new Date().toISOString().slice(2, 10).replaceAll('-', '');
}

function code(length: number): string {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  return Array.from({ length }, () => letters[randomInt(letters.length)]).join('');
}
