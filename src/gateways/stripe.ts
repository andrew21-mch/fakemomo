/**
 * Stripe Checkout: one-time card payments on Stripe's hosted page.
 *
 * Sources: https://docs.stripe.com and Stripe's OpenAPI file (read 2026-12-26, API version 2026-12-16.endive).
 * Anything marked UNVERIFIED is in neither and needs a real sandbox response.
 *
 * One Checkout Session can have several card attempts. Each attempt is one payment in the core.
 */
import { createHmac, randomInt } from 'node:crypto';
import { isObject, type GatewayAdapter, type GatewayRequest, type Reply } from '../adapter.js';
import type { Engine, GatewayRules, Payment } from '../core/engine.js';
import { isScenario, SCENARIOS, type Scenario } from '../core/scenarios.js';
import { escapeHtml as e, isHttpUrl, layout, messagePage, waitingPage } from '../html.js';

export const STRIPE_WEBHOOK_SECRET = 'whsec_fakemomo';
const API_VERSION = '2026-12-16.endive';
const DAY = 24 * 60 * 60;
/** Docs: Checkout waits up to 10 seconds for the webhook's response before it sends the customer back. */
const REDIRECT_WAIT_MS = 10_000;

interface Decline {
  code: string;
  declineCode?: string;
  message: string; // UNVERIFIED: the texts.
}

const DECLINES: Record<string, Decline> = {
  generic_decline: { code: 'card_declined', declineCode: 'generic_decline', message: 'Your card was declined.' },
  insufficient_funds: { code: 'card_declined', declineCode: 'insufficient_funds', message: 'Your card has insufficient funds.' },
  expired_card: { code: 'expired_card', message: 'Your card has expired.' },
  incorrect_cvc: { code: 'incorrect_cvc', message: "Your card's security code is incorrect." },
};
const SESSION_EXPIRED = 'session_expired';

/** The documented test cards that are simulated. Undefined means the card is accepted. */
const CARDS = new Map<string, string | undefined>([
  ['4242424242424242', undefined],
  ['4000000000000002', 'generic_decline'],
  ['4000000000009995', 'insufficient_funds'],
  ['4000000000000069', 'expired_card'],
  ['4000000000000127', 'incorrect_cvc'],
]);

const CHOICES: Record<Scenario, string> = {
  success: 'Success: the webhook, then the customer returns',
  failed: 'Declined: the customer can try again',
  'late-callback': 'Late webhook: the customer returns first',
  'duplicate-callback': 'Duplicate webhook: the same event three times',
  'early-callback': 'Early webhook: the customer returns while your app may still be handling it',
  'no-callback': 'No webhook: paid, but your app is not told',
  stuck: 'Stuck: the payment never finishes',
};

/** Documented parameters that do not change the result here, so they are accepted and ignored. */
const IGNORED = new Set([
  'adaptive_pricing', 'after_expiration', 'allow_promotion_codes', 'allowed_payment_method_types',
  'billing_address_collection', 'branding_settings', 'consent_collection', 'custom_text', 'customer_account',
  'customer_creation', 'customer_update', 'excluded_payment_method_types', 'integration_identifier', 'invoice_creation',
  'locale', 'managed_payments', 'name_collection', 'origin_context', 'payment_method_collection',
  'payment_method_configuration', 'payment_method_data', 'payment_method_options', 'payment_method_types', 'permissions',
  'phone_number_collection', 'saved_payment_method_options', 'submit_type', 'tax_id_collection', 'wallet_options',
]);
const USED = new Set([
  'cancel_url', 'client_reference_id', 'customer', 'customer_email', 'expand', 'expires_at', 'line_items', 'metadata',
  'mode', 'payment_intent_data', 'success_url', 'ui_mode', 'automatic_tax',
]);
/** Documented parameters that would change the result, so ignoring them would mislead. */
const REFUSED = new Set([
  'currency', 'custom_fields', 'discounts', 'optional_items', 'redirect_on_completion', 'return_url', 'setup_intent_data',
  'shipping_address_collection', 'shipping_options', 'subscription_data',
]);

// Docs: UGX is zero-decimal too, but its amounts are sent with two decimals.
const ZERO_DECIMAL = new Set('BIF CLP DJF GNF JPY KMF KRW MGA PYG RWF VND VUV XAF XOF XPF'.split(' '));
const THREE_DECIMAL = new Set('BHD JOD KWD OMR TND'.split(' ')); // UNVERIFIED: not listed on the docs page. Display only.
const CURRENCIES = new Set(Intl.supportedValuesOf('currency')); // UNVERIFIED: Stripe supports fewer.

