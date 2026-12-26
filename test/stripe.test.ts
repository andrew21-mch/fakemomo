import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import type { EngineOptions } from '../src/core/engine.js';
import { SCENARIOS } from '../src/core/scenarios.js';
import { sleep, startFakemomo, startReceiver, waitFor } from './receiver.js';

const OK = '4242 4242 4242 4242';
const base = {
  mode: 'payment',
  success_url: 'http://shop.test/done?s={CHECKOUT_SESSION_ID}',
  cancel_url: 'http://shop.test/cart',
  'line_items[0][price_data][currency]': 'usd',
  'line_items[0][price_data][unit_amount]': '1050',
  'line_items[0][price_data][product_data][name]': 'Book <b>',
  'line_items[0][quantity]': '2',
  'metadata[order]': '7',
  'payment_intent_data[metadata][order]': '8',
};

async function setup(t: TestContext, options: Partial<EngineOptions> = {}, respond?: (n: number) => number | Promise<number>) {
  const receiver = await startReceiver(t, respond);
  const { url, engine } = await startFakemomo(t, { callbackUrls: { stripe: receiver.url }, ...options });
  const api = async (path: string, form?: Record<string, string | undefined>, headers: Record<string, string> = {}) => {
    const fields = Object.entries(form ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined);
    const res = await fetch(url + path, {
      headers: { authorization: 'Bearer sk_test_x', ...headers },
      ...(form && { method: 'POST', body: new URLSearchParams(fields) }),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const create = async (form: Record<string, string | undefined> = {}, headers = {}) =>
    (await api('/v1/checkout/sessions', { ...base, ...form }, headers)).body;
  const pay = (session: { url: string }, card = OK, scenario = '') =>
    fetch(session.url, { method: 'POST', body: new URLSearchParams({ card, scenario }), redirect: 'manual' });
  const page = (session: { url: string }) => fetch(session.url, { redirect: 'manual' });
  const get = async (id: string) => (await api(`/v1/checkout/sessions/${id}`)).body;
  return { ...receiver, url, engine, api, create, pay, page, get };
}

test('success: session, card page, signed webhook, return to the shop', async (t) => {
  const s = await setup(t);
  const session = await s.create();
  assert.match(session.id, /^cs_test_/);
  assert.deepEqual(
    [session.object, session.status, session.payment_status, session.amount_total, session.currency, session.payment_intent],
    ['checkout.session', 'open', 'unpaid', 2100, 'usd', null],
  );
  assert.deepEqual(session.metadata, { order: '7' });
  assert.equal(session.expires_at - session.created, 86400);

  const html = await (await s.page(session)).text();
  assert.ok(html.includes('21.00 USD') && html.includes('Book &lt;b&gt;') && !html.includes('<b>'));

  assert.equal((await s.pay(session)).status, 303);
  assert.equal((await s.page(session)).status, 200); // Waiting.
  await waitFor(() => s.received.length === 1, 'the webhook');
  const { body: event, headers, raw } = s.received[0]!;
  assert.deepEqual([event.object, event.type, event.livemode], ['event', 'checkout.session.completed', false]);
  assert.deepEqual([event.data.object.id, event.data.object.payment_status, event.data.object.url], [session.id, 'paid', null]);

  const [, time, signature] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(headers['stripe-signature'])) ?? [];
  assert.equal(signature, createHmac('sha256', 'whsec_fakemomo').update(`${time}.${raw}`).digest('hex'));
  assert.ok(Math.abs(Date.now() / 1000 - Number(time)) < 5);

  await sleep(20);
  const done = await s.page(session);
  assert.deepEqual([done.status, done.headers.get('location')], [302, `http://shop.test/done?s=${session.id}`]);
  assert.deepEqual(await s.get(session.id), event.data.object);
  const intent = (await s.api(`/v1/payment_intents/${event.data.object.payment_intent}`)).body;
  assert.deepEqual([intent.status, intent.amount_received, intent.metadata], ['succeeded', 2100, { order: '8' }]);
});

test('declined: payment_failed event, the session stays open, another card works', async (t) => {
  const s = await setup(t);
  const session = await s.create();
  await s.pay(session, '4000000000009995', 'success'); // The card wins.
  await waitFor(() => s.received.length === 1, 'the decline');
  const event = s.received[0]!.body;
  assert.equal(event.type, 'payment_intent.payment_failed');
  assert.equal(event.data.object.status, 'requires_payment_method');
  assert.deepEqual(event.data.object.metadata, { order: '8' });
  const error = event.data.object.last_payment_error;
  assert.deepEqual([error.type, error.code, error.decline_code], ['card_error', 'card_declined', 'insufficient_funds']);
  assert.deepEqual([(await s.get(session.id)).status, (await s.get(session.id)).payment_status], ['open', 'unpaid']);
  assert.match(await (await s.page(session)).text(), /role="alert">Your card has insufficient funds/);

  await s.pay(session);
  await waitFor(() => s.received.length === 2, 'the success');
  assert.equal(s.received[1]!.body.type, 'checkout.session.completed');
  assert.equal(s.received[1]!.body.data.object.payment_intent, event.data.object.id);
  assert.notEqual(s.received[1]!.body.id, event.id);
});

test('every scenario works', async (t) => {
  const s = await setup(t);
  const expected = { success: 1, failed: 1, 'late-callback': 1, 'duplicate-callback': 3, 'early-callback': 1, 'no-callback': 0, stuck: 0 };
  const sessions = await Promise.all(SCENARIOS.map((name) => s.create({ client_reference_id: name, 'payment_intent_data[description]': name })));
  await Promise.all(sessions.map((session, i) => s.pay(session, OK, SCENARIOS[i])));
  const of = (name: string) => s.received.filter(({ body }) => [body.data.object.client_reference_id, body.data.object.description].includes(name));
  await sleep(100);
  const late = sessions[2];
  assert.equal(of('late-callback').length, 0);
  assert.equal((await s.page(late)).status, 302); // The customer is back before the webhook.
  await sleep(350);
  for (const [i, name] of SCENARIOS.entries()) {
    assert.equal(of(name).length, expected[name], name);
    const { status } = await s.get(sessions[i].id);
    assert.equal(status, name === 'failed' || name === 'stuck' ? 'open' : 'complete', name);
    assert.equal((await s.page(sessions[i])).status, name === 'failed' || name === 'stuck' ? 200 : 302, name);
  }
  assert.equal(new Set(of('duplicate-callback').map(({ body }) => body.id)).size, 1, 'the same event ID');
});

test('success waits for the webhook answer, early does not', async (t) => {
  const s = await setup(t, { earlyWaitMs: 30 }, async () => {
    await sleep(250);
    return 200;
  });
  const [normal, early] = [await s.create(), await s.create()];
  await s.pay(normal);
  await s.pay(early, OK, 'early-callback');
  await sleep(100);
  assert.equal((await s.page(normal)).status, 200);
  assert.equal((await s.page(early)).status, 302);
  await sleep(300);
  assert.equal((await s.page(normal)).status, 302);
});

test('the scenario comes from the header, then "next"', async (t) => {
  const s = await setup(t);
  await s.pay(await s.create({}, { 'x-fakemomo-scenario': 'no-callback' }));
  s.engine.scenarios.next = { scenario: 'failed', failureReason: 'expired_card' };
  await s.pay(await s.create());
  assert.deepEqual(s.engine.list().map((p) => [p.scenario, p.failureReason]), [['no-callback', 'generic_decline'], ['failed', 'expired_card']]);
});

test('retries and resends keep the event and get a new signature', async (t) => {
  const s = await setup(t, {}, (n) => (n < 3 ? 500 : 200));
  await s.pay(await s.create());
  await waitFor(() => s.received.length === 3, 'two retries');
  await sleep(1100);
  const payment = s.engine.list()[0]!;
  await fetch(`${s.url}/_fakemomo/payments/stripe/${payment.id}/resend`, { method: 'POST', headers: { 'content-type': 'application/json' } });
  assert.equal(s.received.length, 4);
  assert.equal(new Set(s.received.map((r) => r.raw)).size, 1);
  assert.notEqual(s.received[3]!.headers['stripe-signature'], s.received[0]!.headers['stripe-signature']);
});

test('expire: event, closed page, and a running payment stops', async (t) => {
  const s = await setup(t);
  const session = await s.create();
  await s.pay(session, OK, 'stuck');
  const expired = await s.api(`/v1/checkout/sessions/${session.id}/expire`, {});
  assert.deepEqual([expired.status, expired.body.status, expired.body.url], [200, 'expired', null]);
  await waitFor(() => s.received.length === 1, 'the event');
  assert.equal(s.received[0]!.body.type, 'checkout.session.expired');
  assert.match(await (await s.page(session)).text(), /expired/);
  await s.pay(session);
  assert.equal((await s.api(`/v1/checkout/sessions/${session.id}/expire`, {})).status, 400);
  await sleep(80);
  assert.equal(s.received.length, 1);
});

test('only test cards, and pressing Pay twice pays once', async (t) => {
  const s = await setup(t);
  const session = await s.create();
  for (const card of ['4111111111111111', '', 'x']) {
    const res = await s.pay(session, card);
    assert.equal(res.status, 400);
    const html = await res.text();
    assert.match(html, /Never type a real card number/);
    assert.ok(!html.includes('4111111111111111'));
  }
  await Promise.all([s.pay(session), s.pay(session)]);
  assert.equal(s.engine.list().length, 1);
});

test('idempotency keys', async (t) => {
  const s = await setup(t);
  const key = { 'idempotency-key': 'a' };
  const first = await s.create({}, key);
  assert.equal((await s.create({}, key)).id, first.id);
  assert.equal((await s.create({ client_reference_id: 'other' }, key)).error.type, 'idempotency_error');
  assert.equal((await s.create({ mode: undefined }, { 'idempotency-key': 'b' })).error.param, 'mode');
  assert.match((await s.create({}, { 'idempotency-key': 'b' })).id, /^cs_test_/); // Failed validation is not saved.
  s.engine.reset();
  assert.notEqual((await s.create({}, key)).id, first.id);
});

test('validation errors', async (t) => {
  const s = await setup(t);
  const line = 'line_items[0][price_data]';
  const cases: [Record<string, string | undefined>, string][] = [
    [{ mode: undefined }, 'mode'],
    [{ mode: 'subscription' }, 'mode'],
    [{ success_url: undefined }, 'success_url'],
    [{ success_url: 'javascript:alert(1)' }, 'success_url'],
    [{ cancel_url: 'nope' }, 'cancel_url'],
    [{ customer_email: 'nope' }, 'customer_email'],
    [{ expires_at: '5' }, 'expires_at'],
    [{ ui_mode: 'embedded_page' }, 'ui_mode'],
    [{ 'automatic_tax[enabled]': 'true' }, 'automatic_tax'],
    [{ 'discounts[0][coupon]': 'x' }, 'discounts'],
    [{ colour: 'red' }, 'colour'],
    [{ 'line_items[0][price]': 'price_1' }, 'line_items[0][price]'],
    [{ [`${line}[currency]`]: 'zzz' }, `${line}[currency]`],
    [{ [`${line}[unit_amount]`]: '10.5' }, `${line}[unit_amount]`],
    [{ [`${line}[unit_amount]`]: undefined }, `${line}[unit_amount]`],
    [{ 'line_items[0][quantity]': '0' }, 'line_items[0][quantity]'],
    [{ [`${line}[product_data][name]`]: undefined }, `${line}[product_data][name]`],
    [{ [`${line}[unit_amount]`]: '0' }, 'line_items'],
  ];
  for (const [changes, param] of cases) {
    const { status, body } = await s.api('/v1/checkout/sessions', { ...base, ...changes });
    assert.deepEqual([status, body.error?.type, body.error?.param], [400, 'invalid_request_error', param], JSON.stringify(changes));
  }
  const none = await s.api('/v1/checkout/sessions', { mode: 'payment', success_url: 'http://a.test/' });
  assert.equal(none.body.error.param, 'line_items');
  assert.equal((await s.api('/v1/checkout/sessions/cs_nope')).body.error.code, 'resource_missing');
  assert.equal((await s.api('/v1/customers', {})).status, 404);
  assert.equal((await fetch(`${s.url}/v1/checkout/sessions`, { method: 'POST' })).status, 401);
  assert.equal((await s.create({ '__proto__[x]': '1' })).error.param, '__proto__');
  assert.equal(({} as any).x, undefined);
});

test('currencies without decimals, the /stripe prefix, expand, and reset', async (t) => {
  const s = await setup(t);
  const xaf = { 'line_items[0][price_data][currency]': 'XAF', 'line_items[0][price_data][unit_amount]': '500', 'line_items[0][quantity]': '1' };
  const { body } = await s.api('/stripe/v1/checkout/sessions', { ...base, ...xaf, 'expand[]': 'line_items' });
  assert.deepEqual([body.currency, body.amount_total, body.line_items.data[0].amount_total], ['xaf', 500, 500]);
  assert.match(await (await s.page(body)).text(), /500 XAF/);
  assert.equal((await s.api(`/v1/checkout/sessions/${body.id}/line_items`)).body.data.length, 1);
  s.engine.reset();
  assert.equal((await s.api(`/v1/checkout/sessions/${body.id}`)).status, 404);
  assert.equal((await s.page(body)).status, 404);
});