type Params = { [key: string]: string | Params };

interface Line {
  id: string;
  name: string;
  unitAmount: number;
  quantity: number;
  metadata: Params;
}

interface Session {
  id: string;
  created: number;
  expiresAt: number;
  expired: boolean;
  currency: string;
  total: number;
  lines: Line[];
  params: Params;
  origin: string;
  scenario: Scenario | undefined;
  apiVersion: string;
  account: string | undefined;
  intentId: string;
  attempts: Payment[];
}

interface Store {
  sessions: Map<string, Session>;
  /** Replies by idempotency key. */
  replies: Map<string, { request: string; reply: Reply }>;
}

/** Forgotten on reset. */
const stores = new WeakMap<object, Store>();

function storeOf(engine: Engine): Store {
  const store = stores.get(engine.run) ?? { sessions: new Map(), replies: new Map() };
  stores.set(engine.run, store);
  return store;
}

export function createStripe(webhookSecret = STRIPE_WEBHOOK_SECRET): GatewayAdapter {
  const rules: GatewayRules = {
    name: 'stripe',
    failureCodes: [...Object.keys(DECLINES), SESSION_EXPIRED],
    defaultFailure: 'generic_decline',
    callback: {
      // Docs: any 2xx, and three retries "over the course of a few hours" in a sandbox. UNVERIFIED: timeout and waits.
      timeoutMs: 30_000,
      retryDelaysMs: [10, 60, 120].map((minutes) => minutes * 60_000),
      isDelivered: (httpStatus) => httpStatus >= 200 && httpStatus < 300,
    },
    callbackBody: event,
    callbackHeaders: (body) => {
      // Docs: a new timestamp and signature for every delivery.
      const time = Math.floor(Date.now() / 1000);
      const signature = createHmac('sha256', webhookSecret).update(`${time}.${body}`).digest('hex');
      return { 'Stripe-Signature': `t=${time},v1=${signature}` };
    },
  };

  return {
    ...rules,
    rootSegment: 'v1', // Stripe's Node library takes a host and a port, but no path.
    status: (payment) => (payment.state === 'succeeded' ? 'paid' : payment.state === 'failed' ? payment.failureReason : 'processing'),

    async handle(req, engine) {
      const page = /^\/pay\/([^/]+)$/.exec(req.path)?.[1];
      if (page !== undefined && (req.method === 'GET' || req.method === 'POST')) return cardPage(page, req, engine, rules);
      if (!req.path.startsWith('/v1/')) return undefined;

      if (!/^(Bearer|Basic)\s+\S/i.test(req.headers.authorization ?? '')) {
        // UNVERIFIED: the text.
        return problem(401, { message: 'You did not provide an API key. Any key works with fakemomo.' });
      }
      if (req.method === 'POST') return once(req, engine, () => route(req, engine, rules));
      return route(req, engine, rules);
    },
  };
}

function route(req: GatewayRequest, engine: Engine, rules: GatewayRules): Reply {
  const params = parseForm(req.method === 'GET' ? req.query : new URLSearchParams(req.rawBody));
  if (req.method === 'POST' && req.path === '/v1/checkout/sessions') return createSession(req, params, engine);

  const [, id = '', action] = /^\/v1\/checkout\/sessions\/([^/]+)(\/line_items|\/expire)?$/.exec(req.path) ?? [];
  const intentId = /^\/v1\/payment_intents\/([^/]+)$/.exec(req.path)?.[1];
  const { sessions } = storeOf(engine);

  if (req.method === 'GET' && intentId !== undefined) {
    const session = [...sessions.values()].find((s) => s.intentId === intentId && s.attempts.length > 0);
    return session ? { status: 200, body: describeIntent(session) } : missing('payment_intent', intentId, 'intent');
  }
  const known = req.method === 'GET' ? action !== '/expire' : action === '/expire';
  if (id !== '' && known) {
    const session = sessions.get(id);
    if (!session) return missing('checkout.session', id, 'session');
    checkExpiry(session, engine, rules);
    if (action === '/line_items') return { status: 200, body: describeLines(session) };
    if (action === '/expire') {
      if (statusOf(session) !== 'open') {
        // Docs: only an open session can be expired. UNVERIFIED: the text.
        return invalid(`Only Checkout Sessions with a status in ["open"] can be expired. This one is ${statusOf(session)}.`);
      }
      expire(session, engine, rules);
    }
    return { status: 200, body: describeSession(session, params.expand) };
  }
  return problem(404, { message: `fakemomo does not simulate ${req.method} ${req.path}` });
}

/** Docs: a repeated Idempotency-Key gets the first reply again. Requests that fail validation are not saved. */
function once(req: GatewayRequest, engine: Engine, run: () => Reply): Reply {
  const key = req.headers['idempotency-key'];
  if (typeof key !== 'string' || key === '') return run();
  if (key.length > 255) return invalid('Idempotency-Key must be at most 255 characters.');
  const { replies } = storeOf(engine);
  // UNVERIFIED: that keys are separate for each connected account.
  const scope = JSON.stringify([req.headers['stripe-account'] ?? null, key]);
  const request = `${req.path}\n${req.rawBody}`;
  const saved = replies.get(scope);
  if (saved) {
    if (saved.request === request) return saved.reply;
    // UNVERIFIED: the text and HTTP 400.
    const message = 'Keys for idempotent requests can only be used with the same parameters they were first used with.';
    return problem(400, { type: 'idempotency_error', message });
  }
  const reply = run();
  if (reply.status === 200) replies.set(scope, { request, reply });
  return reply;
}

function createSession(req: GatewayRequest, params: Params, engine: Engine): Reply {
  for (const name of Object.keys(params)) {
    if (REFUSED.has(name)) return notSimulated(name, name);
    if (!USED.has(name) && !IGNORED.has(name)) {
      // UNVERIFIED: the text.
      return invalid(`Received unknown parameter: ${name}`, name, 'parameter_unknown');
    }
  }
  const { mode, success_url: successUrl, cancel_url: cancelUrl, customer_email: email, line_items: items } = params;
  if (mode === undefined) return missingParam('mode');
  if (mode === 'subscription' || mode === 'setup') return notSimulated(`mode=${mode}`, 'mode');
  if (mode !== 'payment') return invalid('Invalid mode: must be one of payment, setup, or subscription', 'mode');
  // "hosted" is the name in older API versions.
  if (params.ui_mode !== undefined && params.ui_mode !== 'hosted_page' && params.ui_mode !== 'hosted') {
    return notSimulated('this ui_mode', 'ui_mode');
  }
  if (isObject(params.automatic_tax) && params.automatic_tax.enabled === 'true') return notSimulated('automatic_tax', 'automatic_tax');
  // UNVERIFIED: that success_url is always required for the hosted page.
  if (successUrl === undefined) return missingParam('success_url');
  for (const [name, url] of [['success_url', successUrl], ['cancel_url', cancelUrl]] as const) {
    if (url !== undefined && !(typeof url === 'string' && isHttpUrl(url))) return invalid('Not a valid URL', name, 'url_invalid');
  }
  if (email !== undefined && !(typeof email === 'string' && /^[^@\s]+@[^@\s]+$/.test(email))) {
    return invalid(`Invalid email address: ${String(email)}`, 'customer_email', 'email_invalid');
  }
  const reference = params.client_reference_id;
  if (reference !== undefined && !(typeof reference === 'string' && reference.length <= 200)) {
    return invalid('Must be a string of at most 200 characters', 'client_reference_id');
  }

  const now = Math.floor(Date.now() / 1000);
  const expiresAt = params.expires_at === undefined ? now + DAY : Number(params.expires_at);
  // Docs: from 30 minutes to 24 hours. One minute of slack for the time the request takes.
  if (!Number.isInteger(expiresAt) || expiresAt < now + 29 * 60 || expiresAt > now + DAY + 60) {
    return invalid('expires_at must be from 30 minutes to 24 hours from now', 'expires_at');
  }

  if (!isObject(items) || Object.keys(items).length === 0) return missingParam('line_items');
  if (Object.keys(items).length > 100) return invalid('line_items can have at most 100 items', 'line_items');
  const lines: Line[] = [];
  let currency: string | undefined;
  for (const [index, item] of Object.values(items).entries()) {
    const at = `line_items[${index}]`;
    if (!isObject(item)) return invalid('Invalid object', at);
    if (item.price !== undefined) return notSimulated('prices from the Stripe dashboard; send price_data instead,', `${at}[price]`);
    const price = item.price_data;
    if (!isObject(price)) return missingParam(`${at}[price_data]`);
    if (price.recurring !== undefined) return notSimulated('recurring prices', `${at}[price_data][recurring]`);
    if (typeof price.currency !== 'string') return missingParam(`${at}[price_data][currency]`);
    const code = price.currency.toUpperCase();
    if (!CURRENCIES.has(code)) return invalid(`Invalid currency: ${price.currency}`, `${at}[price_data][currency]`);
    if (currency !== undefined && currency !== code) {
      return invalid('All line items must have the same currency', `${at}[price_data][currency]`);
    }
    currency = code;
    if (price.unit_amount_decimal !== undefined) return notSimulated('unit_amount_decimal', `${at}[price_data][unit_amount_decimal]`);
    if (price.unit_amount === undefined) return missingParam(`${at}[price_data][unit_amount]`);
    const unitAmount = integer(price.unit_amount);
    if (unitAmount === undefined) return invalid(`Invalid integer: ${String(price.unit_amount)}`, `${at}[price_data][unit_amount]`, 'parameter_invalid_integer');
    // UNVERIFIED: that quantity is required.
    if (item.quantity === undefined) return missingParam(`${at}[quantity]`);
    const quantity = integer(item.quantity);
    if (quantity === undefined || quantity < 1) return invalid(`Invalid integer: ${String(item.quantity)}`, `${at}[quantity]`, 'parameter_invalid_integer');
    if (isObject(item.tax_rates)) return notSimulated('tax_rates', `${at}[tax_rates]`);
    const product = price.product_data;
    const name = isObject(product) ? product.name : price.product;
    if (typeof name !== 'string' || name === '') return missingParam(`${at}[price_data][product_data][name]`);
    lines.push({ id: `li_${code24()}`, name, unitAmount, quantity, metadata: object(item.metadata) });
  }
  const total = lines.reduce((sum, line) => sum + line.unitAmount * line.quantity, 0);
  // UNVERIFIED: the real minimum depends on the currency and your account, about 0.50 USD. Here it is 1.
  if (total < 1) return invalid('The total amount is too small', 'line_items', 'amount_too_small');
  if (total > 99_999_999) return invalid('The total amount is too large', 'line_items', 'amount_too_large'); // UNVERIFIED

  const version = req.headers['stripe-version'];
  const account = req.headers['stripe-account'];
  const session: Session = {
    id: `cs_test_${code24()}${code24()}`,
    created: now,
    expiresAt,
    expired: false,
    currency: currency as string,
    total,
    lines,
    params,
    origin: req.origin,
    scenario: req.scenario,
    apiVersion: typeof version === 'string' ? version : API_VERSION,
    account: typeof account === 'string' ? account : undefined,
    intentId: `pi_${code24()}`,
    attempts: [],
  };
  storeOf(engine).sessions.set(session.id, session);
  return { status: 200, body: describeSession(session, params.expand) };
}

/** The local stand-in for checkout.stripe.com. It does not copy the real design, and only takes test cards. */
async function cardPage(id: string, req: GatewayRequest, engine: Engine, rules: GatewayRules): Promise<Reply> {
  const session = storeOf(engine).sessions.get(id);
  if (!session) {
    return { status: 404, html: messagePage('Page not found', 'This payment page does not exist. Start the payment again.') };
  }
  checkExpiry(session, engine, rules);
  if (session.expired) return { status: 200, html: messagePage('Page expired', 'This payment page has expired. Start the payment again.') };
  const attempt = session.attempts.at(-1);
  const busy = attempt !== undefined && attempt.state !== 'failed';

  let mistake: string | undefined;
  if (req.method === 'POST' && !busy) {
    // Pressing the button twice must not pay twice, so this is skipped while a payment runs.
    const form = new URLSearchParams(req.rawBody);
    const card = (form.get('card') ?? '').replace(/[\s-]/g, '');
    const choice = form.get('scenario');
    if (CARDS.has(card)) {
      await pay(session, CARDS.get(card), isScenario(choice) ? choice : req.scenario, engine, rules);
      return { status: 303, location: `/stripe/pay/${id}` };
    }
    mistake = 'Use one of the test cards below. Never type a real card number here.';
  } else if (req.method === 'POST') {
    return { status: 303, location: `/stripe/pay/${id}` };
  }

  if (busy) {
    if (attempt.state === 'succeeded' && canLeave(attempt)) return { status: 302, location: successUrl(session) };
    return { status: 200, html: waitingPage(undefined) };
  }
  if (mistake === undefined && attempt !== undefined) mistake = `${DECLINES[attempt.failureReason]?.message ?? 'Your card was declined.'} Try another card.`;
  const cancelUrl = session.params.cancel_url;
  const cards = [...CARDS].map(([number, reason]) => `<li>${number.replace(/(.{4})(?=.)/g, '$1 ')}: ${reason?.replace('_', ' ') ?? 'accepted'}</li>`);
  return {
    status: mistake !== undefined && req.method === 'POST' ? 400 : 200,
    html: layout(
      'Test card payment',
      `<ul>${session.lines.map((line) => `<li>${line.quantity} x ${e(line.name)}</li>`).join('')}</ul>
<p><strong>${e(money(session.total, session.currency))} ${e(session.currency)}</strong></p>
${mistake === undefined ? '' : `<p role="alert">${e(mistake)}</p>`}
<form method="post">
<label for="card">Test card number</label>
<input id="card" name="card" inputmode="numeric" autocomplete="off" value="4242 4242 4242 4242" required>
<label for="scenario">What should happen</label>
<select id="scenario" name="scenario">
<option value="">${session.scenario === undefined ? 'Use the default scenario' : `As requested: ${e(session.scenario)}`}</option>
${SCENARIOS.map((name) => `<option value="${name}">${e(CHOICES[name])}</option>`).join('\n')}
</select>
<button>Pay</button>
</form>
${typeof cancelUrl === 'string' ? `<p><a href="${e(cancelUrl)}">Cancel and go back</a></p>` : ''}
<p>Test cards:</p>
<ul>${cards.join('')}</ul>`,
    ),
  };
}

async function pay(session: Session, decline: string | undefined, chosen: Scenario | undefined, engine: Engine, rules: GatewayRules) {
  const payment = engine.create(rules, {
    id: `ch_${code24()}`,
    amount: money(session.total, session.currency),
    currency: session.currency,
    // A card that is always declined wins over everything else.
    scenario: decline === undefined ? (chosen ?? session.scenario) : 'failed',
    data: { session },
  });
  if (decline !== undefined) payment.failureReason = decline;
  // This reason is only for sessions, not cards.
  else if (payment.failureReason === SESSION_EXPIRED) payment.failureReason = rules.defaultFailure;
  session.attempts.push(payment);
  await engine.start(payment);
}

/** When the customer goes back to the shop after a successful payment. */
function canLeave(payment: Payment): boolean {
  // UNVERIFIED: the real page also waits for a webhook that is late. Here late means "after the customer is back".
  if (['late-callback', 'no-callback', 'early-callback'].includes(payment.scenario)) return true;
  if (payment.callbackUrl === undefined || payment.deliveries.length > 0) return true;
  return Date.now() - (payment.settledAt?.getTime() ?? 0) > REDIRECT_WAIT_MS;
}

function successUrl(session: Session): string {
  const url = String(session.params.success_url).replaceAll('{CHECKOUT_SESSION_ID}', session.id);
  return new URL(url).href; // Also encodes characters that are not allowed in a header.
}

/** The event is sent when the session is next looked at, not at the exact second. */
function checkExpiry(session: Session, engine: Engine, rules: GatewayRules): void {
  const last = session.attempts.at(-1);
  if (statusOf(session) !== 'open' || (last !== undefined && last.state !== 'failed')) return;
  if (Date.now() / 1000 >= session.expiresAt) expire(session, engine, rules);
}

function expire(session: Session, engine: Engine, rules: GatewayRules): void {
  const last = session.attempts.at(-1);
  if (last) engine.cancel(last); // Does nothing unless it is still running.
  session.expired = true;
  // In the core this is a payment that failed, so the event gets the same delivery and retries.
  const payment = engine.create(rules, {
    id: session.id,
    amount: money(session.total, session.currency),
    currency: session.currency,
    scenario: 'failed',
    data: { session },
  });
  payment.failureReason = SESSION_EXPIRED;
  void engine.start(payment);
}

/** Built once per payment: retries, duplicates and resends carry the same event ID and content. */
function event(payment: Payment): unknown {
  return (payment.data.event ??= buildEvent(payment));
}

function buildEvent(payment: Payment): unknown {
  const session = payment.data.session as Session;
  const expired = payment.failureReason === SESSION_EXPIRED && payment.state === 'failed';
  const declined = payment.state === 'failed' && !expired;
  return structuredClone({
    id: `evt_${code24()}`,
    object: 'event',
    // UNVERIFIED: a real endpoint uses its own version, or the account's.
    api_version: session.apiVersion,
    ...(session.account !== undefined && { account: session.account }),
    created: Math.floor((payment.settledAt?.getTime() ?? Date.now()) / 1000),
    data: { object: declined ? describeIntent(session, payment) : describeSession(session) },
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    type: declined ? 'payment_intent.payment_failed' : expired ? 'checkout.session.expired' : 'checkout.session.completed',
  });
}

function isPaid(session: Session): boolean {
  return session.attempts.at(-1)?.state === 'succeeded';
}

function statusOf(session: Session): 'open' | 'complete' | 'expired' {
  if (session.expired) return 'expired';
  return isPaid(session) ? 'complete' : 'open';
}

function describeSession(session: Session, expand: unknown = undefined): Record<string, unknown> {
  const { params } = session;
  const status = statusOf(session);
  const paid = status === 'complete';
  const wanted = isObject(expand) ? Object.values(expand) : [];
  const email = params.customer_email ?? null;
  const types = isObject(params.payment_method_types) ? Object.values(params.payment_method_types) : ['card'];
  return {
    id: session.id,
    object: 'checkout.session',
    adaptive_pricing: null,
    after_expiration: null,
    allow_promotion_codes: null,
    amount_subtotal: session.total,
    amount_total: session.total,
    automatic_tax: { enabled: false, liability: null, provider: null, status: null },
    billing_address_collection: null,
    cancel_url: params.cancel_url ?? null,
    client_reference_id: params.client_reference_id ?? null,
    client_secret: null,
    consent: null,
    consent_collection: null,
    created: session.created,
    currency: session.currency.toLowerCase(),
    currency_conversion: null,
    custom_fields: [],
    custom_text: { after_submit: null, shipping_address: null, submit: null, terms_of_service_acceptance: null },
    customer: params.customer ?? null,
    customer_creation: 'if_required',
    // UNVERIFIED: the values when the customer typed their own details. fakemomo's page does not ask for them.
    customer_details:
      paid || email !== null
        ? { address: null, email: email ?? 'customer@example.com', name: paid ? 'Test Customer' : null, phone: null, tax_exempt: 'none', tax_ids: paid ? [] : null }
        : null,
    customer_email: email,
    discounts: [],
    expires_at: session.expiresAt,
    invoice: null,
    invoice_creation: null,
    livemode: false,
    locale: params.locale ?? null,
    metadata: object(params.metadata),
    mode: 'payment',
    // UNVERIFIED: that it is set after a declined card.
    payment_intent:
      session.attempts.length === 0 ? null : wanted.includes('payment_intent') ? describeIntent(session) : session.intentId,
    payment_link: null,
    payment_method_collection: 'if_required',
    payment_method_options: {},
    payment_method_types: types,
    payment_status: paid ? 'paid' : 'unpaid',
    phone_number_collection: { enabled: false },
    recovered_from: null,
    setup_intent: null,
    shipping_address_collection: null,
    shipping_cost: null,
    shipping_options: [],
    status,
    submit_type: null,
    subscription: null,
    success_url: params.success_url,
    total_details: { amount_discount: 0, amount_shipping: 0, amount_tax: 0 },
    ui_mode: params.ui_mode ?? 'hosted_page',
    // Docs: only present while the session is active.
    url: status === 'open' ? `${session.origin}/stripe/pay/${session.id}` : null,
    ...(wanted.includes('line_items') && { line_items: describeLines(session) }),
  };
}

function describeIntent(session: Session, attempt = session.attempts.at(-1)): Record<string, unknown> {
  // Docs: metadata of the session is not copied. Send payment_intent_data[metadata] to have it here.
  const extra = object(session.params.payment_intent_data);
  const paid = attempt?.state === 'succeeded';
  const decline = attempt?.state === 'failed' ? DECLINES[attempt.failureReason] : undefined;
  return {
    id: session.intentId,
    object: 'payment_intent',
    amount: session.total,
    amount_capturable: 0,
    amount_received: paid ? session.total : 0,
    application: null,
    application_fee_amount: extra.application_fee_amount === undefined ? null : Number(extra.application_fee_amount),
    automatic_payment_methods: null,
    canceled_at: null,
    cancellation_reason: null,
    capture_method: 'automatic',
    client_secret: `${session.intentId}_secret_fakemomo`,
    confirmation_method: 'automatic',
    created: Math.floor((session.attempts[0]?.createdAt.getTime() ?? 0) / 1000),
    currency: session.currency.toLowerCase(),
    customer: session.params.customer ?? null,
    description: extra.description ?? null,
    last_payment_error: decline
      ? {
          type: 'card_error',
          code: decline.code,
          ...(decline.declineCode !== undefined && { decline_code: decline.declineCode }),
          message: decline.message,
          charge: attempt?.id,
        }
      : null,
    latest_charge: attempt?.settledAt ? attempt.id : null,
    livemode: false,
    metadata: object(extra.metadata),
    next_action: null,
    on_behalf_of: null,
    payment_method: null, // UNVERIFIED: a real one has an ID after a successful payment.
    payment_method_options: {},
    payment_method_types: ['card'],
    processing: null,
    receipt_email: extra.receipt_email ?? null,
    review: null,
    setup_future_usage: null,
    shipping: null,
    statement_descriptor: null,
    statement_descriptor_suffix: null,
    status: paid ? 'succeeded' : session.expired ? 'canceled' : decline ? 'requires_payment_method' : 'processing', // UNVERIFIED: "processing" while stuck.
    transfer_data: null,
    transfer_group: null,
  };
}

function describeLines(session: Session): Record<string, unknown> {
  return {
    object: 'list',
    data: session.lines.map((line) => ({
      id: line.id,
      object: 'item',
      amount_discount: 0,
      amount_subtotal: line.unitAmount * line.quantity,
      amount_tax: 0,
      amount_total: line.unitAmount * line.quantity,
      currency: session.currency.toLowerCase(),
      description: line.name,
      metadata: line.metadata,
      price: null, // UNVERIFIED: a real one is the price made from price_data.
      quantity: line.quantity,
    })),
    has_more: false,
    url: `/v1/checkout/sessions/${session.id}/line_items`,
  };
}

/** Turns a[b][0]=c into { a: { b: { 0: 'c' } } }. Lists become objects with number keys. */
function parseForm(form: URLSearchParams): Params {
  const root: Params = Object.create(null);
  for (const [name, value] of form) {
    const keys = name.split('[').map((part) => part.replace(/\]$/, ''));
    let target = root;
    keys.forEach((key, i) => {
      const own = key === '' ? String(Object.keys(target).length) : key;
      if (i === keys.length - 1) {
        target[own] = value;
        return;
      }
      const next = target[own];
      target = typeof next === 'object' ? next : (target[own] = Object.create(null) as Params);
    });
  }
  return root;
}

function object(value: unknown): Params {
  return isObject(value) ? (value as Params) : {};
}

function integer(value: unknown): number | undefined {
  return typeof value === 'string' && /^\d{1,12}$/.test(value) ? Number(value) : undefined;
}

/** 1050 USD cents are shown as 10.50, 500 XAF as 500. */
function money(amount: number, currency: string): string {
  const decimals = ZERO_DECIMAL.has(currency) ? 0 : THREE_DECIMAL.has(currency) ? 3 : 2;
  return (amount / 10 ** decimals).toFixed(decimals);
}

function code24(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from({ length: 24 }, () => chars[randomInt(chars.length)]).join('');
}

function problem(status: number, details: { type?: string; message: string; param?: string; code?: string }): Reply {
  return { status, body: { error: { type: 'invalid_request_error', ...details } } };
}

function invalid(message: string, param?: string, code?: string): Reply {
  return problem(400, { message, ...(param !== undefined && { param }), ...(code !== undefined && { code }) });
}

function missingParam(param: string): Reply {
  return invalid(`Missing required param: ${param}.`, param, 'parameter_missing');
}

function notSimulated(what: string, param: string): Reply {
  return invalid(`fakemomo does not simulate ${what} yet. Stripe itself may accept this request.`, param);
}

function missing(kind: string, id: string, param: string): Reply {
  return problem(404, { message: `No such ${kind}: '${id}'`, param, code: 'resource_missing' });
}
